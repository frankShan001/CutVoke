"""Actual audio detector history at prepared playback window boundaries."""
from __future__ import annotations

import copy
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import uuid
import wave

import numpy as np
from PIL import Image
from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import HttpApi
from cutvoke.rendering.render import RenderService

RATE = 48000
WIDTH, HEIGHT, FPS = 96, 64, 24


def tone(path, frequency, amplitude):
    t = np.arange(5 * RATE) / RATE
    mono = amplitude * np.sin(2 * np.pi * frequency * t)
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(2)
        wav.setsampwidth(2)
        wav.setframerate(RATE)
        wav.writeframes((np.repeat(mono[:, None], 2, axis=1) * 32767).astype("<i2").tobytes())


def decoded(path, *, audio=True):
    options = ["-map", "0:a:0", "-ac", "2", "-ar", str(RATE), "-f", "f32le"] if audio else [
        "-map", "0:v:0", "-pix_fmt", "rgb24", "-f", "rawvideo"]
    return subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(path), *options, "pipe:1"], timeout=30)


def amplitude(raw, first, last, origin=0):
    y = np.frombuffer(raw, "<f4").reshape(-1, 2)
    a, b = round((first-origin)*RATE), round((last-origin)*RATE)
    assert 0 <= a < b <= len(y)
    t = np.arange(a, b) / RATE
    return float(2 * abs(np.mean(y[a:b, 0] * np.exp(-2j * np.pi * 440 * t))))


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class SidechainPreviewHistoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.bed = self.root / "bed.wav"
        self.key = self.root / "key.wav"
        tone(self.bed, 440, .18)
        tone(self.key, 1500, .23)
        self.still = self.root / "bg.png"
        Image.new("RGB", (WIDTH, HEIGHT), "navy").save(self.still)
        self.renderer = RenderService(gpu_effects=False)
        self.renderer.gpu_acceleration = False
        self.service = EditService()
        self.api = HttpApi(self.service, self.renderer, media_dir=str(self.root / "cache"))
        self.addCleanup(self.api.close)

    def fixture(self, *, embedded=False, duck=True):
        project = self.service.create_project("history", width=WIDTH, height=HEIGHT, fps=R.of(FPS))
        picture = Clip("still", AssetReference("bg", str(self.still)), R.of(0), R.of(4), R.of(0))
        key_path = self.key
        if embedded:
            # An earlier muxed video key need not be a visible layer in the
            # current window, but must retain its original audio history.
            key_path = self.root / "embedded.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                f"color=red:s={WIDTH}x{HEIGHT}:r={FPS}:d=3", "-i", str(self.key),
                "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                "-shortest", str(key_path)], check=True, timeout=30)
        # Source 0.5 .. 1.5 on timeline 1 .. 1.95. The following window
        # contains no key clip, but the release still affects the bed.
        key = Clip("key", AssetReference("key", str(key_path)), R.of(1), R.of(39, 20), R.of(1, 2))
        effects = [{"effectId": "cutvoke.fx.sidechainDuck", "version": "1.0.0", "params": {
            "keyClipIds": ["key"], "reductionDb": -14, "thresholdDb": -40,
            "attackMs": 10, "releaseMs": 1000}}] if duck else []
        bed = Clip("bed", AssetReference("bed", str(self.bed)), R.of(0), R.of(4), R.of(0), effects=effects)
        project.sequence.tracks = [Track("v", "video", [picture]), Track("m", "audio", [bed]),
            Track("k", "video" if embedded else "audio", [key])]
        # Use the current keyframe domain before the first command, so
        # fixture normalization does not look like a cache dependency edit.
        for clip in (picture, key, bed):
            clip.keyframe_time_domain = "signed-local"
        return project, key_path

    def get(self):
        status, response = self.api.handle("GET", "/api/v1/projects/history/preview-window",
                                           {"index": "1"}, inline_media=False)
        self.assertEqual(status, 200, response)
        self.assertEqual(response["windowStart"], 2)
        self.assertEqual(response["duration"], 2)
        return response

    def verify(self, project, label, *, duck):
        before = copy.deepcopy(project.to_dict())
        full = self.root / f"{label}-full.mp4"
        direct = self.root / f"{label}-window.mp4"
        self.renderer.render(project, str(full), quality="low")
        self.renderer.render_preview_window(project, str(direct), 2, 2)
        response = self.get()
        actual = response["__video_path__"]
        window = decoded(actual)
        self.assertEqual(window, decoded(direct))
        expected = decoded(full)
        # AAC restarts its encoder at the window boundary; compare measured
        # bed-tone energy on stable regions rather than encoded packet bytes.
        for first, last in [(2.05, 2.15), (2.2, 2.3), (2.5, 2.65), (3.5, 3.8)]:
            measured = amplitude(window, first, last, 2)
            reference = amplitude(expected, first, last)
            self.assertAlmostEqual(measured, reference, delta=.004,
                msg=f"preview discarded detector history in {first}..{last}")
        early = amplitude(expected, 2.05, 2.15)
        if duck:
            self.assertGreater(early, .025)
            self.assertLess(early, .06)
            self.assertGreater(amplitude(expected, 3.5, 3.8), early * 1.5)
        else:
            self.assertGreater(early, .16)
        # Real picture bytes remain unchanged from direct bounded evaluation.
        rgb = decoded(actual, audio=False)
        self.assertEqual(rgb, decoded(direct, audio=False))
        self.assertEqual(len(rgb), FPS * 2 * WIDTH * HEIGHT * 3)
        center = (HEIGHT // 2 * WIDTH + WIDTH // 2) * 3
        self.assertGreater(rgb[center + 2], 100)
        self.assertEqual(self.get()["__video_etag__"], response["__video_etag__"])
        self.assertEqual(self.service.get_project("history").to_dict(), before)
        return response["__video_etag__"], window

    def edit_key(self, volume):
        project = self.service.get_project("history")
        status, result = self.api.handle("POST", "/api/v1/projects/history/commands", {
            "type": "clip.audio", "commandId": uuid.uuid4().hex,
            "expectedRevision": project.revision, "payload": {"clipId": "key", "volume": volume}})
        self.assertEqual(status, 200, result)
        return self.service.get_project("history")

    def test_history_and_historical_edit_invalidate_existing_window(self):
        project, _ = self.fixture()
        old_tag, old_pcm = self.verify(project, "duck", duck=True)
        changed = self.edit_key(0)
        new_tag, new_pcm = self.verify(changed, "quiet", duck=False)
        self.assertNotEqual(old_tag, new_tag)
        self.assertNotEqual(old_pcm, new_pcm)

    def test_embedded_key_retains_history_before_visual_window(self):
        project, _ = self.fixture(embedded=True)
        self.verify(project, "embedded", duck=True)

    def test_missing_historical_key_fails_instead_of_reusing_stale_mix(self):
        project, key = self.fixture()
        before = copy.deepcopy(project.to_dict())
        self.get()
        key.unlink()
        status, response = self.api.handle("GET", "/api/v1/projects/history/preview-window",
                                           {"index": "1"}, inline_media=False)
        self.assertEqual(status, 422, response)
        self.assertEqual(response["error"]["code"], "PREVIEW_FAILED")
        self.assertIn("historical audio source", response["error"]["message"])
        self.assertEqual(self.service.get_project("history").to_dict(), before)

    def test_ordinary_clip_edit_keeps_unaffected_window_identity(self):
        project, _ = self.fixture(duck=False)
        old = self.get()
        self.edit_key(.05)
        new = self.get()
        self.assertEqual(new["__video_etag__"], old["__video_etag__"])
        self.assertEqual(decoded(new["__video_path__"]), decoded(old["__video_path__"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
