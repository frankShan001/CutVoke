"""Real FFmpeg frames for the shared motion-title event boundaries."""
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

from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import build_handler
from cutvoke.interfaces.mcp_server import MCPServer
from cutvoke.rendering.preview_prepare import preview_identity
from cutvoke.rendering.render import RenderService
from cutvoke.storage.store import ProjectStore


def frame_time(rate, frame):
    rate = rate if isinstance(rate, R) else R.of(rate)
    return R.of(frame * rate.den, rate.num)


def when(rate, frame):
    return frame_time(rate, frame).to_json()


def seconds(rate, frame):
    return float(frame_time(rate, frame).to_fraction())


def offset(image):
    if isinstance(image, bytes):
        image = Image.open(io.BytesIO(image))
    elif not isinstance(image, Image.Image):
        image = Image.open(image)
    with image:
        gray = image.convert('L')
        bounds = gray.point(lambda x: 255 if x > 100 else 0).getbbox()
        return None if bounds is None else (bounds[0] + bounds[2] - gray.width) / 2


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'FFmpeg required')
class MotionTitleFrameClockTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='cv-motion-title-clock-')
        self.root = Path(self.tmp.name)
        self.store = ProjectStore(str(self.root / 'projects.sqlite'))
        self.edit = EditService(self.store)
        self.renderer = RenderService(gpu_effects=False)
        self.renderer.gpu_acceleration = False
        self.mcp = MCPServer(self.edit, self.renderer, media_dir=str(self.root / 'media'))
        self.api = self.mcp._agent_tools().api
        self.black = self.root / 'black.png'
        Image.new('RGB', (320,180), 'black').save(self.black)

    def tearDown(self):
        self.mcp.close();self.store.close();self.tmp.cleanup()

    def call(self, name, **args):
        result = self.mcp.call_tool(name,args)
        self.assertTrue(result['ok'],result)
        return result

    def edit_project(self, pid, kind, **payload):
        return self.call('command_apply', projectId=pid,
                         expectedRevision=self.edit.get_project(pid).revision,
                         type=kind,payload=payload)

    def project(self, pid, rate, start=800, end=806, animated=True, base_end=808):
        fps = rate if isinstance(rate, R) else R.of(rate)
        self.edit.create_project(pid,width=320,height=180,fps=fps)
        asset = self.call('media_import',projectId=pid,paths=[str(self.black)])['assets'][0]['assetId']
        self.edit_project(pid,'clip.insert', trackId='v',createTrackKind='video',clipId='base',
                          assetId=asset,timelineStart=when(rate,0),timelineEnd=when(rate,base_end))
        text = dict(content='HHHH',fontFamily='Noto Sans SC',fontSize=150,align='center',
                    x=.5,y=.5,color='#FFFFFF',strokeWidth=0,shadow=0,
                    animInStyle='none',animOutStyle='none')
        if not animated:
            # Outer rim routes through the same motion event compiler, even
            # though the actual geometry holds from entrance through exit.
            text.update(outerStrokeWidth=2,outerStrokeColor='#FFFFFF')
        self.edit_project(pid,'clip.insert',trackId='t',createTrackKind='text',clipId='title',
                          timelineStart=when(rate,start),timelineEnd=when(rate,end),text=text)
        if animated:
            points=[dict(at=seconds(rate,n),x=x,y=90) for n,x in ((0,160),(2,160),(3,220),(4,160),(6,160))]
            self.edit_project(pid,'clip.motionPath',clipId='title',points=points)
        return self.edit.get_project(pid)

    def assert_offsets(self, actual, expected):
        self.assertEqual(len(actual),len(expected),actual)
        for a,e in zip(actual,expected):
            if e is None:
                self.assertIsNone(a,actual)
            else:
                self.assertIsNotNone(a,actual)
                self.assertLessEqual(abs(a-e),1.5,actual)

    def decode(self, path, first, last):
        raw=subprocess.check_output([self.renderer.ffmpeg,'-v','error','-i',str(path),
               '-vf',f'select=between(n\\,{first}\\,{last})','-fps_mode','vfr','-an',
               '-f','rawvideo','-pix_fmt','rgb24','-threads','1','pipe:1'],timeout=60)
        stride=320*180*3
        self.assertEqual(len(raw), (last-first+1)*stride)
        return [offset(Image.frombytes('RGB',(320,180),raw[i:i+stride])) for i in range(0,len(raw),stride)]

    def export(self, pid, first, last):
        output=self.root/f'{pid}.mp4'
        p=self.edit.get_project(pid)
        self.call('export',projectId=pid,expectedRevision=p.revision,outPath=str(output),quality='low')
        return self.decode(output,first,last)

    def preview(self,pid,rate,indexes):
        p=self.edit.get_project(pid)
        result=[]
        for i in range(0,len(indexes),6):
            frames=self.call('preview_frames',projectId=pid,expectedRevision=p.revision,
                             times=[seconds(rate,n) for n in indexes[i:i+6]],width=320)['frames']
            self.assertTrue(all(not f['empty'] for f in frames),frames)
            result.extend(offset(f['path']) for f in frames)
        return result

    def test_one_frame_path_extreme_review_preview_and_export(self):
        indexes=list(range(799,807))
        wanted=[None,0,0,0,60,0,0,None]
        for rate in (25,50):
            pid=f'motion-{rate}'
            p=self.project(pid,rate)
            snapshot=p.to_dict()
            plan=self.call('review_title_path_samples',projectId=pid,expectedRevision=p.revision,
                clipId='title',holdStart=when(rate,800),holdEnd=when(rate,806))
            extreme=next(s for s in plan['samples'] if 'maximumAuthoredX' in s['reasons'])
            self.assertEqual(extreme['frameIndex'],803)
            self.assertAlmostEqual(extreme['authoredAnchorX'],220,places=2)
            result=self.call(plan['previewCall']['tool'],**plan['previewCall']['arguments'])
            self.assertEqual(result['revision'],p.revision)
            self.assertTrue(all(not f['empty'] for f in result['frames']))
            with self.subTest(rate=rate,route='review'):
                self.assert_offsets([offset(f['path']) for f in result['frames']],
                                    [wanted[s['frameIndex']-799] for s in plan['samples']])
            with self.subTest(rate=rate,route='MCP'):
                self.assert_offsets(self.preview(pid,rate,indexes),wanted)
            with self.subTest(rate=rate,route='full export'):
                self.assert_offsets(self.export(pid,799,806),wanted)
            ranged=self.root/f'{pid}-range.mp4'
            self.edit_project(pid,'export.video',outPath=str(ranged),quality='low',
                range={'start':seconds(rate,799),'end':seconds(rate,807)})
            with self.subTest(rate=rate,route='late range'):
                self.assert_offsets(self.decode(ranged,0,7),wanted)
            preview=self.root/f'{pid}-playback.mp4'
            self.renderer.render_preview_window(p,str(preview),seconds(rate,799),seconds(rate,8))
            with self.subTest(rate=rate,route='late playback window'):
                self.assert_offsets(self.decode(preview,0,7),wanted)
            self.assertEqual(self.edit.get_project(pid).to_dict(),snapshot)

    def test_zero_boundary_fractional_rates_and_actual_range(self):
        # A zero-start event must not be moved to a negative timestamp. The
        # one-frame extremum also needs to survive ordinary and NTSC clocks.
        wanted=[0,0,0,60,0,0,None]
        for rate in (R.of(24),R.of(24000,1001),R.of(30000,1001),R.of(60),R.of(90),R.of(999,10)):
            pid=f'early-{rate.num}-{rate.den}'
            p=self.project(pid,rate,start=0,end=6,base_end=8)
            with self.subTest(rate=str(rate),route='preview'):
                self.assert_offsets(self.preview(pid,rate,list(range(7))),wanted)
            with self.subTest(rate=str(rate),route='full export'):
                self.assert_offsets(self.export(pid,0,6),wanted)
            ranged=self.root/f'{pid}-range.mp4'
            self.edit_project(pid,'export.video',outPath=str(ranged),quality='low',
                range={'start':seconds(rate,2),'end':seconds(rate,7)})
            with self.subTest(rate=str(rate),route='range export'):
                self.assert_offsets(self.decode(ranged,0,4),wanted[2:7])
            self.assertEqual(self.edit.get_project(pid).to_dict(),p.to_dict())

    def test_motion_rim_start_end_and_old_preview_cache(self):
        for rate in (25,50):
            pid=f'rim-{rate}'
            p=self.project(pid,rate,start=803,end=806,animated=False)
            indexes=(802,803,804,805,806)
            wanted=[None,0,0,0,None]
            # Previous main could store a blank PNG at this exact title entry.
            # Keep that cache generation present; the new epoch must not reuse it.
            at=seconds(rate,803)
            old_identity=preview_identity(p,52,self.renderer.effects)
            captions=[s.to_dict().get('captions',[]) for s in p.sequences]
            key=hashlib.sha256(json.dumps(['agent-frame-v1',old_identity,captions,at,320,180],
                                          sort_keys=True).encode()).hexdigest()
            old_source=self.root/f'{pid}-old.png';shutil.copyfile(self.black,old_source)
            old=self.api.preview_cache.publish('frame_'+key+'.png',old_source)
            self.assertTrue(Path(old).is_file())
            with self.subTest(rate=rate,route='MCP'):
                self.assert_offsets(self.preview(pid,rate,list(indexes)),wanted)
            with self.subTest(rate=rate,route='export'):
                self.assert_offsets(self.export(pid,802,806),wanted)
            self.assertTrue(Path(old).is_file())
            server=ThreadingHTTPServer(('127.0.0.1',0),build_handler(self.api))
            thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
            try:
                actual=[]
                for n in indexes:
                    url=f'http://127.0.0.1:{server.server_port}/api/v1/projects/{pid}/preview-frame?t={seconds(rate,n)}&size=320x180'
                    with urlopen(url,timeout=45) as response:
                        self.assertEqual(response.status,200)
                        actual.append(offset(response.read()))
                with self.subTest(rate=rate,route='HTTP'):
                    self.assert_offsets(actual,wanted)
            finally:
                server.shutdown();server.server_close();thread.join()

if __name__=='__main__':
    unittest.main()
