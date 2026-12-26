"""Internally generated map samples keep their authored final frame and clock."""
from contextlib import contextmanager
import copy
import io
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

import numpy as np
from PIL import Image

from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import HttpApi
from cutvoke.rendering.composition_operators import frame as operator_frame
from cutvoke.rendering.render import RenderError, RenderService
from cutvoke.storage.store import ProjectStore


WIDTH, HEIGHT = 128, 96


class LosslessMirror(RenderService):
    """Capture the real full export's composed RGB before lossy inter-frame encoding."""

    def __init__(self, path):
        super().__init__(gpu_effects=False)
        self.gpu_acceleration = False
        self.mirror = path

    def _run_ffmpeg(self, seq, graph, input_paths, out_path, quality, cancel_event,
                    has_audio=False, **kwargs):
        # These tiny, silent, non-windowed fixtures compile one actual graph.
        assert not has_audio and not kwargs.get("lossless", False)
        super()._run_ffmpeg(seq, graph, input_paths, str(self.mirror), quality,
                            cancel_event, has_audio,
                            **dict(kwargs, lossless=True, progress_callback=None))
        return super()._run_ffmpeg(seq, graph, input_paths, out_path, quality,
                                   cancel_event, has_audio, **kwargs)


def decoded(path):
    raw = subprocess.check_output(["ffmpeg", "-v", "error", "-threads", "1", "-i",
        str(path), "-an", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], timeout=30)
    return np.frombuffer(raw, np.uint8).reshape(-1, HEIGHT, WIDTH, 3)


def rgb(data):
    with Image.open(io.BytesIO(data)) as image:
        return np.asarray(image.convert("RGB")).copy()


def mae(a, b):
    return float(np.abs(a.astype(int) - b.astype(int)).mean())


