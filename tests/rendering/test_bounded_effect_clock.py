"""An aligned bounded seek must not drop a generated effect before its first PTS."""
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
from cutvoke.domain.protocol import Command
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import HttpApi
from cutvoke.rendering.preview_window import bounded
from cutvoke.rendering.render import RenderService
from cutvoke.storage.store import ProjectStore


def vector(color):
    return dict(points=[dict(x=.1, y=.25), dict(x=.9, y=.25), dict(x=.9, y=.75)],
                closed=False, strokeColor=color, strokeWidth=.12,
                trimFrames=[dict(at=0, end=.15), dict(at=1.5, end=1)])


def rgb(data):
    with Image.open(io.BytesIO(data)) as image:
        return np.asarray(image.convert("RGB")).copy()


def decoded(path):
    data = subprocess.check_output(["ffmpeg", "-v", "error", "-threads", "1", "-i",
                                    str(path), "-an", "-pix_fmt", "rgb24", "-f",
                                    "rawvideo", "pipe:1"], timeout=30)
    return np.frombuffer(data, np.uint8).reshape(-1, 96, 128, 3)


def blue(image):
    colors = image.astype(int)
    return int(np.count_nonzero(colors[..., 2] > colors[..., 0] + 80))


@contextmanager
def project_case(fps, start, effect, params, source_color="#000000"):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        store = ProjectStore(str(root / "projects.sqlite"))
        service = EditService(store)
        renderer = RenderService(gpu_effects=False)
        renderer.gpu_acceleration = False
        try:
            project = service.create_project("bounded-effect-clock", width=128, height=96, fps=fps)
            source = root / "source.png"
            Image.new("RGB", (128, 96), source_color).save(source)
            clip = Clip("same-clip", AssetReference("asset", str(source)), start,
                        start + R.of(2), R.of(0), effects=[
                            dict(effectId="cutvoke.fx." + effect, instanceId="same-instance",
                                 params=params)])
            project.sequence.tracks = [Track("video", "video", [clip])]
            store.save(project)
            yield root, service, renderer, service.get_project(project.project_id)
        finally:
            service.close()
            store.close()


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class BoundedEffectClockTests(unittest.TestCase):
    def test_revision_guarded_http_aligned_vector_frames_match_static_authority(self):
        cases = [
            (R.of(10), R.of(0), [3, 4, 7, 12]),
            (R.of(10), R.of(2, 10), [5, 9]),
            (R.of(30000, 1001), R.of(2002, 30000), [11, 23, 31]),
        ]
        for fps, start, indices in cases:
            with project_case(fps, start, "vectorPath", vector("#ff0000")) as (root, service, renderer, project):
                authority = copy.deepcopy(project.to_dict())
                commands = [dict(type="effect.update", payload=dict(clipId="same-clip",
                    instanceId="same-instance", params=dict(strokeColor="#0000ff")))]
                candidate = service.preview_command(Command(type="edit.batch",
                    project_id=project.project_id, expected_revision=project.revision,
                    payload=dict(commands=commands)), include_project=True)["project"]
                api = HttpApi(service, render=renderer, media_dir=str(root / "media"))
                try:
                    for frame in indices:
                        with self.subTest(fps=fps, start=start, frame=frame):
                            time = float(frame / fps.to_fraction())
                            still = root / f"still-{frame}.png"
                            renderer.extract_still(candidate, time, str(still))
                            expected = rgb(still.read_bytes())
                            self.assertGreater(blue(expected), 100, "reference must show vector geometry")
                            route = f"/api/v1/projects/{project.project_id}/interactive-frame"
                            status, body = api.handle("POST", route, dict(t=time, maximum=640,
                                commands=commands, bakedTitles=True, expectedRevision=project.revision,
                                expectedSequenceId=project.sequence.id))
                            self.assertEqual(status, 200, body)
                            actual = rgb(body["__png__"])
                            self.assertGreater(blue(actual), 100, "bounded preview dropped vector geometry")
                            np.testing.assert_array_equal(actual, expected)
                    self.assertEqual(service.get_project(project.project_id).to_dict(), authority)
                finally:
                    api.close()

    def test_prepared_window_and_unbounded_full_output_have_visible_vector(self):
        with project_case(R.of(10), R.of(0), "vectorPath", vector("#0000ff")) as (root, _, renderer, project):
            authority = copy.deepcopy(project.to_dict())
            full, window = root / "full.mp4", root / "window.mp4"
            renderer.render(project, str(full), quality="low")
            renderer.render_preview_window(project, str(window), .3, .2)
            expected, actual = decoded(full)[3:5], decoded(window)
            self.assertEqual(actual.shape, expected.shape)
            for left, right in zip(actual, expected):
                self.assertGreater(blue(left), 100, "prepared playback dropped vector geometry")
                self.assertGreater(blue(right), 100)
                self.assertLess(np.abs(left.astype(int) - right.astype(int)).mean(), 6)
            self.assertEqual(project.to_dict(), authority)

    def test_aligned_light_and_existing_ink_mask_use_the_same_frame(self):
        cases = [
            ("lightWeave", dict(layer="all", duration=1.3, amplitude=.2), "#000000", .7),
            ("mask", dict(shape="ink", x=.55, y=.4, feather=.14,
                          motion="minimum-jerk", motionDuration=1.25), "#41b1f3", .3),
        ]
        for effect, params, source_color, at in cases:
            with self.subTest(effect=effect), project_case(R.of(10), R.of(0), effect, params, source_color) as (root, _, renderer, project):
                preview, still = root / "preview.png", root / "still.png"
                renderer.extract_still(project, at, str(still))
                renderer.extract_frame(project, at, str(preview), size=(128, 96))
                expected, actual = rgb(still.read_bytes()), rgb(preview.read_bytes())
                self.assertGreater(blue(expected), 100)
                np.testing.assert_array_equal(actual, expected)

    def test_exact_offset_metadata_does_not_snap_off_grid(self):
        with project_case(R.of(10), R.of(1, 20), "vectorPath", vector("#0000ff")) as (_, _, renderer, project):
            _, clocks, _ = bounded(project, (.3, .5), renderer)
            self.assertAlmostEqual(clocks["same-clip"][0], .25)
            self.assertIsNone(clocks["same-clip"][2])
        fps = R.of(30000, 1001)
        with project_case(fps, R.of(2002, 30000), "vectorPath", vector("#0000ff")) as (_, _, renderer, project):
            _, clocks, _ = bounded(project, (float(23 / fps.to_fraction()),
                                              float(25 / fps.to_fraction())), renderer)
            self.assertEqual(clocks["same-clip"][2], 21)
        renderer._render_ctx.fx_offset = -.125
        renderer._render_ctx.fx_aligned_offset_frames = None
        self.assertEqual(renderer._fx_offset_ticks(), "-0.125000000000/TB")


if __name__ == "__main__":
    unittest.main()
