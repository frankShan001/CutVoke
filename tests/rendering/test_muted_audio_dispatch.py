"""Dispatch boundary regressions for genuinely silent independent audio tracks."""
from __future__ import annotations

import copy
import inspect
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import wave

import numpy as np

from cutvoke.domain.model import AssetReference, Clip, Project, Sequence, Track
from cutvoke.domain.rational import Rational
from cutvoke.rendering.render import RenderService
from cutvoke.rendering.window_cache import simple_snapshot


WIDTH, HEIGHT, FPS, SECONDS = 160, 90, 12, 12
FRAME_COUNT = FPS * SECONDS
SAMPLE_RATE = 48000
MARKERS = [i + .5 for i in range(SECONDS)] + [7.96, 8.04]


def at(frame):
    return Rational.of(frame, FPS)


def movie(video, audio, count=23):
    vref = AssetReference("picture", str(video))
    aref = AssetReference("sound", str(audio))
    ends = [FRAME_COUNT*i//count for i in range(count+1)]
    tracks = [
        Track("picture", "video", [
            Clip(f"shot-{i}", vref, at(start), at(end), at(start), linked=False)
            for i, (start, end) in enumerate(zip(ends, ends[1:]))]),
        Track("sound", "audio", [
            Clip("tone", aref, at(0), at(FRAME_COUNT), at(0), linked=False)]),
    ]
    return Project("2", "dispatch-threshold", "0",
                   Sequence("seq", WIDTH, HEIGHT, Rational.of(FPS), tracks=tracks))


def extra(project, *, muted=True, hidden=False, visible=True, kind="audio",
          audio_mix=None, end=FRAME_COUNT):
    # An independent clip, not an attached half of a video clip.
    ref = project.sequence.tracks[1 if kind == "audio" else 0].clips[0].asset_ref
    clip = Clip("extra", ref, at(0), at(end), at(0), linked=False, hidden=hidden)
    project.sequence.tracks.append(Track(
        "extra", kind, [clip], muted=muted, visible=visible, audio_mix=audio_mix or {}))
    return project


def renderer():
    service = RenderService(gpu_effects=False)
    service.gpu_acceleration = False
    return service


class DispatchReached(Exception):
    pass


class MutedAudioDispatchContracts(unittest.TestCase):
    def selected(self, project, *, media_overrides=None, regular_timestamps=True, **kwargs):
        # Instrument only the dispatch boundary; never execute a render from
        # these fake data. Unwrap preparation and publication decorators to
        # inspect the already-prepared sequence shape passed to the dispatcher.
        service = renderer()

        def media(path, *_args, **_kwargs):
            video = str(path).endswith(".mp4")
            info = {"has_video": video, "has_audio": not video,
                    "duration": SECONDS, "video_duration": SECONDS if video else 0,
                    "audio_duration": SECONDS if not video else 0,
                    "video_start_time": 0.0 if video else None,
                    "audio_start_time": None if video else 0.0,
                    "avg_frame_rate": str(FPS) if video else "0",
                    "r_frame_rate": str(FPS) if video else "0",
                    "width": WIDTH, "height": HEIGHT, "fps": FPS,
                    "pix_fmt": "yuv420p" if video else None}
            if video:
                info.update(media_overrides or {})
            return info

        # The real decorator supplies simple_snapshot before any preparation.
        # Test its structural admission unchanged while substituting only file
        # existence for these fake paths; the integration test has real files.
        with patch("cutvoke.rendering.window_cache.os.path.isfile", return_value=True):
            service._render_ctx.recovery_snapshot = simple_snapshot(project)
        service._render_ctx.export_audio_sequence = project.sequence
        before = copy.deepcopy(project.to_dict())
        with patch.object(service, "_preflight", return_value=[]), \
                patch.object(service, "_sequence_duration", return_value=SECONDS), \
                patch.object(service, "probe_media", side_effect=media), \
                patch.object(service, "_regular_timestamps", return_value=regular_timestamps), \
                patch.object(service, "_render_in_windows", side_effect=DispatchReached("windows")), \
                patch.object(service, "_compile", side_effect=DispatchReached("direct")):
            try:
                inspect.unwrap(RenderService.render)(service, project, "unused.mp4", **kwargs)
            except DispatchReached as reached:
                self.assertEqual(project.to_dict(), before)
                return str(reached)
        self.fail("dispatch did not reach either render path")

    def test_exact_boundary_and_mute_visibility(self):
        def fresh():
            return movie("fixture.mp4", "fixture.wav")

        cases = {
            "24 participants": (fresh(), "direct"),
            "25 visible participants, one independently muted audio": (extra(fresh()), "direct"),
            "25 participants, all audible or visual": (extra(fresh(), muted=False), "windows"),
            "muted picture still draws": (extra(fresh(), kind="video"), "windows"),
            "hidden audio still absent": (extra(fresh(), muted=False, hidden=True), "direct"),
            "invisible audio still absent": (extra(fresh(), muted=False, visible=False), "direct"),
            "additional active video": (movie("fixture.mp4", "fixture.wav", count=24), "windows"),
        }
        for name, (project, expected) in cases.items():
            with self.subTest(name=name):
                self.assertEqual(self.selected(project), expected)

    def test_ambiguous_render_scope_preserves_previous_window_dispatch(self):
        def fresh():
            return extra(movie("fixture.mp4", "fixture.wav"))

        solo = extra(movie("fixture.mp4", "fixture.wav"), audio_mix={"solo": True})
        bus = extra(movie("fixture.mp4", "fixture.wav"), audio_mix={"busId": "aux"})
        bus.sequence.audio_buses = [{"id": "aux", "name": "Aux", "mix": {}}]
        master = fresh()
        master.sequence.master_audio = {"gainDb": -3}
        mix_mute = extra(movie("fixture.mp4", "fixture.wav"), muted=False,
                         audio_mix={"muted": True})
        tail = extra(movie("fixture.mp4", "fixture.wav"), end=FRAME_COUNT+FPS)

        # A nested picture contributes one flattened child, not zero. Its
        # preparation can have independent video/audio semantics, so do not
        # generalize the new shortcut to this ambiguous timeline.
        nested = fresh()
        first = nested.sequence.tracks[0].clips[0]
        inner = copy.deepcopy(first)
        first.nested = Sequence("sub", WIDTH, HEIGHT, Rational.of(FPS),
                                tracks=[Track("inner", "video", [inner])])

        # Without a picture, _compile and _sequence_duration need not use the
        # same clock; preserve old selection rather than narrowing to a short
        # direct render. 24 active audio clips plus one muted clip.
        audio_only = fresh()
        sound = audio_only.sequence.tracks[1].clips[0]
        ends = [FRAME_COUNT*i//24 for i in range(25)]
        sound_clips = [
            Clip(f"audio-{i}", sound.asset_ref, at(start), at(end), at(start), linked=False)
            for i, (start, end) in enumerate(zip(ends, ends[1:]))]
        audio_only.sequence.tracks = [Track("sound", "audio", sound_clips),
                                      audio_only.sequence.tracks[2]]

        gap = fresh()
        gap.sequence.tracks[0].clips[0].timeline_end = at(1)
        speed = fresh()
        speed.sequence.tracks[0].clips[0].speed = Rational.of(2)
        off_lattice = fresh()
        off_lattice.sequence.tracks[0].clips[0].source_start = Rational.of(1, FPS*2)

        mixed_sources = fresh()
        mixed_sources.sequence.tracks[0].clips[-1].asset_ref = AssetReference("other", "other.mp4")
        overlap = fresh()
        overlap.sequence.tracks[0].clips[-1].source_start = at(0)
        high_resolution = fresh()
        high_resolution.sequence.width = 3840
        high_resolution.sequence.height = 2160

        cases = {
            "muted track participates in solo topology": (solo, {}),
            "bus routing": (bus, {}),
            "master gain": (master, {}),
            "mixer mute without the track mute flag": (mix_mute, {}),
            "audio tail beyond the picture": (tail, {}),
            "nested picture dispatch snapshot": (nested, {}),
            "pure audio timeline": (audio_only, {}),
            "selected range longer than eight seconds": (
                fresh(), {"output_start": 0.0, "output_duration": 9.0}),
            "picture carries embedded audio": (fresh(), {"media_overrides": {"has_audio": True}}),
            "picture source rate differs": (fresh(), {"media_overrides": {"r_frame_rate": "30"}}),
            "picture begins on nonzero stream timestamp": (
                fresh(), {"media_overrides": {"video_start_time": .1}}),
            "declared picture extends beyond source": (
                fresh(), {"media_overrides": {"video_duration": SECONDS-1}}),
            "nonfinite picture duration": (fresh(), {"media_overrides": {"video_duration": float("nan")}}),
            "equal metadata rates but irregular timestamps": (fresh(), {"regular_timestamps": False}),
            "mixed sources": (mixed_sources, {}),
            "repeated or reordered source intervals": (overlap, {}),
            "4K canvas keeps its memory-bounded path": (high_resolution, {}),
            "4K source keeps its memory-bounded path": (
                fresh(), {"media_overrides": {"width": 3840, "height": 2160}}),
            "alpha-bearing source": (fresh(), {"media_overrides": {"pix_fmt": "yuva420p"}}),
            "gap in timeline": (gap, {}),
            "retimed picture": (speed, {}),
            "off-grid source trim": (off_lattice, {}),
            "explicit color conversion": (fresh(), {"color_space": "bt709"}),
        }
        for name, (project, options) in cases.items():
            with self.subTest(name=name):
                self.assertEqual(self.selected(project, **options), "windows")


def ffmpeg(*arguments):
    return subprocess.run(["ffmpeg", "-v", "error", *map(str, arguments)],
                          check=True, capture_output=True).stdout


def indexed_media(root):
    video, audio = root/"source.mp4", root/"pulses.wav"
    filter_graph = "drawbox=x=0:y=0:w=128:h=16:color=black:t=fill"
    for bit in range(8):
        filter_graph += (f",drawbox=x={16*bit+2}:y=2:w=12:h=12:color=white:t=fill:"
                         f"enable='mod(floor(n/{1 << bit}),2)'")
    ffmpeg("-f", "lavfi", "-i", f"testsrc2=size={WIDTH}x{HEIGHT}:rate={FPS}:duration={SECONDS}",
           "-vf", filter_graph, "-c:v", "libx264", "-threads", "1", "-preset", "ultrafast",
           "-crf", "17", "-pix_fmt", "yuv420p", "-an", video)
    pcm = np.zeros(SAMPLE_RATE*SECONDS, dtype=np.float64)
    pulse = np.sin(2*np.pi*1500*np.arange(960)/SAMPLE_RATE) * np.hanning(960) * .75
    for instant in MARKERS:
        start = round(instant*SAMPLE_RATE)-480
        pcm[start:start+960] = pulse
    with wave.open(str(audio), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(SAMPLE_RATE)
        wav.writeframes((pcm*32767).astype("<i2").tobytes())
    return video, audio


def decoded_frames(path):
    raw = ffmpeg("-i", path, "-an", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1")
    return np.frombuffer(raw, dtype=np.uint8).reshape(-1, HEIGHT, WIDTH, 3)


def frame_indices(frames):
    indexes = np.zeros(len(frames), dtype=np.int64)
    for bit in range(8):
        centers = frames[:, 4:12, 16*bit+4:16*bit+10, :]
        indexes += (centers.mean(axis=(1, 2, 3)) > 128) * (1 << bit)
    return indexes


def probe(path, *args):
    return json.loads(subprocess.run(["ffprobe", "-v", "error", *args,
        "-of", "json", str(path)], check=True, capture_output=True).stdout)


def decoded_pcm(path):
    # FFmpeg 6 may return encoder padding beyond the MP4 duration. Verify the
    # declared duration separately and compare only the actual timeline.
    raw = ffmpeg("-i", path, "-vn", "-t", SECONDS, "-ar", SAMPLE_RATE, "-ac", 1,
                 "-f", "s16le", "pipe:1")
    return np.frombuffer(raw, dtype="<i2")


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class RealMutedAudioDispatch(unittest.TestCase):
    def test_muted_solo_track_keeps_audio_topology_and_window_strategy(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            video, audio = indexed_media(root)
            project = extra(movie(video, audio), audio_mix={"solo": True})
            before = copy.deepcopy(project.to_dict())
            target = root/"solo.mp4"
            receipt = renderer().render(project, str(target), quality="medium")
            self.assertEqual(project.to_dict(), before)
            self.assertEqual(receipt.get("renderStrategy"), "lossless-windows")
            self.assertFalse(receipt["has_audio"])
            self.assertFalse(probe(target, "-select_streams", "a:0",
                                   "-show_entries", "stream=codec_name")["streams"])
            np.testing.assert_array_equal(frame_indices(decoded_frames(target)),
                                          np.arange(FRAME_COUNT))
            self.assertAlmostEqual(receipt["duration"], SECONDS, places=5)

    def test_independent_muted_clip_at_boundary_does_not_force_windows(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            video, audio = indexed_media(root)
            # Confirm the synthetic reference index is actually encoded.
            np.testing.assert_array_equal(frame_indices(decoded_frames(video)), np.arange(FRAME_COUNT))

            direct_project = movie(video, audio)
            muted_project = extra(copy.deepcopy(direct_project))
            outputs = []
            receipts = []
            for name, project in [("baseline", direct_project), ("muted", muted_project)]:
                before = copy.deepcopy(project.to_dict())
                target = root/f"{name}.mp4"
                receipt = renderer().render(project, str(target), quality="medium")
                self.assertEqual(project.to_dict(), before)
                self.assertEqual(receipt["videoEncoder"], "libx264")
                self.assertFalse(receipt["encoderFallback"])
                self.assertAlmostEqual(receipt["duration"], SECONDS, places=5)
                frames = decoded_frames(target)
                np.testing.assert_array_equal(frame_indices(frames), np.arange(FRAME_COUNT))
                pts = probe(target, "-select_streams", "v:0", "-show_frames",
                            "-show_entries", "frame=best_effort_timestamp_time")
                values = [float(frame["best_effort_timestamp_time"]) for frame in pts["frames"]]
                np.testing.assert_allclose(values, np.arange(FRAME_COUNT)/FPS,
                                           rtol=0, atol=1e-6)
                duration = probe(target, "-select_streams", "a:0", "-show_entries", "stream=duration")
                self.assertAlmostEqual(float(duration["streams"][0]["duration"]), SECONDS, places=5)
                pcm = decoded_pcm(target)
                self.assertEqual(len(pcm), SAMPLE_RATE*SECONDS)
                for instant in MARKERS:
                    center = round(instant*SAMPLE_RATE)
                    pos = np.arange(center-720, center+720)
                    energy = pcm[pos].astype(float)**2
                    self.assertGreater(energy.sum(), 1e8)
                    centroid = (pos*energy).sum()/energy.sum()
                    self.assertLess(abs(centroid-center), 5)
                outputs.append((frames, pcm))
                receipts.append(receipt)

            # Compare actual decoded content/timing with control before the
            # targeted dispatch assertion, so the pre-fix failure is specific.
            a, b = outputs
            self.assertLess(np.abs(a[0].astype(np.int16)-b[0]).mean(), 3)
            self.assertLess(np.sqrt(np.mean((a[1].astype(float)-b[1])**2)), 32)
            self.assertNotEqual(receipts[0].get("renderStrategy"), "lossless-windows")
            self.assertNotEqual(receipts[1].get("renderStrategy"), "lossless-windows",
                                "an independent, fully muted audio clip should not force a window render")


if __name__ == "__main__":
    unittest.main()

