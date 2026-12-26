
from contextlib import contextmanager
from fractions import Fraction
from pathlib import Path
import hashlib
import io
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
from cutvoke.rendering.render import RenderService
from cutvoke.storage.store import ProjectStore

W,H=96,64
RED=(255,0,0)
GREEN=(0,255,0)

def read_png(path_or_bytes):
    if isinstance(path_or_bytes,bytes): path_or_bytes=io.BytesIO(path_or_bytes)
    with Image.open(path_or_bytes) as image: return np.asarray(image.convert("RGB")).copy()
def decode(path):
    raw=subprocess.check_output(["ffmpeg","-v","error","-i",str(path),"-an","-pix_fmt","rgb24","-f","rawvideo","-threads","1","pipe:1"],timeout=30)
    return np.frombuffer(raw,np.uint8).reshape(-1,H,W,3)
class Capture(RenderService):
    def __init__(self,path):
        super().__init__(gpu_effects=False); self.gpu_acceleration=False; self.path=path
    def _run_ffmpeg(self,seq,graph,input_paths,out_path,quality,cancel_event,has_audio=False,**kwargs):
        assert not has_audio and not kwargs.get("lossless",False)
        super()._run_ffmpeg(seq,graph,input_paths,str(self.path),quality,cancel_event,has_audio,**dict(kwargs,lossless=True,progress_callback=None))
        return super()._run_ffmpeg(seq,graph,input_paths,out_path,quality,cancel_event,has_audio,**kwargs)
def rat(x): return R.of(x.numerator,x.denominator)

@contextmanager
def case(fps,start,count,tail,*,videos=False,retime=False,mixed=False):
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp); store=ProjectStore(str(root/"projects.sqlite")); edit=EditService(store)
        renderer=Capture(root/"raw.mkv"); rate=fps.to_fraction(); step=1/rate
        red=root/"red.png"; green=root/"green.png"
        Image.new("RGB",(W,H),RED).save(red); Image.new("RGB",(W,H),GREEN).save(green)
        if videos:
            for image, color, name, src_rate in [(red,"red","red.mp4",rate if not mixed else Fraction(12)),(green,"lime","green.mp4",rate)]:
                path=root/name
                subprocess.run(["ffmpeg","-v","error","-y","-f","lavfi","-i",f"color={color}:s={W}x{H}:r={src_rate}:d=2","-c:v","libx264","-pix_fmt","yuv420p","-threads","1",str(path)],check=True)
                if color=="red": red=path
                else: green=path
        p=edit.create_project("paused-cut",width=W,height=H,fps=fps)
        a=Clip("A",AssetReference("red",str(red)),rat(start*step),rat((start+count)*step),R.of(0),speed=R.of(2) if retime else R.of(1))
        b=Clip("B",AssetReference("green",str(green)),rat((start+count)*step),rat((start+count+tail)*step),R.of(0))
        p.sequence.tracks=[Track("v","video",[a,b])]
        store.save(p);p=edit.get_project(p.project_id)
        api=HttpApi(edit,renderer,media_dir=str(root/"media"))
        try:yield root,edit,renderer,p,api
        finally:api.close(); edit.close();store.close()

@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class PausedCutTests(unittest.TestCase):
    def test_exact_hard_cut_preview_ordinary(self):
        # All clips authored on the sequence lattice. A one-frame original at
        # non-zero start, a one-frame incoming, and ordinary longer clip.
        for fps,start,count,tail in [(R.of(30000,1001),2,20,2),(R.of(30000,1001),2,1,2),(R.of(10),2,3,1),(R.of(24),0,3,2)]:
            rate=fps.to_fraction(); end=start+count
            with case(fps,start,count,tail) as (root,edit,renderer,p,api):
                before=p.to_dict()
                output=root/"full.mp4"; renderer.render(p,str(output),quality="low")
                lossless=decode(root/"raw.mkv"); full=decode(output)
                self.assertEqual(len(full),start+count+tail)
                self.assertEqual(len(lossless),len(full))
                print("FULL",str(rate),start,count,tail,hashlib.sha256(output.read_bytes()).hexdigest(),hashlib.sha256(lossless.tobytes()).hexdigest(),flush=True)
                for k in sorted(set([start,max(start,end-2),end-1,end,min(end+1,end+tail-1)])):
                    expected=np.empty((H,W,3),np.uint8);expected[:]=RED if k<end else GREEN
                    with self.subTest(rate=rate,start=start,count=count,tail=tail,frame=k,route="full"):
                        np.testing.assert_array_equal(lossless[k],expected)
                    with self.subTest(rate=rate,start=start,count=count,tail=tail,frame=k,route="direct"):
                        path=root/f"{k}.png"; renderer.extract_frame(p,float(k/rate),str(path),size=(W,H))
                        np.testing.assert_array_equal(read_png(path),expected)
                    with self.subTest(rate=rate,start=start,count=count,tail=tail,frame=k,route="HTTP"):
                        status,body=api.handle("POST",f"/api/v1/projects/{p.project_id}/interactive-frame",{"t":float(k/rate),"maximum":640,"bakedTitles":True,"expectedRevision":p.revision,"expectedSequenceId":p.sequence.id})
                        self.assertEqual(status,200,body)
                        np.testing.assert_array_equal(read_png(body["__png__"]),expected)
                self.assertEqual(edit.get_project(p.project_id).to_dict(),before)
    def test_video_rate_and_speed_controls(self):
        for videos,retime,mixed in [(True,False,False),(True,True,False),(True,False,True)]:
            fps=R.of(30000,1001);rate=fps.to_fraction(); start=2;count=20;tail=2
            with case(fps,start,count,tail,videos=videos,retime=retime,mixed=mixed) as (root,edit,renderer,p,api):
                output=root/"full.mp4"; renderer.render(p,str(output),quality="low")
                lossless=decode(root/"raw.mkv");full=decode(output)
                print("CONTROL",videos,retime,mixed,hashlib.sha256(output.read_bytes()).hexdigest(),hashlib.sha256(lossless.tobytes()).hexdigest(),flush=True)
                self.assertEqual(len(full),24)
                for i in (2,20,21,22,23):
                    path=root/f"v{i}.png"; renderer.extract_frame(p,float(i/rate),str(path),size=(W,H))
                    pixels=read_png(path)
                    print("VIDEOFRAME",videos,retime,mixed,i,hashlib.sha256(pixels.tobytes()).hexdigest(),pixels.mean(axis=(0,1)).round(2).tolist(),flush=True)
                    expected=RED if i<22 else GREEN
                    with self.subTest(retime=retime,mixed=mixed,frame=i,route="direct"):
                        self.assertLessEqual(float(np.abs(pixels.astype(int)-expected).max()), 5)
                    with self.subTest(retime=retime,mixed=mixed,frame=i,route="HTTP"):
                        status,body=api.handle("POST",f"/api/v1/projects/{p.project_id}/interactive-frame",{"t":float(i/rate),"maximum":640,"bakedTitles":True,"expectedRevision":p.revision,"expectedSequenceId":p.sequence.id})
                        self.assertEqual(status,200,body)
                        np.testing.assert_array_equal(read_png(body["__png__"]),pixels)
if __name__=="__main__":unittest.main(verbosity=2)
