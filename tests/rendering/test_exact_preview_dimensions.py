"""Preview bounds use exact integer geometry without editing the authored canvas."""
import copy
import io
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from PIL import Image
from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import HttpApi
from cutvoke.rendering.preview_quality import dimensions, snapshot
from cutvoke.rendering.render import RenderService


class ExactPreviewDimensionsTests(unittest.TestCase):
    def test_exact_even_long_edge_and_existing_special_cases(self):
        cases = [
            (606, 1212, 640, (320, 640)),
            (1212, 606, 640, (640, 320)),
            (1162, 2324, 1280, (640, 1280)),
            (274, 596, 480, (220, 480)),
            (1080, 2338, 480, (220, 480)),
            (606, 1212, 641, (320, 640)),
            (606, 1212, 640.0, (320, 640)),
            (221, 480, 480, (221, 480)),
            (221, 480, 640, (221, 480)),
            (221, 480, None, (221, 480)),
            (221, 480, 0, (221, 480)),
            (2, 8192, 640, (2, 640)),
            (606, 1212, 1, (2, 2)),
        ]
        for width, height, maximum, expected in cases:
            with self.subTest(width=width, height=height, maximum=maximum):
                result = dimensions(SimpleNamespace(width=width, height=height), maximum)
                self.assertEqual(result, expected)
                self.assertTrue(all(type(n) is int for n in result))

    def test_snapshot_transform_scales_on_both_axes_without_mutation(self):
        project = EditService().create_project('proxy-geometry', width=606, height=1212)
        clip = Clip('clip', AssetReference('a', 'fixture.png'), R.of(0), R.of(1), R.of(0),
                    effects=[dict(effectId='cutvoke.transform', params=dict(position=dict(x=30.3, y=60.6)))])
        project.sequence.tracks = [Track('v', 'video', [clip])]
        before = copy.deepcopy(project.to_dict())
        proxy, scale = snapshot(project, 640)
        self.assertEqual((proxy.sequence.width, proxy.sequence.height), (320, 640))
        position = proxy.sequence.tracks[0].clips[0].effects[0]['params']['position']
        self.assertAlmostEqual(position['x'], 16)
        self.assertAlmostEqual(position['y'], 32)
        self.assertEqual(scale, 320/606)
        self.assertEqual(project.to_dict(), before)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'FFmpeg required')
    def test_http_actual_poster_and_window_reuse_exact_geometry(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / 'source.png'
            im = Image.new('RGB', (606, 1212), (20, 40, 90))
            im.paste((230, 25, 35), (0, 0, 303, 1212))
            im.save(source)
            service = EditService()
            renderer = RenderService(gpu_effects=False)
            api = HttpApi(service, renderer, media_dir=str(Path(root) / 'cache'))
            try:
                for pid, w, h, maximum, expected in [
                    ('poster', 606, 1212, 640, (320, 640)),
                    ('window', 1162, 2324, 1280, (640, 1280)),
                    ('control', 640, 1280, 640, (320, 640)),
                ]:
                    project = service.create_project(pid, width=w, height=h, fps=R.of(6))
                    project.sequence.tracks = [Track('v', 'video', [
                        Clip('clip', AssetReference('a', str(source)), R.of(0), R.of(1), R.of(0))])]
                    before = copy.deepcopy(project.to_dict())
                    path = f'/api/v1/projects/{pid}/interactive-frame'
                    with patch.object(renderer, '_compile', wraps=renderer._compile) as compiled:
                        status, data = api._dispatch('POST', path, {'t': .5, 'maximum': maximum})
                    self.assertEqual(status, 200)
                    self.assertTrue(compiled.call_args_list)
                    self.assertEqual([(c.args[0].width, c.args[0].height)
                                      for c in compiled.call_args_list], [expected])
                    frame = Image.open(io.BytesIO(data['__png__'])).convert('RGB')
                    self.assertEqual(frame.size, expected)
                    self.assertGreater(frame.getpixel((expected[0]//4, expected[1]//2))[0], 200)
                    with patch.object(renderer, 'extract_frame', side_effect=AssertionError('cache not reused')):
                        self.assertEqual(api._dispatch('POST', path, {'t': .5, 'maximum': maximum}), (200, data))
                    if pid == 'window':
                        path = f'/api/v1/projects/{pid}/preview-window'
                        status, result = api.handle('GET', path, {'index': 0})
                        self.assertEqual(status, 200)
                        info = renderer.probe_media(result['__video_path__'])
                        self.assertEqual((info['width'], info['height']), expected)
                        self.assertEqual(result['duration'], 1)
                        with patch.object(renderer, 'render_preview_window', side_effect=AssertionError('cache not reused')):
                            status2, result2 = api.handle('GET', path, {'index': 0})
                        self.assertEqual(status2, 200)
                        self.assertEqual(result2['__video_etag__'], result['__video_etag__'])
                    self.assertEqual(service.get_project(pid).to_dict(), before)
            finally:
                api.close()

if __name__ == '__main__':
    unittest.main()
