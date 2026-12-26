"""Actual preview windows retain multicam pictures, fixed audio and cache dependencies."""
import copy
import hashlib
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

from PIL import Image
from cutvoke.domain.model import Track, Clip, AssetReference, Project
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import HttpApi
from cutvoke.rendering.render import RenderService


def decoded(path, stream, fmt, *args):
    return subprocess.check_output(['ffmpeg','-v','error','-i',str(path),'-map',stream,*args,'-f',fmt,'pipe:1'])


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'FFmpeg required')
class MulticamPreviewWindowTests(unittest.TestCase):
    def test_actual_http_windows_match_full_context_and_effect_edits(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            assets=Path(__file__).resolve().parents[2]/'src/cutvoke/assets/audio'
            for camera,color,sfx in [('A',(220,30,30),'low_rumble.wav'),('B',(20,220,30),'whoosh.wav')]:
                still=root/(camera+'.png');Image.new('RGB',(160,90),color).save(still)
                subprocess.run(['ffmpeg','-v','error','-loop','1','-framerate','15','-i',str(still),
                    '-stream_loop','-1','-i',str(assets/sfx),'-t','5','-c:v','libx264','-pix_fmt','yuv420p',
                    '-c:a','aac','-ac','2','-ar','48000',str(root/(camera+'.mp4'))],check=True)
            overlay=root/'overlay.png';im=Image.new('RGBA',(160,90),(0,0,0,0));im.paste((20,50,220,255),(0,0,20,20));im.save(overlay)
            service=EditService()
            p=service.create_project('window',width=160,height=90,fps=R.of(15))
            p.sequence.tracks=[Track(t,'video',[Clip(t.lower(),AssetReference(t,str(root/(t+'.mp4'))),R.of(0),R.of(5),R.of(0))]) for t in ('A','B')]
            p.sequence.tracks.extend([Track('overlay','video',[Clip('overlay-clip',AssetReference('overlay',str(overlay)),R.of(0),R.of(5),R.of(0))]),
                Track('C','audio',[Clip('c',AssetReference('C',str(assets/'click.wav')),R.of(3,10),R.of(42,100),R.of(0))])])
            p.sequence.multicam={'groupId':'g','trackIds':['A','B'],'activeTrackId':'A','audioTrackId':'B',
                                 'cuts':[{'time':R.of(1).to_json(),'trackId':'B'}],'sync':'time'}
            renderer=RenderService(gpu_effects=False)
            api=HttpApi(service,renderer,media_dir=str(root/'cache'))
            path='/api/v1/projects/window/preview-window'
            def get(index):
                status,res=api.handle('GET',path,{'index':index});self.assertEqual(status,200,res);return res
            def compare(project,index,name):
                response=get(index);actual=response['__video_path__'];reference=root/(name+'.mp4')
                renderer.render_preview_window(project,str(reference),index*2,2)
                self.assertEqual(decoded(actual,'0:v:0','rawvideo','-pix_fmt','rgb24'),
                                 decoded(reference,'0:v:0','rawvideo','-pix_fmt','rgb24'))
                self.assertEqual(decoded(actual,'0:a:0','f32le','-ac','2','-ar','48000'),
                                 decoded(reference,'0:a:0','f32le','-ac','2','-ar','48000'))
                self.assertEqual(get(index)['__video_etag__'],response['__video_etag__'])
                return response

            def prepared(project):
                status, job = api.handle('POST', f'/api/v1/projects/{project.project_id}/preview-jobs',
                                         {'revision': project.revision, 'editorTitles': True})
                self.assertEqual(status, 202, job)
                job_id = job['jobId']
                for _ in range(240):
                    status, job = api.handle('GET', f'/api/v1/preview-jobs/{job_id}', {})
                    self.assertEqual(status, 200, job)
                    if job['state'] == 'completed':
                        break
                    self.assertNotIn(job['state'], ('failed', 'cancelled'), job)
                    time.sleep(.5)
                else:
                    self.fail(f'Preview preparation did not finish: {job}')
                self.assertEqual(job['completedWindows'], 3)
                status, media = api.handle('GET', f'/api/v1/preview-jobs/{job_id}/media', {})
                self.assertEqual(status, 200, media)
                return media

            try:
                before=copy.deepcopy(p.to_dict())
                compare(p,0,'first');second=compare(p,1,'second')
                self.assertEqual(service.get_project('window').to_dict(),before)
                # Prepared playback must retain the same picture cuts and
                # selected sound as an independent explicit-mute control.
                control = Project.from_dict(copy.deepcopy(before))
                control.sequence.tracks[0].muted = True
                control = service.import_project(control, project_id='control')
                actual = prepared(p)
                reference = prepared(control)
                actual_rgb = decoded(actual['__video_path__'], '0:v:0', 'rawvideo', '-pix_fmt', 'rgb24')
                expected_rgb = decoded(reference['__video_path__'], '0:v:0', 'rawvideo', '-pix_fmt', 'rgb24')
                self.assertEqual(hashlib.sha256(actual_rgb).digest(), hashlib.sha256(expected_rgb).digest())
                self.assertEqual(len(actual_rgb), 75 * 160 * 90 * 3)
                for frame, channel in ((7, 0), (37, 1), (67, 1)):
                    center = frame * 160 * 90 * 3 + (45 * 160 + 80) * 3
                    self.assertGreater(actual_rgb[center + channel], 180)
                self.assertEqual(hashlib.sha256(decoded(actual['__video_path__'], '0:a:0', 'f32le', '-ac', '2', '-ar', '48000')).digest(),
                                 hashlib.sha256(decoded(reference['__video_path__'], '0:a:0', 'f32le', '-ac', '2', '-ar', '48000')).digest())
                self.assertEqual(prepared(p)['__video_etag__'], actual['__video_etag__'])
                self.assertEqual(service.get_project('window').to_dict(), before)
                status,res=api.handle('POST','/api/v1/projects/window/commands',{'type':'effect.add','payload':{
                    'clipId':'b','effectId':'cutvoke.fx.grayscale'},'expectedRevision':p.revision,'commandId':'gray'})
                self.assertEqual(status,200,res)
                changed=compare(service.get_project('window'),1,'changed')
                self.assertNotEqual(second['__video_etag__'],changed['__video_etag__'])
                self.assertNotEqual(decoded(second['__video_path__'],'0:v:0','rawvideo','-pix_fmt','rgb24'),
                                    decoded(changed['__video_path__'],'0:v:0','rawvideo','-pix_fmt','rgb24'))
            finally:api.close()


if __name__=='__main__': unittest.main()
