"""Audio analysis must describe one real, decodable source audio stream."""

from __future__ import annotations

import array
import json
import math
import shutil
import subprocess
import tempfile
import threading
import unittest
import wave
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import build_handler
from cutvoke.interfaces.mcp_server import MCPServer
from cutvoke.rendering.render import RenderService
from cutvoke.rendering.audio_analysis import _ebur128, _probe
from cutvoke.storage.store import ProjectStore


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class AudioAnalysisInputTests(unittest.TestCase):
    sample_rate = 44100

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="cv-audio-analysis-")
        self.root = Path(self.temp.name)
        self.store = ProjectStore(str(self.root / "projects.sqlite"))
        self.service = EditService(self.store)
        self.renderer = RenderService(gpu_effects=False)
        self.renderer.gpu_acceleration = False
        self.mcp = MCPServer(self.service, self.renderer, media_dir=str(self.root / "media"))
        self.project = self.service.create_project("audio-test", width=96, height=64)
        self.initial = self.project.to_dict()
        self.api = self.mcp._agent_tools().api
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(self.api))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.mcp.close()
        self.store.close()
        self.temp.cleanup()

    def wav(self, name, samples, channels=1):
        path = self.root / (name + ".wav")
        with wave.open(str(path), "wb") as output:
            output.setnchannels(channels)
            output.setsampwidth(2)
            output.setframerate(self.sample_rate)
            output.writeframes(samples.tobytes())
        return path

    def clicks(self):
        samples = array.array("h", [0]) * (self.sample_rate * 8)
        for beat in range(15):
            onset = round((.2 + beat * .5) * self.sample_rate)
            for index in range(onset, onset + 600):
                samples[index] = 25000
        return self.wav("clicks", samples)

    def ffmpeg(self, *args):
        subprocess.run([self.renderer.ffmpeg, "-v", "error", "-y", *map(str, args)],
                       check=True, capture_output=True, timeout=60)

    def both(self, path):
        original = path.read_bytes() if path.exists() else None
        mcp = self.mcp.call_tool("command_apply", {
            "projectId": self.project.project_id,
            "expectedRevision": self.project.revision,
            "type": "audio.analyze",
            "payload": {"audioPath": str(path)},
        })
        req = Request(f"http://127.0.0.1:{self.server.server_port}/api/v1/audio/analyze",
                      data=json.dumps({"audioPath": str(path)}).encode(),
                      headers={"Content-Type": "application/json"})
        try:
            with urlopen(req, timeout=60) as response:
                status, payload = response.status, json.load(response)
        except HTTPError as error:
            status, payload = error.code, json.load(error)
        self.assertEqual(path.read_bytes() if path.exists() else None, original)
        self.assertEqual(self.service.get_project(self.project.project_id).to_dict(), self.initial)
        return mcp, status, payload

    def analyzed(self, path):
        mcp, status, payload = self.both(path)
        self.assertTrue(mcp["ok"], mcp)
        self.assertEqual(status, 200, payload)
        self.assertEqual(mcp["changedEntities"][0]["result"], payload)
        self.assertEqual(mcp["revision"], "")
        return payload

    def test_invalid_no_audio_empty_and_truncated_decode_are_failures(self):
        corrupt = self.root / "broken.wav"
        corrupt.write_bytes(b"not an audio container")
        video = self.root / "no-audio.mp4"
        self.ffmpeg("-f", "lavfi", "-i", "color=c=black:s=96x64:r=12",
                    "-t", "1", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", video)
        empty = self.wav("empty", array.array("h"))
        # Odd trailing PCM byte causes a real FFmpeg decoder error; a default
        # decode may nevertheless return exit 0 and publish a partial buffer.
        truncated = self.root / "truncated.wav"
        truncated.write_bytes(self.clicks().read_bytes()[:20001])
        for path in (corrupt, video, empty, truncated, self.root / "missing.wav"):
            mcp, status, payload = self.both(path)
            with self.subTest(path=path.name, route="MCP"):
                self.assertFalse(mcp["ok"], mcp)
                self.assertEqual(mcp["error"]["code"], "INVALID_ARGUMENT")
                self.assertTrue(mcp["error"]["message"])
            with self.subTest(path=path.name, route="HTTP"):
                self.assertEqual(status, 400, payload)
                self.assertEqual(payload["error"]["code"], "INVALID_ARGUMENT")
                self.assertTrue(payload["error"]["message"])
                self.assertFalse(payload["error"]["committed"])

    def test_first_audio_metadata_loudness_and_attacks_share_the_same_stream(self):
        clicks = self.clicks()
        baseline = self.analyzed(clicks)
        self.assertAlmostEqual(baseline["bpm"], 120, delta=2)
        self.assertEqual(len(baseline["beats"]), 15)
        for index, beat in enumerate(baseline["beats"]):
            self.assertAlmostEqual(beat, .2 + index * .5, delta=.03)
        mixed = self.root / "multiple-audio.mkv"
        # First stream: real 44.1 kHz mono transient track. Second stream:
        # silent 48 kHz stereo with default disposition. FFmpeg auto-map
        # selects that second stream, contrary to first-audio metadata.
        self.ffmpeg("-i", clicks, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
                    "-map", "0:a", "-map", "1:a", "-c:a", "pcm_s16le",
                    "-disposition:a:0", "0", "-disposition:a:1", "default", "-t", "8", mixed)
        actual = self.analyzed(mixed)
        self.assertEqual(actual["sampleRate"], self.sample_rate)
        self.assertEqual(actual["channels"], 1)
        self.assertEqual(actual["beats"], baseline["beats"])
        self.assertEqual(actual["bpm"], baseline["bpm"])
        self.assertEqual(actual["loudnessI"], baseline["loudnessI"])

    def test_valid_encoded_audio_remains_analyzable(self):
        encoded = self.root / "clicks.m4a"
        self.ffmpeg("-i", self.clicks(), "-c:a", "aac", encoded)
        result = self.analyzed(encoded)
        self.assertEqual(result["sampleRate"], self.sample_rate)
        self.assertEqual(result["channels"], 1)
        self.assertAlmostEqual(result["bpm"], 120, delta=3)
        self.assertGreaterEqual(len(result["beats"]), 12)
        self.assertAlmostEqual(result["beats"][0], .2, delta=.03)

    def test_failed_loudness_measurement_and_probe_only_compatibility(self):
        # A nonzero ebur128 exit may have emitted an apparently valid partial
        # summary. The caller must fall back to a full decoded PCM measure.
        with patch("cutvoke.rendering.audio_analysis.subprocess.run",
                   return_value=subprocess.CompletedProcess([], 1, "", "I: -12.3 LUFS")):
            self.assertIsNone(_ebur128("unused.wav", "ffmpeg"))
        # auto_caption._probe_duration uses the non-strict probe, not analysis.
        with patch("cutvoke.rendering.audio_analysis.subprocess.run",
                   side_effect=subprocess.TimeoutExpired("ffprobe", 60)):
            self.assertEqual(_probe("unused.wav", "ffprobe"), (0.0, 0, 0))
            with self.assertRaisesRegex(RuntimeError, "timed out"):
                _probe("unused.wav", "ffprobe", strict=True)

    def test_silence_and_steady_antiphase_stereo_are_valid_without_beats(self):
        silence = self.wav("silence", array.array("h", [0]) * self.sample_rate)
        tone = array.array("h")
        for i in range(self.sample_rate):
            value = round(15000 * math.sin(2 * math.pi * 440 * i / self.sample_rate))
            tone.extend((value, -value))
        antiphase = self.wav("antiphase", tone, channels=2)
        quiet = self.analyzed(silence)
        self.assertEqual(quiet["channels"], 1)
        self.assertIsNone(quiet["bpm"])
        self.assertEqual(quiet["beats"], [])
        # ebur128's silence-floor value is legitimate; no onset is invented.
        if quiet["loudnessI"] is not None:
            self.assertLessEqual(quiet["loudnessI"], -60)
        stereo = self.analyzed(antiphase)
        self.assertEqual(stereo["channels"], 2)
        self.assertIsNone(stereo["bpm"])
        self.assertEqual(stereo["beats"], [])
        # Signal energy remains meaningful even though a mono downmix cancels.
        self.assertIsNotNone(stereo["loudnessI"])
        self.assertGreater(stereo["loudnessI"], -30)

if __name__ == "__main__":
    unittest.main()
