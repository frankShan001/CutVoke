"""Ordinary static text clips use half-open sequence-frame boundaries."""
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from http.server import ThreadingHTTPServer
from urllib.request import urlopen
import unittest

from PIL import Image

from cutvoke.domain.model import Caption
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import build_handler, PREVIEW_WINDOW_SECONDS
from cutvoke.interfaces.mcp_server import MCPServer
from cutvoke.rendering.caption_render import build_ass
from cutvoke.rendering.preview_prepare import preview_identity
from cutvoke.rendering.render import RenderService
from cutvoke.storage.store import ProjectStore


def frame(fps, index):
    return R.of(index * fps.den, fps.num)


def colors(source):
    """Identify saturated glyph pixels and exclude low-value H.264 artifacts."""
    if isinstance(source, bytes):
        source = io.BytesIO(source)
    with Image.open(source) as image:
        rgb = image.convert('RGB').tobytes()
    rows = list(zip(rgb[0::3],rgb[1::3],rgb[2::3]))
    return tuple(any(pixel[n] > 140 and
                     pixel[n] > max(pixel[i] for i in range(3) if i != n) + 70
                     for pixel in rows) for n in range(3))


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'FFmpeg required')
class StaticTitleFrameClockTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='cv-static-title-clock-')
        self.root = Path(self.tmp.name)
        self.store = ProjectStore(str(self.root / 'projects.sqlite'))
        self.edit = EditService(self.store)
        self.renderer = RenderService(gpu_effects=False)
        self.renderer.gpu_acceleration = False
        self.mcp = MCPServer(self.edit, self.renderer, media_dir=str(self.root / 'media'))
        self.api = self.mcp._agent_tools().api
        self.black = self.root / 'black.png'
        Image.new('RGB', (320, 180), 'black').save(self.black)

    def tearDown(self):
        self.mcp.close()
        self.store.close()
        self.tmp.cleanup()

    def call(self, name, **args):
        result = self.mcp.call_tool(name, args)
        self.assertTrue(result['ok'], result)
        return result

    def edit_project(self, project_id, kind, payload):
        return self.call('command_apply', projectId=project_id,
                         expectedRevision=self.edit.get_project(project_id).revision,
                         type=kind, payload=payload)

    def project(self, pid, fps, ending):
        self.edit.create_project(pid, width=320, height=180, fps=fps)
        asset = self.call('media_import', projectId=pid, paths=[str(self.black)])['assets'][0]['assetId']
        self.edit_project(pid, 'clip.insert', {'trackId':'v', 'createTrackKind':'video',
            'clipId':'base', 'assetId':asset, 'timelineStart':R.of(0).to_json(),
            'timelineEnd':frame(fps, ending).to_json()})

    def title(self, pid, cid, start, end, color, **extra):
        create = ({'createTrackKind':'text'} if not any(
            t.id == 'titles' for t in self.edit.get_project(pid).sequence.tracks) else {})
        self.edit_project(pid, 'clip.insert', {'trackId':'titles', **create, 'clipId':cid, 'timelineStart':start.to_json(), 'timelineEnd':end.to_json(),
            'text':{'content':'WOW', 'fontFamily':'Noto Sans SC', 'fontSize':180,
                    'align':'center', 'x':.5, 'y':.5, 'color':color,
                    'strokeWidth':0, 'shadow':0, **extra}})

    def decode(self, output):
        raw = subprocess.check_output([self.renderer.ffmpeg, '-v', 'error', '-i', str(output),
            '-an', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-threads', '1', 'pipe:1'], timeout=60)
        n = 320 * 180 * 3
        self.assertEqual(len(raw) % n, 0)
        return [Image.frombytes('RGB', (320,180), raw[i:i+n]) for i in range(0,len(raw),n)]

    def export_frames(self, pid):
        output = self.root / (pid + '.mp4')
        self.call('export', projectId=pid, expectedRevision=self.edit.get_project(pid).revision,
                  outPath=str(output), quality='low')
        return self.decode(output)

    def frame_colors(self, image):
        result = io.BytesIO()
        image.save(result, format='PNG')
        return colors(result.getvalue())

    def preview(self, pid, fps, indexes):
        p = self.edit.get_project(pid)
        frames = []
        for offset in range(0,len(indexes),6):
            frames.extend(self.call('preview_frames', projectId=pid, expectedRevision=p.revision,
                times=[float(frame(fps,n).to_fraction()) for n in indexes[offset:offset+6]],
                width=320)['frames'])
        self.assertTrue(all(not f['empty'] for f in frames))
        return [colors(f['path']) for f in frames]

    def test_adjacent_exact_and_off_grid_titles(self):
        none, red, green, blue = ((False,False,False), (True,False,False),
                                  (False,True,False), (False,False,True))
        for fps in (R.of(24), R.of(24000,1001), R.of(30000,1001), R.of(60), R.of(90), R.of(999,10)):
            pid = 'fps-%s-%s' % (fps.num, fps.den)
            self.project(pid, fps, 28)
            self.title(pid,'red',frame(fps,5),frame(fps,11),'#FF0000')
            self.title(pid,'green',frame(fps,11),frame(fps,16),'#00FF00')
            # Exactly one frame (18) lies on the interval's interior.
            self.title(pid,'one',frame(fps,17)+R.of(1,1000),
                       frame(fps,19)-R.of(1,1000),'#0000FF')
            # No frame lies inside this sub-frame interval.
            self.title(pid,'none',frame(fps,20)+R.of(1,1000),
                       frame(fps,21)-R.of(1,1000),'#FF0000')
            exported = self.export_frames(pid)
            indexes = (4,5,10,11,15,16,17,18,19,20,21)
            wanted = [none,red,red,green,green,none,none,blue,none,none,none]
            with self.subTest(fps=str(fps), route='export'):
                self.assertEqual(len(exported),28)
                self.assertEqual([self.frame_colors(exported[n]) for n in indexes], wanted)
            with self.subTest(fps=str(fps), route='MCP'):
                self.assertEqual(self.preview(pid,fps,indexes),wanted)

    def test_absolute_clock_late_preview_legacy_cache_and_range(self):
        fps = R.of(30000,1001)
        pid = 'late'
        self.project(pid,fps,78)
        self.title(pid,'late-title',frame(fps,65),frame(fps,71),'#FF0000')
        none, red = (False,False,False), (True,False,False)
        indexes = (64,65,70,71)
        expected = [none,red,red,none]
        exported = self.export_frames(pid)
        self.assertEqual([self.frame_colors(exported[n]) for n in indexes],expected)
        p = self.edit.get_project(pid)
        at = float(frame(fps,65).to_fraction())
        old_identity = preview_identity(p,51,self.renderer.effects)
        captions = [s.to_dict().get('captions',[]) for s in p.sequences]
        key = hashlib.sha256(json.dumps(['agent-frame-v1',old_identity,captions,at,320,180],
                                       sort_keys=True).encode()).hexdigest()
        old_source = self.root/'old-agent.png'
        shutil.copyfile(self.black,old_source)
        old = self.api.preview_cache.publish('frame_'+key+'.png', old_source)
        self.assertTrue(Path(old).is_file())
        # Real HTTP settled poster uses a dependency-scoped preview identity.
        start = R.of(2)
        stop = start + R.of(PREVIEW_WINDOW_SECONDS)
        sliced = self.api._slice_preview_window_project(p,start,stop,preserve_sidechain_history=False)
        deps = sliced[0] if sliced else p
        old_identity = preview_identity(deps,51,self.renderer.effects)
        digest = hashlib.sha256(json.dumps([old_identity,65,(320,180)]).encode()).hexdigest()[:32]
        old_source = self.root/'old-poster.png'
        shutil.copyfile(self.black,old_source)
        old_poster = self.api.preview_cache.publish('frame_'+digest+'.png',old_source,
                                                    {'frame':65,'size':(320,180)})
        self.assertTrue(Path(old_poster).is_file())
        self.assertEqual(self.preview(pid,fps,indexes), expected)
        server=ThreadingHTTPServer(('127.0.0.1',0),build_handler(self.api))
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        try:
            actual=[]
            for n in indexes:
                url=f'http://127.0.0.1:{server.server_port}/api/v1/projects/{pid}/preview-frame?t={float(frame(fps,n).to_fraction())}&size=320x180'
                with urlopen(url,timeout=45) as response:
                    self.assertEqual(response.status,200)
                    actual.append(colors(response.read()))
            self.assertEqual(actual,expected)
        finally:
            server.shutdown();server.server_close();thread.join()
        self.assertTrue(Path(old).is_file())
        self.assertTrue(Path(old_poster).is_file())
        # Ranged export starts before the title. Same authored clock, despite
        # output frame numbering beginning at zero.
        ranged=self.root/'range.mp4'
        self.edit_project(pid,'export.video',{'outPath':str(ranged),'quality':'low',
            'range':{'start':float(frame(fps,64).to_fraction()),
                     'end':float(frame(fps,73).to_fraction())}})
        actual_range=self.decode(ranged)
        self.assertEqual([self.frame_colors(f) for f in actual_range],
                         [self.frame_colors(f) for f in exported[64:73]])
        self.assertEqual(self.edit.get_project(pid).to_dict(), p.to_dict())

    def test_late_exact_centisecond_not_lost_to_libass_truncation(self):
        # FFmpeg may truncate frame 803 at 25/50fps to one millisecond before
        # its exact centisecond when converting PTS through floating point.
        # A single prior centisecond is safe because these rates are <100.
        for rate in (25, 50):
            fps=R.of(rate)
            pid=f'centisecond-{rate}'
            self.project(pid,fps,808)
            self.title(pid,'title',frame(fps,803),frame(fps,806),'#FF0000')
            samples=(802,803,804,805,806)
            red,none=(True,False,False),(False,False,False)
            expected=[none,red,red,red,none]
            exported=self.export_frames(pid)
            with self.subTest(rate=rate,route='export'):
                self.assertEqual([self.frame_colors(exported[n]) for n in samples],expected)
            with self.subTest(rate=rate,route='MCP'):
                self.assertEqual(self.preview(pid,fps,samples),expected)

    def test_transparent_still_alpha_obeys_static_title_boundary(self):
        fps=R.of(30000,1001)
        self.black=self.root/'transparent.png'
        Image.new('RGBA',(320,180),(0,0,0,0)).save(self.black)
        pid='alpha'
        self.project(pid,fps,18)
        self.title(pid,'title',frame(fps,5),frame(fps,11),'#FF0000')
        p=self.edit.get_project(pid)
        for n in (4,5,10,11):
            output=self.root/f'alpha-{n}.png'
            self.renderer.extract_still(p,float(frame(fps,n).to_fraction()),str(output),alpha=True)
            with Image.open(output) as image:
                alpha=image.convert('RGBA').getchannel('A')
                peak=alpha.getextrema()[1]
                visible=sum(alpha.histogram()[1:])
            with self.subTest(frame=n):
                if n in (5,10):
                    self.assertGreater(peak,200)
                    self.assertGreater(visible,100)
                else:
                    self.assertEqual(peak,0)

    def test_ordinary_caption_ass_timing_unchanged(self):
        cap = Caption(id='caption',text='ordinary', start=frame(R.of(30000,1001),5),
                      end=frame(R.of(30000,1001),11))
        ordinary = build_ass([cap],320,180,css_caption_ids={'caption'})
        self.assertIn('0:00:00.17,0:00:00.37',ordinary)


if __name__ == '__main__':
    unittest.main()