def authored(effect, params, base, t):
    image = operator_frame(dict(params, _operator=effect), WIDTH, HEIGHT, t)
    generated = np.asarray(image)
    if effect == "fractalNoise":
        # With mix=1 the generated grayscale is the composed RGB.
        return generated[..., :3]
    if effect == "turbulentDisplace":
        # Edge-smear displacement samples the source at the signed map
        # coordinates relative to neutral 128. Source and canvas sizes match.
        y, x = np.mgrid[:HEIGHT, :WIDTH]
        dx = generated[..., 0].astype(int) - 128
        dy = generated[..., 1].astype(int) - 128
        return base[np.clip(y + dy, 0, HEIGHT - 1), np.clip(x + dx, 0, WIDTH - 1)]
    if effect == "trackedMask":
        # Binary coverage: no interpolation or alpha quantization ambiguity.
        return (base.astype(int) * generated[..., 3, None].astype(int) // 255).astype(np.uint8)
    return np.asarray(Image.alpha_composite(Image.new("RGBA", (WIDTH, HEIGHT),
        (0, 0, 0, 255)), image).convert("RGB"))


@contextmanager
def project_case(effect, params, base, fps, start_frame, count, speed, following=None):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        store = ProjectStore(str(root / "projects.sqlite"))
        service = EditService(store)
        renderer = LosslessMirror(root / "lossless.mkv")
        rate = fps.to_fraction()
        start = R.of(start_frame * rate.denominator, rate.numerator)
        duration = R.of(count * rate.denominator, rate.numerator)
        source = root / "source.png"
        Image.fromarray(base).save(source)
        project = service.create_project("generated-map-eof", width=WIDTH, height=HEIGHT, fps=fps)
        project.sequence.tracks = [Track("video", "video", [
            Clip("clip", AssetReference("asset", str(source)), start, start + duration,
                 R.of(0), speed=speed, effects=[dict(effectId="cutvoke.fx." + effect,
                                              instanceId="map", params=params)])])]
        if following is not None:
            second = root / "following.png"
            Image.fromarray(following).save(second)
            end = start + duration
            project.sequence.tracks[0].clips.append(Clip("following", AssetReference("following", str(second)),
                end, end + R.of(2 * rate.denominator, rate.numerator), R.of(0)))
        store.save(project)
        project = service.get_project(project.project_id)
        api = HttpApi(service, renderer, media_dir=str(root / "media"))
        try:
            yield root, service, renderer, project, api
        finally:
            api.close()
            service.close()
            store.close()


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class GeneratedMapEofTests(unittest.TestCase):
    def check_case(self, effect, params, base, *, fps=R.of(10), start_frame=0,
                   count=10, speed=R.of(1), window=True):
        rate = fps.to_fraction()
        final_time = float((start_frame + count - 1) / rate)
        label = dict(effect=effect, fps=fps, start_frame=start_frame, speed=speed)
        expected = np.zeros((start_frame + count, HEIGHT, WIDTH, 3), np.uint8)
        for i in range(count):
            expected[start_frame+i] = authored(effect, params, base, float(i / rate))
        self.assertFalse(np.array_equal(expected[-2], expected[-1]),
                         "fixture must animate on the actual final frame")
        with project_case(effect, params, base, fps, start_frame, count, speed) as (root, service, renderer, project, api):
            authority = copy.deepcopy(project.to_dict())
            output = root / "full.mp4"
            result = renderer.render(project, str(output), quality="low")
            full = decoded(output)
            self.assertEqual(full.shape, expected.shape)
            self.assertAlmostEqual(result["duration"], len(expected) / float(rate),
                                   delta=.5 / float(rate))
            with self.subTest(**label, route="full lossless export graph"):
                # The pre-encode frame clock must be exact, not merely the
                # same stale final picture in both preview and full output.
                np.testing.assert_array_equal(decoded(root / "lossless.mkv"), expected)
            still = root / "still.png"
            renderer.extract_still(project, final_time, str(still))
            with self.subTest(**label, route="still"):
                np.testing.assert_array_equal(rgb(still.read_bytes()), expected[-1])
            with self.subTest(**label, route="direct frame"):
                preview = root / "preview.png"
                try:
                    renderer.extract_frame(project, final_time, str(preview), size=(WIDTH, HEIGHT))
                except RenderError as error:
                    self.fail(str(error))
                np.testing.assert_array_equal(rgb(preview.read_bytes()), expected[-1])
            with self.subTest(**label, route="interactive HTTP"):
                status, body = api.handle("POST", f"/api/v1/projects/{project.project_id}/interactive-frame", {
                    "t": final_time, "maximum": 640, "bakedTitles": True,
                    "expectedRevision": project.revision, "expectedSequenceId": project.sequence.id})
                self.assertEqual(status, 200, body)
                np.testing.assert_array_equal(rgb(body["__png__"]), expected[-1])
            if window:
                with self.subTest(**label, route="one-frame prepared playback"):
                    # Real independently encoded H.264 output is lossy;
                    # require exact frame count and the intended sample rather
                    # than a previous or absent generated map.
                    path = root / "window.mp4"
                    ordinary = RenderService(gpu_effects=False)
                    ordinary.gpu_acceleration = False
                    try:
                        ordinary.render_preview_window(project, str(path), final_time, float(1 / rate))
                    except RenderError as error:
                        self.fail(str(error))
                    pixels = decoded(path)
                    self.assertEqual(pixels.shape, (1, HEIGHT, WIDTH, 3))
                    # A blank or wholly unmasked constant picture can be
                    # marginally closer to one of two moving references.
                    self.assertGreater(int(np.ptp(pixels[0], axis=(0, 1)).max()), 20)
                    self.assertLess(mae(pixels[0], expected[-1]), mae(pixels[0], expected[-2]))
            self.assertEqual(service.get_project(project.project_id).to_dict(), authority)

    def test_vector_terminal_sample_is_authored_for_aligned_fractional_and_retimed_clips(self):
        base = np.zeros((HEIGHT, WIDTH, 3), np.uint8)
        cases = [(R.of(10), 0, R.of(1)), (R.of(10), 2, R.of(1)),
                 (R.of(30000, 1001), 2, R.of(1)), (R.of(10), 2, R.of(2)),
                 (R.of(10), 2, R.of(1, 2))]
        for fps, start, speed in cases:
            duration = float(20 / fps.to_fraction())
            params = dict(points=[dict(x=.08, y=.2), dict(x=.94, y=.2), dict(x=.94, y=.9)],
                          closed=False, strokeColor="#0000ff", strokeWidth=.13,
                          trimFrames=[dict(at=0, end=.10), dict(at=duration * 1.4, end=1.)])
            self.check_case("vectorPath", params, base, fps=fps, start_frame=start,
                            count=20, speed=speed, window=False)

    def test_fractional_vector_eof_does_not_leak_across_same_track_cut(self):
        fps, start_frame, count = R.of(30000, 1001), 2, 20
        rate = fps.to_fraction()
        base = np.zeros((HEIGHT, WIDTH, 3), np.uint8)
        solid = np.broadcast_to(np.array([0, 255, 0], np.uint8), base.shape).copy()
        params = dict(points=[dict(x=.08, y=.2), dict(x=.94, y=.2),
                              dict(x=.94, y=.9)], closed=False, strokeColor="#0000ff",
                      strokeWidth=.13, trimFrames=[dict(at=0, end=.10),
                         dict(at=float(count / rate) * 1.4, end=1.)])
        expected = np.zeros((24, HEIGHT, WIDTH, 3), np.uint8)
        for i in range(count):
            expected[start_frame+i] = authored("vectorPath", params, base, float(i / rate))
        expected[22:] = solid
        self.assertFalse(np.array_equal(expected[20], expected[21]))
        with project_case("vectorPath", params, base, fps, start_frame, count, R.of(1),
                          following=solid) as (root, service, renderer, project, api):
            authority = copy.deepcopy(project.to_dict())
            output = root / "full.mp4"
            result = renderer.render(project, str(output), quality="low")
            self.assertEqual(decoded(output).shape, expected.shape)
            self.assertAlmostEqual(result["duration"], 24 / float(rate), delta=.5 / float(rate))
            lossless = decoded(root / "lossless.mkv")
            self.assertEqual(lossless.shape, expected.shape)
            for i in (20, 21, 22, 23):
                with self.subTest(route="full lossless", frame=i):
                    np.testing.assert_array_equal(lossless[i], expected[i])
                with self.subTest(route="paused HTTP", frame=i):
                    status, body = api.handle("POST", f"/api/v1/projects/{project.project_id}/interactive-frame", {
                        "t": float(i / rate), "maximum": 640, "bakedTitles": True,
                        "expectedRevision": project.revision, "expectedSequenceId": project.sequence.id})
                    self.assertEqual(status, 200, body)
                    np.testing.assert_array_equal(rgb(body["__png__"]), expected[i])
            path = root / "cut-window.mp4"
            ordinary = RenderService(gpu_effects=False)
            ordinary.gpu_acceleration = False
            ordinary.render_preview_window(project, str(path), float(20 / rate), float(4 / rate))
            pixels = decoded(path)
            self.assertEqual(pixels.shape, (4, HEIGHT, WIDTH, 3))
            for i in (0, 1):
                with self.subTest(route="prepared cut", frame=20+i):
                    self.assertLess(mae(pixels[i], expected[20+i]), mae(pixels[i], expected[21-i]))
                    self.assertGreater(int(np.ptp(pixels[i], axis=(0, 1)).max()), 20)
            for i in (2, 3):
                with self.subTest(route="prepared cut", frame=20+i):
                    self.assertLess(mae(pixels[i], solid), 5)
                    self.assertGreater(float(pixels[i, ..., 1].mean()), 240)
                    self.assertLess(float(pixels[i, ..., (0, 2)].mean()), 5)
            self.assertEqual(service.get_project(project.project_id).to_dict(), authority)

    def test_other_generated_maps_preserve_final_sample_and_real_one_frame_window(self):
        y, x = np.mgrid[:HEIGHT, :WIDTH]
        pattern = np.zeros((HEIGHT, WIDTH, 3), np.uint8)
        pattern[..., 0] = (x * 11 + y * 3) % 256
        pattern[..., 1] = (x * 3 + y * 13) % 256
        pattern[..., 2] = ((x // 5 + y // 5) % 2) * 255
        black = np.zeros_like(pattern)
        bright = np.broadcast_to(np.array([65, 177, 243], np.uint8), pattern.shape).copy()
        points0 = [dict(x=.1, y=.2), dict(x=.45, y=.2), dict(x=.45, y=.8), dict(x=.1, y=.8)]
        points1 = [dict(x=.5, y=.2), dict(x=.85, y=.2), dict(x=.85, y=.8), dict(x=.5, y=.8)]
        cases = [
            ("fractalNoise", dict(seed=19, mix=1, evolution=1.8), black),
            ("turbulentDisplace", dict(seed=19, amount=20, evolution=2.4), pattern),
            ("trackedMask", dict(points=points0, pathFrames=[dict(at=0, points=points0),
                dict(at=1.5, points=points1)], feather=0), bright),
            ("scene3d", dict(renderer="software", objects=[dict(id="front", shape="plane",
                color="#ff0000", z=.5, scaleX=.65, scaleY=.65,
                poseFrames=[dict(at=0, x=-.5), dict(at=1.5, x=.5)])],
                camera=dict(z=5, fov=45), light=dict(ambient=1, intensity=0),
                depthLayers=4), black),
        ]
        for effect, params, base in cases:
            self.check_case(effect, params, base)


if __name__ == "__main__":
    unittest.main(verbosity=2)
