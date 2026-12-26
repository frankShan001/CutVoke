"""Actual MCP inspection and dense export honor the fixed video audio camera.

Uses existing bundled sound-effect files; no generated speech or music.
"""
import base64
import copy
import io
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import wave

from PIL import Image
from cutvoke.domain.model import AssetReference, Clip, Project, Track
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.mcp_server import MCPServer
from cutvoke.rendering.render import RenderService


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'FFmpeg required')
class TestMulticamAudioScope(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp=tempfile.TemporaryDirectory();cls.root=Path(cls.tmp.name)
        cls.assets=Path(__file__).resolve().parents[2]/'src/cutvoke/assets/audio'
        for angle,color,asset in [('A',(220,30,30),'low_rumble.wav'),('B',(20,220,30),'whoosh.wav')]:
            still=cls.root/(angle+'.png');Image.new('RGB',(160,90),color).save(still)
            subprocess.run(['ffmpeg','-v','error','-y','-loop','1','-framerate','30','-i',str(still),
                '-i',str(cls.assets/asset),'-t','0.7','-c:v','libx264','-pix_fmt','yuv420p',
                '-c:a','aac','-ar','48000','-ac','2','-shortest',str(cls.root/(angle+'.mp4'))],check=True)

    @classmethod
    def tearDownClass(cls): cls.tmp.cleanup()

    def setUp(self):
        self.service=EditService();self.server=MCPServer(self.service,media_dir=str(self.root/'mcp'))
        self.render=RenderService(gpu_effects=False);self.server.render.gpu_acceleration=False
        p=self.service.create_project('program',width=160,height=90)
        p.sequence.tracks=[Track(angle,'video',[Clip(angle.lower(),AssetReference(angle,str(self.root/(angle+'.mp4'))),R.of(0),R.of(7,10),R.of(0))]) for angle in ('A','B')]
        p.sequence.tracks.append(Track('C','audio',[Clip('c',AssetReference('external',str(self.assets/'click.wav')),R.of(3,10),R.of(42,100),R.of(0))]))
        p.sequence.multicam={'groupId':'test','trackIds':['A','B'],'activeTrackId':'A','audioTrackId':'A','cuts':[{'time':R.of(35,100).to_json(),'trackId':'B'}],'sync':'time'}
        self.template=p.to_dict()

    def tearDown(self): self.server.close()

    def variant(self,pid,edit=lambda seq:None):
        p=Project.from_dict(copy.deepcopy(self.template));edit(p.sequence);return self.service.import_project(p,project_id=pid)

    def inspect(self,p):
        before=copy.deepcopy(p.to_dict());wire=self.server._handle({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{
            'name':'preview_audio','arguments':{'projectId':p.project_id,'expectedRevision':p.revision,'time':.35,'radius':.35}}})['result']
        self.assertFalse(wire['isError'],wire);self.assertEqual(self.service.get_project(p.project_id).to_dict(),before)
        metadata=json.loads(wire['content'][0]['text'])
        if not metadata['hasAudio']:
            self.assertEqual(len(wire['content']),1);return None
        self.assertEqual(metadata['sampleCount'],33600)
        with wave.open(io.BytesIO(base64.b64decode(wire['content'][1]['data']))) as wav:
            return wav.readframes(wav.getnframes())

    def without_camera(self,seq,angle):
        seq.multicam=None;seq.tracks=[t for t in seq.tracks if t.id!=angle]

    def test_mcp_fixed_audio_follows_selection_not_picture_cut(self):
        actual=self.inspect(self.service.get_project('program'))
        selected=self.inspect(self.variant('selected',lambda s:self.without_camera(s,'B')))
        other=self.inspect(self.variant('other',lambda s:self.without_camera(s,'A')))
        both=self.inspect(self.variant('ordinary',lambda s:setattr(s,'multicam',None)))
        self.assertNotEqual(selected,both);self.assertNotEqual(selected,other)
        self.assertEqual(actual,selected)
        self.assertEqual(self.inspect(self.variant('picture-changed',lambda s:s.multicam.update(activeTrackId='B'))),selected)
        self.assertEqual(self.inspect(self.variant('audio-changed',lambda s:s.multicam.update(audioTrackId='B'))),other)
        def legacy(s): s.multicam.pop('audioTrackId');s.multicam['activeTrackId']='B'
        self.assertEqual(self.inspect(self.variant('legacy',legacy)),other)
        for pid,edit in [('hidden',lambda s:setattr(s.tracks[1],'visible',False)),
                       ('muted',lambda s:setattr(s.tracks[1],'muted',True)),
                       ('hidden-clip',lambda s:setattr(s.tracks[1].clips[0],'hidden',True))]:
            self.assertEqual(self.inspect(self.variant(pid,edit)),selected)
        def audio_only_group(s):
            for t in s.tracks[:2]:t.kind='audio'
        self.assertEqual(self.inspect(self.variant('audio-only-group',audio_only_group)),both)
        self.assertIsNone(self.inspect(self.variant('inactive-solo',lambda s:s.tracks[1].audio_mix.update(solo=True))))
        def bus_muted(s):
            s.tracks[1].audio_mix.update(busId='inactive');s.audio_buses=[{'id':'inactive','name':'Inactive','mix':{'muted':True}}]
        self.assertEqual(self.inspect(self.variant('bus-muted',bus_muted)),selected)

    def test_explicit_no_fixed_camera_and_selected_mute_preserve_independent_audio(self):
        def independent_only(s):
            s.multicam = None
            for t in s.tracks[:2]:
                t.muted = True
        expected = self.inspect(self.variant('independent-only', independent_only))
        self.assertIsNotNone(expected)
        def no_audio_camera(s):
            s.multicam['audioTrackId'] = None
        self.assertEqual(self.inspect(self.variant('explicit-null', no_audio_camera)), expected)
        self.assertEqual(self.inspect(self.variant('selected-muted',
            lambda s: setattr(s.tracks[0], 'muted', True))), expected)
        def bus_solo(s):
            s.tracks[1].audio_mix.update(busId='inactive')
            s.audio_buses=[{'id':'inactive','name':'Inactive','mix':{'solo':True}}]
        self.assertIsNone(self.inspect(self.variant('inactive-bus-solo', bus_solo)))

    def test_dense_export_matches_explicit_camera_mute_without_picture_change(self):
        program=Project.from_dict(copy.deepcopy(self.template))
        for t in program.sequence.tracks[:2]:
            original=t.clips[0];t.clips=[]
            for i in range(13):
                clip=copy.deepcopy(original);clip.id=t.id+str(i);clip.timeline_start=R.of(7*i,10);clip.timeline_end=R.of(7*(i+1),10);t.clips.append(clip)
        control=Project.from_dict(program.to_dict());control.sequence.tracks[1].muted=True
        def run(p,name):
            file=self.root/(name+'.mp4');before=p.to_dict()
            result=self.render.render(p,str(file),quality='low')
            self.assertEqual(result['audioStrategy'],'continuous-pcm')
            self.assertGreaterEqual(result['windowCount'],2)
            self.assertEqual(p.to_dict(),before)
            meta=json.loads(subprocess.check_output(['ffprobe','-v','error','-select_streams','v:0','-count_frames','-show_entries','stream=nb_read_frames','-of','json',str(file)]))['streams'][0]
            self.assertEqual(int(meta['nb_read_frames']),273)
            audio=subprocess.check_output(['ffmpeg','-v','error','-i',str(file),'-map','0:a:0','-ac','2','-ar','48000','-f','f32le','pipe:1'])
            video=subprocess.check_output(['ffmpeg','-v','error','-i',str(file),'-map','0:v:0','-pix_fmt','rgb24','-f','rawvideo','pipe:1'])
            return audio,video
        a=run(program,'dense');b=run(control,'dense-control');self.assertTrue(a[0]==b[0],'dense PCM includes unwanted camera audio');self.assertTrue(a[1]==b[1],'picture cut or pixels changed')


if __name__=='__main__':unittest.main()
