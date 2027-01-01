"""Subprocess-only fixture: real HTTP queue crossing a controlled source update."""
from pathlib import Path
from PIL import Image
import subprocess,sys,os,hashlib,json,uuid,time,threading,urllib.request,urllib.error
from http.server import ThreadingHTTPServer
from cutvoke.domain.model import AssetReference, Clip, Track, Project
from cutvoke.domain.rational import Rational
from cutvoke.editing.service import EditService
from cutvoke.storage.store import ProjectStore
from cutvoke.rendering.render import RenderService
from cutvoke.interfaces.httpapi import HttpApi,build_handler
root=Path(os.environ['CUTVOKE_TEST_RUNTIME_ROOT']).resolve()
trial=root/'queue-version-transition'
path=root/'src/cutvoke/rendering/render.py'
r=Rational.from_float
def decode(target,result):
    assert result['renderStrategy']=='lossless-windows' and result['windowCount']==3,result
    rgb=subprocess.check_output(['ffmpeg','-v','error','-i',str(target),'-an','-f','rawvideo','-pix_fmt','rgb24','pipe:1'])
    pcm=subprocess.check_output(['ffmpeg','-v','error','-i',str(target),'-vn','-f','s16le','-acodec','pcm_s16le','pipe:1'])
    assert len(rgb)==234*64*48*3
    return dict(reused=result['reusedWindowCount'],seams=result['videoVerification']['status'],audio=result['audioVerification']['status'],rgb=hashlib.sha256(rgb).hexdigest(),pcm=hashlib.sha256(pcm).hexdigest(),pixels=list(rgb[15*64*48*3:15*64*48*3+3]))
def start(project,block=False):
    store=ProjectStore(str(trial/'library.sqlite'))
    if not store.exists(project.project_id):store.save(project)
    service=EditService(store)
    renderer=RenderService(gpu_effects=False);renderer.gpu_acceleration=False
    api=HttpApi(service,renderer,media_dir=str(trial/'media'))
    entered=threading.Event();release=threading.Event()
    def factory():
        entered.set()
        if block and not release.wait(30):raise RuntimeError('test barrier')
        return renderer
    q=service._get_export_queue(render_factory=factory)
    server=ThreadingHTTPServer(('127.0.0.1',0),build_handler(api))
    thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    def request(route, data=None):
        req=urllib.request.Request(f'http://127.0.0.1:{server.server_port}/api/v1/'+route)
        if data is not None:
            req.data=json.dumps(data).encode();req.add_header('Content-Type','application/json')
        try:
            with urllib.request.urlopen(req,timeout=30) as resp:return resp.status,json.load(resp)
        except urllib.error.HTTPError as resp:return resp.code,json.load(resp)
    def enqueue(target):
        status,response=request(f'projects/{project.project_id}/commands',{'type':'export.enqueue','expectedRevision':project.revision,'commandId':uuid.uuid4().hex,'actor':{'kind':'human','id':'runtime-transition-test'},'payload':{'outPath':str(target),'quality':'low'}})
        assert status==200 and response.get('changedEntities'),(status,response)
        return response['changedEntities'][0]['jobId']
    def wait(jobid,target):
        for _ in range(700):
            job=q.get(jobid)
            if job['status'] in ('succeeded','failed','cancelled'):
                assert job['status']=='succeeded',job
                return decode(target,job['result'])
            time.sleep(.1)
        raise RuntimeError('job timeout')
    def close():
        release.set()
        server.shutdown();server.server_close();thread.join();api.close();store.close()
    return request,enqueue,wait,entered,release,close
if len(sys.argv)>1:
    project=Project.from_dict(json.loads((trial/'project.json').read_text()))
    cold=trial/'cold';cold.mkdir()
    request,enqueue,wait,entered,release,close=start(project)
    try:
        warm=trial/'fresh-warm.mp4'; fresh=cold/'fresh-cold.mp4'
        repeat=trial/'fresh-repeat.mp4'
        res=[wait(enqueue(warm),warm),wait(enqueue(fresh),fresh),wait(enqueue(repeat),repeat)]
        print(json.dumps(res))
    finally:close()
    sys.exit(0)
trial.mkdir(exist_ok=False)
im=trial/'source.png';Image.new('RGB',(64,48),'red').save(im)
aud=trial/'tone.wav';subprocess.run(['ffmpeg','-v','error','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=19.5','-y',str(aud)],check=True)
project=EditService().create_project('runtime-version-transition',width=64,height=48)
project.sequence.fps=Rational.of(12)
project.sequence.tracks=[Track('v','video',[Clip(str(n),AssetReference('image',str(im)),r(n*.75),r((n+1)*.75),r(0)) for n in range(26)]),Track('a','audio',[Clip('tone',AssetReference('audio',str(aud)),r(0),r(19.5),r(0))])]
(trial/'project.json').write_text(json.dumps(project.to_dict()))
before=path.read_bytes()
old_marker=b'\n        filter_args, filter_script_path = _filter_graph_arguments(self.ffmpeg, graph, caption_cwd)\n'
test_change=b'''\n        # Simulated new implementation: visible green marker on interior frames only.
        if lossless and output_duration is not None and output_duration > 2:
            graph += f";{out_label}drawbox=x=0:y=0:w=8:h=8:color=green:t=fill:enable='between(t,1,1.5)'[runtimewitness]"
            out_label = "[runtimewitness]"
'''
# Git on Windows may check out Python sources with CRLF.
if b"\r\n" in before:
    old_marker=old_marker.replace(b"\n",b"\r\n")
    test_change=test_change.replace(b"\n",b"\r\n")
assert before.count(old_marker)==1
request,enqueue,wait,entered,release,close=start(project,True)
try:
    try:
        target=trial/'old-loaded.mp4'
        jobid=enqueue(target)
        assert entered.wait(10)
        # Actual queued HTTP job now admitted and held before RenderService.render.
        path.write_bytes(before.replace(old_marker,test_change+old_marker))
        status,res=request('runtime');assert status==200 and res['restartRequired']
        release.set()
        stale=wait(jobid,target)
    finally:close()
    child=subprocess.run([sys.executable,__file__,'fresh'],env=dict(os.environ,PYTHONDONTWRITEBYTECODE='1'),capture_output=True,text=True,timeout=150)
    if child.returncode:raise RuntimeError(child.stderr)
    warm,cold,repeat=json.loads(child.stdout)
    result=dict(oldLoaded=stale,freshWarm=warm,freshCold=cold,freshRepeat=repeat)
    (trial/'result.json').write_text(json.dumps(result,indent=2))
    print(json.dumps(result,indent=2))
    assert stale['reused']==0 and cold['reused']==0
    assert stale['pcm']==warm['pcm']==cold['pcm']==repeat['pcm']
    assert repeat['reused']==3 and repeat['rgb']==warm['rgb']
    assert warm['reused']==0 and warm['rgb']==cold['rgb']!=stale['rgb']
finally:
    path.write_bytes(before)
