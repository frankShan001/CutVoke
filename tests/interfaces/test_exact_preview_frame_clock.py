"""Exact sequence-frame numbers sent through numeric preview requests."""
import hashlib
import io
import json
import math
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from http.server import ThreadingHTTPServer
from urllib.request import urlopen
import unittest

from PIL import Image

from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import build_handler, PREVIEW_WINDOW_SECONDS
from cutvoke.interfaces.mcp_server import MCPServer
from cutvoke.rendering.preview_prepare import preview_identity
from cutvoke.rendering.render import RenderError, RenderService
from cutvoke.storage.store import ProjectStore


def frame(fps, index):
    return R.of(index * fps.den, fps.num)


def pixels(path_or_bytes):
    source = io.BytesIO(path_or_bytes) if isinstance(path_or_bytes, bytes) else path_or_bytes
    with Image.open(source) as im:
        im = im.convert('RGB')
        return im.getpixel((im.width // 2, im.height // 2))


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'FFmpeg required')
class ExactPreviewFrameClockTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='cv-exact-clock-')
        self.root = Path(self.tmp.name)
        self.store = ProjectStore(str(self.root / 'projects.sqlite'))
        self.edit = EditService(self.store)
        self.renderer = RenderService(gpu_effects=False)
        self.renderer.gpu_acceleration = False
        self.mcp = MCPServer(self.edit, self.renderer, media_dir=str(self.root / 'media'))
        self.api = self.mcp._agent_tools().api
        self.red, self.blue = self.root / 'red.png', self.root / 'blue.png'
        for p, color in ((self.red, 'red'), (self.blue, 'blue')):
            Image.new('RGB', (64, 48), color).save(p)

    def tearDown(self):
        self.mcp.close()
        self.store.close()
        self.tmp.cleanup()

    def project(self, pid, fps, start, end, start2, end2, *, missing=False):
        p = self.edit.create_project(pid, width=64, height=48, fps=fps)
        path = self.root / 'missing.png' if missing else self.red
        p.sequence.tracks = [Track('v', 'video', [
            Clip('first', AssetReference('red', str(path)), start, end, R.of(0)),
            Clip('later', AssetReference('blue', str(self.blue)), start2, end2, R.of(0))])]
        self.store.save(p)
        return self.edit.get_project(p.project_id)

    def lattice_project(self, pid, fps, start, end, start2, end2, **kwargs):
        return self.project(pid, fps, *(frame(fps, n) for n in (start, end, start2, end2)), **kwargs)

    def call(self, name, **args):
        r = self.mcp.call_tool(name, args)
        self.assertTrue(r['ok'], r)
        return r

    def preview(self, p, times, width=160):
        r = self.call('preview_frames', projectId=p.project_id, expectedRevision=p.revision,
                      times=times, width=width)
        self.assertEqual(r['revision'], p.revision)
        return r['frames']

    def export_pixels(self, p):
        output = self.root / (p.project_id + '.mp4')
        self.call('export', projectId=p.project_id, expectedRevision=p.revision,
                  outPath=str(output), quality='low')
        raw = subprocess.check_output([self.renderer.ffmpeg, '-v', 'error', '-i', str(output),
                                       '-an', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-threads', '1', 'pipe:1'], timeout=60)
        w, h = p.sequence.width, p.sequence.height
        n = w * h * 3
        self.assertEqual(len(raw) % n, 0)
        return [raw[i:i+n] for i in range(0, len(raw), n)]

    def assert_color(self, pixel, channel):
        self.assertGreater(pixel[channel], 240, pixel)
        self.assertLess(max(pixel[i] for i in range(3) if i != channel), 8, pixel)

    def test_agent_gap_and_rendered_title_exact_ntsc_boundaries(self):
        fps = R.of(30000, 1001)
        p = self.lattice_project('image', fps, 5, 11, 15, 20)
        start, end = (float(frame(fps, n).to_fraction()) for n in (5, 11))
        self.assertLess(R.from_float(start), frame(fps, 5))
        self.assertLess(R.from_float(end), frame(fps, 11))
        raw = self.export_pixels(p)
        self.assertEqual(len(raw), 20)
        self.assertLess(max(raw[4]), 8)
        self.assert_color(raw[5][:3], 0)
        self.assert_color(raw[10][:3], 0)
        self.assertLess(max(raw[11]), 8)
        # Seed the actual legacy frame-key namespace from before the clock
        # correction, with the nonempty black PNG that used to cover the gap.
        old_identity = preview_identity(p, 50, self.renderer.effects)
        captions = [s.to_dict().get('captions', []) for s in p.sequences]
        key = hashlib.sha256(json.dumps(['agent-frame-v1', old_identity, captions, end, 160, 120],
                                        sort_keys=True).encode()).hexdigest()
        legacy = 'frame_' + key + '.png'
        black = self.root / 'legacy.png'
        Image.new('RGB', (160, 120), 'black').save(black)
        old = self.api.preview_cache.publish(legacy, black)
        self.assertTrue(Path(old).is_file())
        before = p.to_dict()
        frames = self.preview(p, [start - 1e-5, start, end - 1e-5, end, end + .005])
        self.assertEqual([f['empty'] for f in frames], [True, False, False, True, True])
        self.assert_color(pixels(frames[1]['path']), 0)
        self.assert_color(pixels(frames[2]['path']), 0)
        self.assertEqual(self.edit.get_project(p.project_id).to_dict(), before)

        # A title whose ASS endpoints round down at these two frame times is
        # genuinely visible at frame 22 in the full export. This is a separate
        # witness for the unbounded title coverage path, not an ASS timing fix.
        title = self.edit.create_project('title', width=320, height=180, fps=fps)
        self.call('command_apply', projectId=title.project_id, expectedRevision=title.revision,
                  type='clip.insert', payload={'trackId':'titles','createTrackKind':'text','clipId':'title-clip',
                    'timelineStart':frame(fps,22).to_json(),'timelineEnd':frame(fps,25).to_json(),
                    'text':{'content':'WOW','fontFamily':'Noto Sans SC','fontSize':120,'align':'center',
                            'x':.5,'y':.5,'color':'#FFFFFF','strokeWidth':0,'shadow':0}})
        title = self.edit.get_project(title.project_id)
        large_blue = self.root / 'large-blue.png'
        Image.new('RGB', (320,180), 'blue').save(large_blue)
        asset = self.call('media_import', projectId=title.project_id, paths=[str(large_blue)])['assets'][0]['assetId']
        self.call('command_apply', projectId=title.project_id, expectedRevision=title.revision,
                  type='clip.insert', payload={'trackId':'v','createTrackKind':'video','clipId':'tail',
                    'assetId':asset,'timelineStart':frame(fps,30).to_json(),'timelineEnd':frame(fps,35).to_json()})
        title = self.edit.get_project(title.project_id)
        data = self.export_pixels(title)
        self.assertEqual(len(data), 35)
        self.assertLess(max(data[21]), 8)
        self.assertGreater(max(data[22]), 240)
        self.assertGreater(max(data[24]), 240)
        self.assertLess(max(data[25]), 8)
        actual = self.preview(title, [float(frame(fps,n).to_fraction()) for n in (21,22,24,25)], width=320)
        self.assertEqual([f['empty'] for f in actual], [True, False, False, True])
        for sample in actual[1:3]:
            with Image.open(sample['path']) as image:
                self.assertGreater(image.convert('L').getextrema()[1], 240)

    def test_real_http_poster_exact_fractional_reconstruction_and_old_cache(self):
        fps = R.of(24000, 1001)
        p = self.lattice_project('poster', fps, 9, 17, 20, 25)
        self.assertLess(9 / float(fps.to_fraction()), float(frame(fps,9).to_fraction()))
        raw = self.export_pixels(p)
        self.assertEqual(len(raw), 25)
        self.assert_color(raw[9][:3], 0)
        self.assertLess(max(raw[17]), 8)
        # Seed a legacy poster cache entry for frame 17 with its real metadata.
        stop = R.of(PREVIEW_WINDOW_SECONDS)
        sliced = self.api._slice_preview_window_project(p, R.of(0), stop, preserve_sidechain_history=False)
        deps = sliced[0] if sliced else p
        old_identity = preview_identity(deps, 50, self.renderer.effects)
        digest = hashlib.sha256(json.dumps([old_identity, 17, (64,48)]).encode()).hexdigest()[:32]
        black = self.root / 'legacy-poster.png'
        Image.new('RGB', (64,48), 'black').save(black)
        old = self.api.preview_cache.publish('frame_' + digest + '.png', black, {'frame':17,'size':(64,48)})
        self.assertTrue(Path(old).is_file())
        server = ThreadingHTTPServer(('127.0.0.1', 0), build_handler(self.api))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for index, channel in ((8,None),(9,0),(10,0),(16,0),(17,None),(19,None),(20,2),(24,2)):
                with self.subTest(frame=index):
                    at = float(frame(fps,index).to_fraction())
                    url = f'http://127.0.0.1:{server.server_port}/api/v1/projects/poster/preview-frame?t={at}&size=64x48'
                    with urlopen(url, timeout=45) as response:
                        self.assertEqual(response.status, 204 if channel is None else 200)
                        body = response.read()
                        if channel is not None:
                            self.assert_color(pixels(body), channel)
                            self.assert_color(raw[index][:3], channel)
                        else:
                            self.assertEqual(body, b'')
                            self.assertLess(max(raw[index]), 8)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_missing_active_source_and_raw_noncanonical_controls(self):
        fps = R.of(30000,1001)
        p = self.lattice_project('missing', fps, 5, 11, 20, 25, missing=True)
        a, b = (float(frame(fps,n).to_fraction()) for n in (5,11))
        def direct(p,t):
            path = self.root / ('direct-' + repr(t) + '.png')
            output = self.renderer.extract_frame(p,t,str(path))
            return pixels(output) if output else None
        self.assertIsNone(direct(p, math.nextafter(a, -math.inf)))
        with self.assertRaisesRegex(RenderError, 'source file missing for clip first'):
            direct(p,a)
        with self.assertRaisesRegex(RenderError, 'source file missing for clip first'):
            direct(p,math.nextafter(a,math.inf))
        with self.assertRaisesRegex(RenderError, 'source file missing for clip first'):
            direct(p,math.nextafter(b,-math.inf))
        self.assertIsNone(direct(p,b))
        self.assertIsNone(direct(p,math.nextafter(b,math.inf)))
        self.assertIsNone(direct(p,float(frame(fps,25).to_fraction())))
        up = self.lattice_project('roundup', fps, 1, 4, 20, 25)
        t = float(frame(fps,1).to_fraction())
        self.assertGreater(R.from_float(t), frame(fps,1))
        self.assert_color(direct(up,t), 0)
        self.assert_color(direct(up,math.nextafter(t,math.inf)),0)
        # Legacy true subframe coverage uses the raw playhead, not the
        # containing frame. Preserve even the covered-but-black distinction.
        off = self.project('off-grid', R.of(30), R.of(101,1000), R.of(151,1000), R.of(2,3), R.of(1))
        self.assertIsNone(direct(off,.1))
        self.assertEqual(direct(off,.11),(0,0,0))
        self.assert_color(direct(off,.14),0)
        self.assertIsNone(direct(off,.151))
        self.assertIsNone(direct(off,.16))


if __name__ == '__main__':
    unittest.main()
