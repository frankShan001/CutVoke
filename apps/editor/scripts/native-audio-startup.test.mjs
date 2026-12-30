import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };
const flush = async () => { for(let i=0;i<20;i++) await Promise.resolve(); };
function bindPlayerSeek(context) {
  // Extracted Player callbacks do not execute Player's imports. Run the same
  // setter helper with QA off, rather than replacing a native seek in the test.
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/lib/previewSeekEvidence.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, window: {} });
  context.seekPreviewVideo = exports.seekPreviewVideo;
  context.previewLoadSeekSite = exports.previewLoadSeekSite;
  context.loopRef ??= { current: { enabled: false } };
  context.nativeBoundedClockTime ??= () => null;
  context.matchesBoundedDecoder ??= () => false;
  context.qaSeekReads = 0;
  context.readSeekEvidence = () => { context.qaSeekReads++; return {}; };
  return context;
}
function bindPlayerAudioClockReset(context, file, enabled = false) {
  context.pendingNativeEnd ??= { current: null };
  context.recoverNativeEnd ??= { current: () => {} };
  context.ownsNativePreparedHandoff ??= () => false;
  let reset;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'resetAudioClock')
      reset = node.initializer.arguments[0].getText(file);
    ts.forEachChild(node, visit);
  };
  visit(file); assert.ok(reset, 'missing real Player reset callback');
  const compilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS };
  const evidence = {}, events = [];
  const window = { __cutvokeAudioClockResetEvidence: enabled, dispatchEvent: event => events.push(event) };
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/lib/previewStopEvidence.ts', import.meta.url), 'utf8'),
    { compilerOptions }).outputText, { exports: evidence, window, CustomEvent });
  runInNewContext(ts.transpileModule(`exports.reset = ${reset}`, { compilerOptions }).outputText,
    { ...context, exports: evidence, recordAudioClockReset: evidence.recordAudioClockReset });
  context.resetAudioClock = evidence.reset;
  return events;
}
function harness(diagnostics = false) {
  const timers = new Map(); let timer=0;
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/lib/nativeAudioStartup.ts', import.meta.url),'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, AbortController, setTimeout: f => { timers.set(++timer,f); return timer; }, clearTimeout: id => timers.delete(id) });
  let commits=0, failures=0, current=true;
  const resume=deferred();
  const context={ state:'suspended', resume:()=>resume.promise };
  const plays=[deferred(),deferred()];
  const elements=plays.map(play => Object.assign(new EventTarget(), { paused:true, muted:false, currentTime:3, seeking:false,
    pause(){this.paused=true;}, play(){return play.promise.then(()=>{this.paused=false;});} }));
  const voices=elements.map(element=>({element,time:3}));
  const start=new exports.NativeAudioStartup(diagnostics);
  const request={key:'a',voices,context,current:()=>current,commit:()=>{commits++;return true;},failed:()=>failures++};
  return {start,request,context,resume,plays,elements,timers,commit:()=>commits,failures:()=>failures,setCurrent:v=>current=v,
    unlock:async()=>{context.state='running';resume.resolve();await flush();}};
}
test('suspended context and delayed play keep transport uncommitted and all voices muted',async()=>{
  const h=harness();h.start.start(h.request);await flush();assert.equal(h.commit(),0);
  await h.unlock();h.plays[0].resolve();await flush();h.elements[0].currentTime=3.3;
  assert.equal(h.commit(),0);assert.ok(h.elements.every(e=>e.muted));
  h.plays[1].resolve();await flush();assert.equal(h.commit(),1);
  assert.ok(h.elements.every(e=>!e.muted && e.currentTime===3));assert.equal(h.timers.size,0);
});
test('partial success then rejection rolls every voice back and latches failure',async()=>{
  const h=harness();h.start.start(h.request);await h.unlock();h.plays[0].resolve();await flush();h.plays[1].reject();await flush();
  assert.equal(h.commit(),0);assert.equal(h.failures(),1);assert.ok(h.elements.every(e=>e.paused&&e.muted));
  assert.equal(h.start.start(h.request),'failed');assert.equal(h.timers.size,0);
});
test('pause or scope change before late play resolution never commits or leaves stale voice running',async()=>{
  for(const cancel of [false,true]){
    const h=harness();h.start.start(h.request);await h.unlock();h.setCurrent(false);if(cancel)h.start.cancel();
    h.plays.forEach(p=>p.resolve());await flush();assert.equal(h.commit(),0);assert.equal(h.failures(),0);assert.ok(h.elements.every(e=>e.paused&&e.muted));
  }
});
test('a stale resolution cannot pause voices now owned by a new generation',async()=>{
  const h=harness();h.start.start(h.request);await h.unlock();h.start.cancel();
  const old=h.plays.slice();const newer=[deferred(),deferred()];
  h.elements.forEach((e,i)=>e.play=()=>newer[i].promise.then(()=>{e.paused=false;}));
  h.start.start({...h.request,key:'b'});await flush();newer.forEach(p=>p.resolve());await flush();assert.equal(h.commit(),1);
  old.forEach(p=>p.resolve());await flush();assert.equal(h.commit(),1);assert.ok(h.elements.every(e=>!e.paused));
});
test('seek completion is a barrier before playback and after asynchronous preparation',async()=>{
  const h=harness();h.elements.forEach(e=>e.seeking=true);h.start.start(h.request);await h.unlock();
  h.plays.forEach(p=>p.resolve());await flush();assert.equal(h.commit(),0);
  h.elements.forEach(e=>e.dispatchEvent(new Event('seeked')));await flush();assert.equal(h.commit(),0);
  h.elements.forEach(e=>{e.seeking=false;e.dispatchEvent(new Event('seeked'));});await flush();assert.equal(h.commit(),1);
});
test('resume rejection and non-running context fail closed without transport',async()=>{
  for(const rejection of [true,false]){const h=harness();h.start.start(h.request);if(rejection)h.resume.reject();else h.resume.resolve();await flush();assert.equal(h.commit(),0);assert.equal(h.failures(),1);assert.ok(h.elements.every(e=>e.paused&&e.muted));}
});
test('bounded startup timeout rolls back and late completion cannot revive it',async()=>{
  const h=harness();h.start.start(h.request);await h.unlock();[...h.timers.values()][0]();await flush();
  h.plays.forEach(p=>p.resolve());await flush();assert.equal(h.commit(),0);assert.equal(h.failures(),1);assert.ok(h.elements.every(e=>e.paused&&e.muted));
});
test('cancelled seek listeners cannot commit when old seeked arrives',async()=>{
  const h=harness();h.elements.forEach(e=>e.seeking=true);h.start.start(h.request);await h.unlock();h.start.cancel();
  h.elements.forEach(e=>e.dispatchEvent(new Event('seeked')));await flush();assert.equal(h.commit(),0);assert.equal(h.failures(),0);assert.equal(h.timers.size,0);
});
test('a voice advancing too far during another seek fails closed rather than skipping the start',async()=>{
  const h=harness();h.start.start(h.request);await h.unlock();h.elements.forEach(e=>e.seeking=true);h.plays.forEach(p=>p.resolve());await flush();
  h.elements[0].seeking=false;h.elements[0].dispatchEvent(new Event('seeked'));h.elements[0].currentTime=3.2;
  h.elements[1].seeking=false;h.elements[1].dispatchEvent(new Event('seeked'));await flush();
  assert.equal(h.commit(),0);assert.equal(h.failures(),1);assert.ok(h.elements.every(e=>e.paused&&e.muted));
});
function delayedWarmResume(h, repeated = false) {
  const calls = [0, 0], stalled = deferred();
  h.elements.forEach((element, i) => {
    element.play = async () => {
      const n = ++calls[i];
      assert.equal(element.muted, true, 'never audible during preparation');
      element.paused = false;
      if (n === 2 && i === 1) {
        await stalled.promise;
        h.elements[0].currentTime = 3.075;
        element.currentTime = 3.072;
      }
      if (n === 3 && repeated) element.currentTime = 3.08;
    };
  });
  return { calls, stalled };
}

test('one late warm play promise retries from the same muted boundary and commits once', async () => {
  const h = harness(true), { calls, stalled } = delayedWarmResume(h);
  h.start.start(h.request); await h.unlock();
  assert.deepEqual(calls, [2, 2]); assert.equal(h.commit(), 0);
  stalled.resolve(); await flush();
  assert.deepEqual(calls, [3, 3]);
  assert.equal(h.commit(), 1); assert.equal(h.failures(), 0);
  assert.ok(h.elements.every(e => !e.paused && !e.muted && e.currentTime === 3));
  assert.equal(h.timers.size, 0);
  assert.ok(h.start.diagnostics().events.some(e => e.reason === 'resume-drift-retry'));
});

test('persistent warm resume drift fails closed after one muted retry', async () => {
  const h = harness(true), { calls, stalled } = delayedWarmResume(h, true);
  h.start.start(h.request); await h.unlock();
  stalled.resolve(); await flush();
  assert.deepEqual(calls, [3, 3]);
  assert.equal(h.commit(), 0); assert.equal(h.failures(), 1);
  assert.ok(h.elements.every(e => e.paused && e.muted));
  assert.equal(h.start.start(h.request), 'failed');
  assert.equal(h.timers.size, 0);
});

test('cancellation during the muted retry cannot reveal audio or commit', async () => {
  const h = harness(), { calls, stalled } = delayedWarmResume(h);
  const pause = h.elements[0].pause.bind(h.elements[0]);
  h.elements[0].pause = () => {
    pause();
    if (calls[0] === 2) h.elements[0].seeking = true;
  };
  h.start.start(h.request); await h.unlock();
  stalled.resolve(); await flush();
  assert.deepEqual(calls, [2, 2]); assert.equal(h.start.pending(h.elements[0]), true);
  h.start.cancel(); h.elements[0].seeking = false;
  h.elements[0].dispatchEvent(new Event('seeked')); await flush();
  assert.equal(h.commit(), 0); assert.equal(h.failures(), 0);
  assert.ok(h.elements.every(e => e.paused && e.muted));
  assert.equal(h.timers.size, 0);
});

test('context interruption after startup rolls the mix back without a second commit',async()=>{
  const h=harness();h.start.start(h.request);await h.unlock();h.plays.forEach(p=>p.resolve());await flush();assert.equal(h.commit(),1);
  h.context.state='suspended';assert.equal(h.start.start(h.request),'failed');assert.equal(h.commit(),1);assert.equal(h.failures(),1);assert.ok(h.elements.every(e=>e.paused&&e.muted));
});
test('commit refusal leaves no audible native voice',async()=>{
  const h=harness();h.request.commit=()=>false;h.start.start(h.request);await h.unlock();h.plays.forEach(p=>p.resolve());await flush();
  assert.equal(h.failures(),1);assert.ok(h.elements.every(e=>e.paused&&e.muted));
});

function updateHarness(imageMode = false) {
  const host = harness(), source = readFileSync(new URL('../src/components/InteractiveAudio.tsx',import.meta.url),'utf8');
  const file=ts.createSourceFile('InteractiveAudio.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  let update,generation,multicamEligible;
  const visit=node=>{if(ts.isVariableDeclaration(node)&&node.name.getText(file)==='update')update=node.initializer.getText(file);
    if(ts.isFunctionDeclaration(node)&&node.name?.text==='multicamAudioEligible')multicamEligible=node.getText(file);
    if(ts.isFunctionDeclaration(node)&&node.name?.text==='nativeAudioGeneration')generation=node.getText(file).replace('export ','');ts.forEachChild(node,visit);};visit(file);
  const stats={pause:0,play:0,reset:0,commit:0,seek:0,gains:[]};let active=false;
  const clip={id:'a',assetRef:{sourcePath:'a.wav'},timelineStart:0,timelineEnd:6,sourceStart:0,speed:1,volume:1};
  const element=Object.assign(new EventTarget(),{paused:true,muted:false,readyState:4,duration:6,seeking:false,
    pause(){stats.pause++;this.paused=true;},play(){stats.play++;this.paused=false;return Promise.resolve();}});
  let cursor=3;Object.defineProperty(element,'currentTime',{get:()=>cursor,set:v=>{cursor=v;stats.seek++;}});
  const voice={element,prepared:false,ready:true,hasAudio:true,signature:JSON.stringify(['p',clip.assetRef,[],undefined,undefined,null,null]),
    controller:new AbortController(),gain:{disconnect:()=>{},gain:{setValueAtTime:v=>stats.gains.push(v)}}};
  const voices=new Map([['a',voice]]);
  const latest={current:{project:{projectId:'p',revision:1,sequence:{id:'s',tracks:[{id:'t',kind:'audio',clips:[clip]}]}},scope:'p',seek:0,time:3,playing:true,scrubbing:false,transportMode:imageMode?'image':'video',
    onReady:()=>{}, playbackClock:(initialize,reset)=>{if(reset){stats.reset++;active=false;}if(initialize){stats.commit++;active=true;}return imageMode?null:{time:3,playing:active};}}};
  const live={exports:{},positionGeneration:{current:null},latest,voices:{current:voices},startup:{current:host.start},context:{current:{state:'running',currentTime:10,resume:()=>Promise.resolve()}},
    playbackEndSecs:tracks=>Math.max(...tracks.flatMap(t=>t.clips.map(c=>c.timelineEnd))),meter:{current:null},disposed:false,frame:0,requestAnimationFrame:()=>1,AUDIO_FX:new Set(['audio-effect']),rationalToSecs:v=>v||0,sourceTime:(_clip,time)=>time};
  runInNewContext(ts.transpileModule(`${multicamEligible || ""}\n${generation}\nconst update=${update}; exports.update=update; exports.generation=nativeAudioGeneration`,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText,live);
  let positionSource;
  const findPosition=node=>{if(ts.isCallExpression(node)&&node.expression.getText(file)==='latest.current.onPositionSource'&&ts.isArrowFunction(node.arguments[0]))positionSource=node.arguments[0].getText(file);ts.forEachChild(node,findPosition);};findPosition(file);
  live.nativeAudioPosition=()=>element.currentTime;
  runInNewContext(ts.transpileModule(`exports.position=${positionSource}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,live);
  return {position:live.exports.position,update:live.exports.update,generation:live.exports.generation,stats,latest,element,clip};
}
test('real InteractiveAudio update preserves playback across live gain drag and unrelated revisions',async()=>{
  const h=updateHarness();h.update();await flush();assert.equal(h.stats.commit,1);const before={...h.stats};
  for(const volume of [.8,.5,.2]){
    h.latest.current.project=structuredClone(h.latest.current.project);h.latest.current.project.revision++;
    h.latest.current.project.sequence.tracks[0].clips[0].volume=volume;h.update();await flush();
  }
  for(const key of ['pause','play','reset','commit','seek'])assert.equal(h.stats[key],before[key],key);
  assert.deepEqual(h.stats.gains.slice(-3),[.8,.5,.2]);assert.equal(h.element.paused,false);
});
test('semantic audio generation ignores visual edits but invalidates source mapping, mute and mix changes',()=>{
  const h=updateHarness(),original=h.latest.current.project,base=h.generation(original);
  for(const mutate of [p=>p.revision++,p=>p.sequence.tracks[0].clips[0].volume=.3,p=>p.sequence.tracks[0].clips[0].fadeIn=.2,
    p=>p.sequence.tracks[0].clips[0].effects=[{effectId:'visual',enabled:true}]]){const p=structuredClone(original);mutate(p);assert.equal(h.generation(p),base);}
  for(const mutate of [p=>p.sequence.tracks[0].muted=true,p=>p.sequence.tracks[0].clips[0].sourceStart=1,
    p=>p.sequence.tracks[0].clips[0].speed=2,p=>p.sequence.tracks[0].clips[0].assetRef.sourcePath='b.wav',p=>p.sequence.masterAudio={volume:2}]){
    const p=structuredClone(original);mutate(p);assert.notEqual(h.generation(p),base);
  }
});
test('effective multicam audio membership fences startup but picture-only cuts do not',()=>{
  const h=updateHarness(), p=structuredClone(h.latest.current.project);
  const original=p.sequence.tracks[0];
  p.sequence.tracks=[{...original,id:'A',kind:'video'},{...original,id:'B',kind:'video'},
    {...original,id:'C',kind:'audio'},{...original,id:'D',kind:'video'}];
  p.sequence.multicam={trackIds:['A','B'],activeTrackId:'A',audioTrackId:'A',cuts:[]};
  const a=h.generation(p);
  p.sequence.multicam.activeTrackId='B';
  p.sequence.multicam.cuts=[{time:2,trackId:'B'}];
  assert.equal(h.generation(p),a,'picture-only edits keep fixed A');
  p.sequence.multicam.audioTrackId='B'; const b=h.generation(p);assert.notEqual(b,a);
  delete p.sequence.multicam.audioTrackId;assert.equal(h.generation(p),b,'legacy fallback uses active B');
  p.sequence.multicam.activeTrackId='A';assert.equal(h.generation(p),a);
  p.sequence.multicam.audioTrackId=null; const none=h.generation(p);assert.notEqual(none,a);assert.notEqual(none,b);
  p.sequence.multicam.trackIds=['C'];const audioOnly=h.generation(p);p.sequence.multicam.audioTrackId='C';
  assert.equal(h.generation(p),audioOnly,'audio-only group untouched');
  p.sequence.multicam=null;assert.equal(h.generation(p),audioOnly,'independent video not filtered');
});
test('image fallback with no native transport clock can still start audio',async()=>{
  const h=updateHarness(true);h.update();await flush();assert.equal(h.stats.commit,1);assert.equal(h.element.paused,false);assert.equal(h.element.muted,false);
});
test('failed startup recovers after explicit pause then replay of the same scope',async()=>{
  const h=harness();h.start.start(h.request);await h.unlock();h.plays[0].reject();await flush();assert.equal(h.start.start(h.request),'failed');
  h.start.cancel();h.elements.forEach(e=>e.play=()=>{e.paused=false;return Promise.resolve();});
  h.start.start(h.request);await flush();assert.equal(h.commit(),1);assert.ok(h.elements.every(e=>!e.paused&&!e.muted));
});
test('real update pause and replay explicitly rearm a failed native attempt',async()=>{
  const h=updateHarness();const play=h.element.play;h.element.play=()=>Promise.reject(new Error('blocked'));
  h.update();await flush();assert.equal(h.stats.commit,0);assert.equal(h.element.paused,true);
  h.element.play=play;h.update();await flush();assert.equal(h.stats.commit,0); // Failure stays latched, no RAF retry storm.
  h.latest.current.playing=false;h.update();h.latest.current.playing=true;h.update();await flush();
  assert.equal(h.stats.commit,1);assert.equal(h.element.paused,false);assert.equal(h.element.muted,false);
});

test('real Player clock and audio update restart transport on image to video handoff without seek or pause intent',async()=>{
  const h=updateHarness(true);
  const source=readFileSync(new URL('../src/components/Player.tsx',import.meta.url),'utf8');
  const file=ts.createSourceFile('Player.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let callback;
  const visit=node=>{if(ts.isVariableDeclaration(node)&&node.name.getText(file)==='audioPlaybackClock')callback=node.initializer.arguments[0].getText(file);ts.forEachChild(node,visit);};visit(file);
  let deviceTime=10;
  const transport={current:{active:false,time:3,started:0,clock:null}};
  const globals={exports:{},mode:'image',mediaEndSecs:6,audioTransportRef:transport,playheadRef:{current:3},
    auditionBoundary:{current:()=>null},nativeAudioRef:{current:true},playingRef:{current:true},scrubbingRef:{current:false},
    nativeAudioPositionRef: { current: null }, nativeAudioClockRef:{current:()=>deviceTime},performance:{now:()=>deviceTime*1000}};
  globals.ownsImageClock=()=>false;
  bindPlayerAudioClockReset(globals, file);
  runInNewContext(ts.transpileModule(`exports.clock=${callback}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,globals);
  h.latest.current.playbackClock=globals.exports.clock;
  h.update();await flush();assert.equal(transport.current.active,false);assert.equal(h.element.paused,false);
  // Same project, same source, same seekVersion, and playing remains true.
  globals.mode='video';h.latest.current.transportMode='video';h.update();await flush();
  assert.equal(transport.current.active,true);assert.equal(h.element.paused,false);assert.equal(h.element.muted,false);
  deviceTime+=.1;assert.ok(Math.abs(globals.exports.clock().time-3.1)<.00001);
  assert.equal(globals.exports.clock().playing,true);
  const plays=h.stats.play;h.update();await flush();assert.equal(h.stats.play,plays); // No rearm every frame.
});

test('native cursor boundary uses the fastest unmuted voice with source speed and prepared mapping',()=>{
  const source=readFileSync(new URL('../src/components/InteractiveAudio.tsx',import.meta.url),'utf8');
  const file=ts.createSourceFile('InteractiveAudio.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let fn;
  const visit=node=>{if(ts.isFunctionDeclaration(node)&&node.name?.text==='nativeAudioPosition')fn=node.getText(file).replace('export ','');ts.forEachChild(node,visit);};visit(file);
  const exports={};runInNewContext(ts.transpileModule(`${fn}; exports.position=nativeAudioPosition`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,{exports,rationalToSecs:v=>v||0});
  const project={sequence:{tracks:[{clips:[{id:'a',sourceStart:10,timelineStart:3,speed:2},{id:'b',timelineStart:3,speed:1}]}]}};
  const voices=new Map([['a',{ready:true,prepared:false,element:{currentTime:11.2,readyState:4,paused:false,muted:false}}],
    ['b',{ready:true,prepared:true,element:{currentTime:.55,readyState:4,paused:false,muted:false}}]]);
  assert.ok(Math.abs(exports.position(project,voices)-3.6)<.00001);
  for (const patch of [{seeking:true}, {muted:true}]) {
    Object.assign(voices.get('a').element, patch); assert.equal(exports.position(project,voices),3.55);
    Object.assign(voices.get('a').element, {seeking:false,muted:false});
  }
  voices.get('a').gain={gain:{value:0}};assert.equal(exports.position(project,voices),3.55);
  voices.get('a').gain.gain.value=1;voices.get('a').disposed=true;assert.equal(exports.position(project,voices),3.55);
  voices.get('a').element.muted=true;assert.equal(exports.position(project,voices),3.55);
  voices.get('b').element.paused=true;assert.equal(exports.position(project,voices),null);
});
test('real Player deadline stops at the native cursor even when graph transport is behind, without a RAF',()=>{
  const source=readFileSync(new URL('../src/components/Player.tsx',import.meta.url),'utf8');
  const file=ts.createSourceFile('Player.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let callback;
  const visit=node=>{if(ts.isVariableDeclaration(node)&&node.name.getText(file)==='audioPlaybackClock')callback=node.initializer.arguments[0].getText(file);ts.forEachChild(node,visit);};visit(file);
  for(const mode of ['video','image']) {
    let cursor=null;const seen=[];
    const clock=()=>10.47,transport={active:true,time:3,started:10,clock};
    const globals={exports:{},mode,mediaEndSecs:6,audioTransportRef:{current:transport},playheadRef:{current:3},
      auditionBoundary:{current:time=>{seen.push(time);return time>=3.5?3.5:null;}},nativeAudioRef:{current:true},playingRef:{current:true},scrubbingRef:{current:false},
      nativeAudioPositionRef:{current:()=>cursor},nativeAudioClockRef:{current:clock},performance:{now:()=>10470}};
    globals.ownsImageClock=()=>false;
    bindPlayerAudioClockReset(globals, file);
    runInNewContext(ts.transpileModule(`exports.clock=${callback}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,globals);
    if(mode==='video')assert.ok(Math.abs(globals.exports.clock(false).time-3.47)<.00001);
    else assert.equal(globals.exports.clock(false),null);
    cursor=3.599546;const stopped=globals.exports.clock(false);
    assert.equal(stopped.time,3.5);assert.equal(stopped.playing,false);assert.ok(seen.includes(cursor));
  }
});


test('registered native position rejects a stale scope, source mapping or seek before the next audio update',async()=>{
  for(const mutate of [h=>h.latest.current.scope='other',h=>h.latest.current.seek++,h=>h.latest.current.project.sequence.tracks[0].clips[0].sourceStart=1]) {
    const h=updateHarness();assert.equal(h.position(),null);
    h.update();await flush();assert.equal(h.position(),3);
    mutate(h);assert.equal(h.position(),null); // No RAF update / replacement voice yet.
  }
});


test('last voice cleanup leaves the endpoint clock running for Player finalization',async()=>{
  const h=updateHarness(); h.update();await flush();const resets=h.stats.reset;
  h.latest.current.playbackClock=(initialize,reset)=>{if(reset)h.stats.reset++;return {time:6,playing:true};};
  h.element.removeAttribute=()=>{}; h.element.load=()=>{};
  h.update();assert.equal(h.stats.reset,resets);assert.equal(h.element.paused,true);
});
test('real play handler honors the timeline seek while decoder still reports its former end',()=>{
  const source=readFileSync(new URL('../src/components/Player.tsx',import.meta.url),'utf8');
  const file=ts.createSourceFile('Player.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let callback;
  const visit=node=>{if(ts.isVariableDeclaration(node)&&node.name.getText(file)==='togglePlay')callback=node.initializer.getText(file);ts.forEachChild(node,visit);};visit(file);
  for(const playhead of [14.8,15]){
    const actions=[];let plays=0;
    const globals={exports:{},currentId:'p',project:{},hasRenderable:true,playingRef:{current:false},audioTransportRef:{current:{}},
      nativeStartupHoldIntent:{current:null},startupHeldVideo:{current:null},ordinaryPlayIntent:{current:false},nativePreparedHandoff:{current:null},
      windowBoundsRef:{current:{source:'',start:0,end:15}},ownsNativePreparedHandoff:()=>false,
      videoRef:{current:{paused:true,currentTime:15}},mode:'video',mediaEndSecs:15,playhead,windowStart:0,
      reportedVideoTimeRef:{current:14.8},setVideoTime:()=>{},setPlaying:()=>{},requestVideoPlay:()=>plays++,dispatch:a=>actions.push(a)};
    runInNewContext(ts.transpileModule(`exports.toggle=${callback}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,bindPlayerSeek(globals));
    globals.exports.toggle();assert.equal(plays,1);
    assert.equal(globals.videoRef.current.currentTime, playhead === 15 ? 0 : 15);
    assert.equal(globals.qaSeekReads, 0);
    assert.equal(actions.some(a=>a.type==='PLAYHEAD_SET'&&a.t===0),playhead===15);
  }
});

// Execute Player's actual callback: a video timeupdate may arrive before the
// delayed native-audio RAF starts/commits the already-ready mix.
function playerTimeupdate({ native = true, active = false, playing = true } = {}) {
  const source = readFileSync(new URL('../src/components/Player.tsx', import.meta.url), 'utf8');
  const file = ts.createSourceFile('Player.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'onTimeUpdate') callback = node.initializer.arguments[0].getText(file);
    ts.forEachChild(node, visit);
  }; visit(file);
  const video = { currentTime: 3.217, paused: !playing }, actions = [], times = [];
  const context = { exports: {}, videoRef: { current: video }, scrubbingRef: { current: false },
    nativeAudioRef: { current: native }, audioTransportRef: { current: { active } }, playingRef: { current: playing },
    windowStart: 0, loopRef: { current: { enabled: false, in: null, out: null } }, mode: 'video',
    usePrepared: true, mediaEndSecs: 6, setVideoTime: t => times.push(t), playheadRef: { current: 3 },
    reportedVideoTimeRef: { current: 3 }, suppressSeek: { current: false }, dispatchRef: { current: action => actions.push(action) } };
  runInNewContext(ts.transpileModule(`exports.callback = ${callback}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, bindPlayerSeek(context));
  context.exports.callback({ currentTarget: video });
  assert.equal(context.qaSeekReads, 0);
  return { actions, times };
}
test('ready native mix owns start position before asynchronous startup commits', () => {
  const result = playerTimeupdate();
  assert.equal(result.actions.length, 0, 'preview video must not advance the selected audio start');
  assert.equal(result.times.length, 0);
});
test('video remains the fallback clock without a ready native mix', () => {
  const result = playerTimeupdate({ native: false });
  assert.equal(result.actions[0].t, 3.217);
});

test('primed voices stay paused throughout a delayed final seek, then resume together',async()=>{
  const h=harness();h.start.start(h.request);await h.unlock();
  h.plays[0].resolve();await flush();assert.equal(h.elements[0].paused,true,'early decoder must wait paused');
  h.elements.forEach(e=>e.seeking=true);
  h.plays[1].resolve();await flush();
  assert.ok(h.elements.every(e=>e.paused&&e.muted));assert.equal(h.commit(),0);
  h.elements[0].seeking=false;h.elements[0].dispatchEvent(new Event('seeked'));await flush();
  // Model 80ms of native playback advancement while the other seek is pending.
  // A paused element must not consume this part of the selected sentence.
  for(const e of h.elements)if(!e.paused)e.currentTime+=.08;
  assert.ok(h.elements.every(e=>e.currentTime===3));assert.equal(h.commit(),0);
  h.elements[1].seeking=false;h.elements[1].dispatchEvent(new Event('seeked'));await flush();
  assert.equal(h.commit(),1);assert.equal(h.failures(),0);
  assert.ok(h.elements.every(e=>!e.paused&&!e.muted&&e.currentTime===3));
});
test('cancellation during the final resume cannot revive primed voices',async()=>{
  const h=harness(), resumed=[deferred(),deferred()];
  h.elements.forEach((e,i)=>{let calls=0;e.play=()=> (++calls===1?h.plays[i].promise:resumed[i].promise).then(()=>{e.paused=false;});});
  h.start.start(h.request);await h.unlock();h.plays.forEach(p=>p.resolve());await flush();
  assert.equal(h.commit(),0);h.setCurrent(false);h.start.cancel();
  resumed.forEach(p=>p.resolve());await flush();
  assert.equal(h.commit(),0);assert.equal(h.failures(),0);assert.ok(h.elements.every(e=>e.paused&&e.muted));
});

const lastDiagnostic = h => h.start.diagnostics().events.at(-1);
test('startup diagnostics are opt-in, bounded, detached and contain only local enums/ids', async () => {
  const off = harness(); off.start.start(off.request); off.start.cancel();
  assert.equal(off.start.diagnostics().events.length, 0);
  const h = harness(true);
  h.request.key = '/private/media.mp4?secret=abc';
  for (let i = 0; i < 100; i++) { h.start.start(h.request); h.start.cancel(); }
  const snapshot = h.start.diagnostics();
  assert.equal(snapshot.events.length, 64); assert.equal(snapshot.dropped, 136);
  assert.equal(snapshot.events[0].attempt, 1); assert.equal(snapshot.events.at(-1).attempt, 100);
  assert.deepEqual(Object.keys(snapshot.events[0]), ['attempt', 'phase', 'reason']);
  assert.ok(!JSON.stringify(snapshot).includes('private'));
  snapshot.events[0].reason = 'tampered'; snapshot.events.pop();
  assert.equal(h.start.diagnostics().events.length, 64);
  assert.equal(h.start.diagnostics().events[0].reason, 'started');
});
test('diagnostics distinguish context, seek and play failures without exception text', async () => {
  const context = harness(true); context.start.start(context.request); context.resume.reject(new Error('/secret/url')); await flush();
  assert.equal(lastDiagnostic(context).reason, 'context-failed'); assert.equal(lastDiagnostic(context).phase, 'context');
  const seek = harness(true); Object.defineProperty(seek.elements[0], 'currentTime', { get: () => 3, set: () => { throw new Error('/secret/path'); } });
  seek.start.start(seek.request); await seek.unlock();
  assert.equal(lastDiagnostic(seek).reason, 'seek-failed'); assert.equal(lastDiagnostic(seek).phase, 'initial-seek');
  const play = harness(true); play.start.start(play.request); await play.unlock(); play.plays[0].reject(new Error('/secret/play')); await flush();
  assert.equal(lastDiagnostic(play).reason, 'play-failed'); assert.equal(lastDiagnostic(play).phase, 'prime-play');
  for (const h of [context, seek, play]) { assert.equal(h.failures(), 1); assert.ok(!JSON.stringify(h.start.diagnostics()).includes('secret')); }
});
test('diagnostics distinguish timeout, stale, explicit cancellation and supersession', async () => {
  const timeout = harness(true); timeout.start.start(timeout.request); [...timeout.timers.values()][0]();
  assert.equal(lastDiagnostic(timeout).reason, 'timeout'); assert.equal(timeout.failures(), 1);
  const stale = harness(true); stale.start.start(stale.request); stale.setCurrent(false); await stale.unlock();
  assert.equal(lastDiagnostic(stale).reason, 'stale'); assert.equal(stale.failures(), 0);
  for (const reason of ['cancelled', 'audition-stop', 'disabled', 'transport-stopped', 'scrubbing', 'disposed']) {
    const h = harness(true); h.start.start(h.request); h.start.cancel(reason); await h.unlock();
    assert.equal(lastDiagnostic(h).reason, reason); assert.equal(h.failures(), 0); assert.equal(h.commit(), 0);
  }
  const h = harness(true); h.start.start(h.request); h.start.start({...h.request, key:'replacement'});
  assert.equal(h.start.diagnostics().events.at(-2).reason, 'superseded');
  assert.equal(lastDiagnostic(h).attempt, 2);
});
test('diagnostics distinguish commit refusal, running context interruption and success', async () => {
  for (const accepted of [true, false]) {
    const h = harness(true); h.request.commit = () => accepted;
    h.start.start(h.request); await h.unlock(); h.plays.forEach(p => p.resolve()); await flush();
    assert.equal(lastDiagnostic(h).reason, accepted ? 'committed' : 'commit-refused');
    assert.equal(lastDiagnostic(h).phase, accepted ? 'running' : 'commit');
    if (accepted) { h.context.state = 'suspended'; h.start.start(h.request); assert.equal(lastDiagnostic(h).reason, 'context-interrupted'); assert.equal(h.failures(), 1); }
    else assert.equal(h.failures(), 1);
  }
});
test('diagnostic buffer failures cannot change commit, rollback or callback counts', async () => {
  for (const fail of [false, true]) {
    const h = harness(true); Object.freeze(h.start.evidence);
    h.start.start(h.request); await h.unlock();
    if (fail) h.plays[0].reject(); else h.plays.forEach(p => p.resolve());
    await flush(); assert.equal(h.commit(), fail ? 0 : 1); assert.equal(h.failures(), fail ? 1 : 0);
    h.start.cancel(); assert.ok(h.elements.every(e => e.paused && e.muted));
  }
});
test('diagnostics classify final seek and resume drift separately', async () => {
  const seek = harness(true); seek.start.start(seek.request); await seek.unlock();
  seek.elements.forEach(e => e.seeking = true); seek.plays.forEach(p => p.resolve()); await flush();
  seek.elements[0].seeking = false; seek.elements[0].dispatchEvent(new Event('seeked')); seek.elements[0].currentTime = 3.2;
  seek.elements[1].seeking = false; seek.elements[1].dispatchEvent(new Event('seeked')); await flush();
  assert.equal(lastDiagnostic(seek).reason, 'seek-drift'); assert.equal(lastDiagnostic(seek).phase, 'final-seek');
  const resume = harness(true);
  resume.elements.forEach(e => { let calls = 0; e.play = async () => { e.paused = false; if (++calls >= 2) e.currentTime += .1; }; });
  resume.start.start(resume.request); await resume.unlock(); await flush();
  assert.equal(lastDiagnostic(resume).reason, 'resume-drift'); assert.equal(lastDiagnostic(resume).phase, 'resume-play');
  for (const h of [seek, resume]) { assert.equal(h.failures(), 1); assert.equal(h.commit(), 0); }
});
test('keyboard evidence snapshot and logging failures do not escape the listener', () => {
  const source = readFileSync(new URL('../e2e/transcript-flow.spec.ts', import.meta.url), 'utf8');
  const file = ts.createSourceFile('transcript-flow.spec.ts', source, ts.ScriptTarget.Latest, true);
  let snapshot, emit;
  const visit = node => {
    if (ts.isBinaryExpression(node) && node.left.getText(file) === '(window as any).__keyboardEvidence') snapshot = node.right.getText(file);
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'emitEvidence') emit = node.initializer.getText(file);
    ts.forEachChild(node, visit);
  };
  visit(file); assert.ok(snapshot && emit);
  for (const getter of [false, true]) {
    const window = {}, samples = [{time: 1.2, playing: true}];
    if (getter) Object.defineProperty(window, '__cutvokeNativeStartupEvidence', {get: () => {throw Error('private');}});
    else window.__cutvokeNativeStartupEvidence = () => {throw Error('private');};
    const exports = {};
    runInNewContext(ts.transpileModule(`window.__keyboardEvidence = ${snapshot}; exports.emit = ${emit}`, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText,
      {window, samples, dropped: 3, exports, console: {debug: () => {throw Error('logger');}}});
    assert.equal(window.__keyboardEvidence().samples, samples); assert.equal(window.__keyboardEvidence().dropped, 3);
    assert.equal(window.__keyboardEvidence().startup, undefined);
    assert.doesNotThrow(() => exports.emit());
  }
});

function playerVideoLoaded({ seeking = true, active = true, playing = true, scrubbing = false, paused = true,
  windowStart = 0, requested = 1.2422675736961448, decode = 1.1842176870748298 } = {}) {
  const source = readFileSync(new URL('../src/components/Player.tsx', import.meta.url), 'utf8');
  const file = ts.createSourceFile('Player.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'onVideoLoaded')
      callback = node.initializer.arguments[0].getText(file);
    ts.forEachChild(node, visit);
  }; visit(file);
  let cursor = requested;
  const writes = [], modes = [], times = [], frames = [], plays = [];
  const video = {
    duration: 2, seeking, paused, readyState: seeking ? 1 : 4,
    get currentTime() { return cursor; },
    set currentTime(t) { writes.push(t); cursor = t; },
  };
  const context = bindPlayerSeek({
    exports: {}, videoRef: { current: video }, audioTransportRef: { current: { active } },
    playingRef: { current: playing }, scrubbingRef: { current: scrubbing },
    decodePlayheadRef: { current: windowStart + decode },
    reportedVideoTimeRef: { current: windowStart + requested },
    windowStart, windowEnd: windowStart + 2, mediaEndSecs: windowStart + 3,
    setMode: m => modes.push(m), setVideoTime: t => times.push(t), ownsNativePreparedHandoff: () => false,
    confirmFrame: v => frames.push(v), requestVideoPlay: v => plays.push(v),
  });
  runInNewContext(ts.transpileModule(`exports.loaded = ${callback}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  return { video, writes, modes, times, frames, plays, loop: context.loopRef, reported: context.reportedVideoTimeRef,
    load: (type, currentTarget = video) => context.exports.loaded({ type, currentTarget }) };
}

test('queued seeked cannot rewind a newer in-flight seek during native audio playback', () => {
  // First pair observed in native Intel CI; second models a newer explicit
  // target already submitted to the decoder before the old notification.
  for (const [requested, decode] of [[1.2422675736961448, 1.1842176870748298], [.1, 1.2]]) {
    const h = playerVideoLoaded({ requested, decode, paused: false });
    h.load('seeked');
    assert.equal(h.video.currentTime, requested);
    assert.equal(h.reported.current, requested);
    assert.deepEqual([h.writes, h.times, h.modes, h.frames, h.plays], [[], [], [], [], []]);
  }
});

test('metadata/data, settled seeks, and non-audio-owned editing still use Player load behavior', () => {
  for (const type of ['loadedmetadata', 'loadeddata']) {
    const h = playerVideoLoaded({ windowStart: 2, requested: 0, decode: .5 });
    h.load(type);
    assert.deepEqual(h.writes, [.5]);
    assert.deepEqual(h.times, [2.5]);
    assert.equal(h.plays.length, 1);
  }
  for (const options of [{ active: false }, { playing: false }, { scrubbing: true }]) {
    const h = playerVideoLoaded({ ...options, requested: 1.25, decode: 1 });
    h.load('seeked');
    assert.deepEqual(h.writes, [1]);
    assert.deepEqual(h.times, [1]);
    assert.deepEqual(h.modes, ['video']);
  }
  const h = playerVideoLoaded({ seeking: false, requested: 1.25, decode: 1.25 });
  h.load('seeked', { ...h.video }); // obsolete pool node
  assert.deepEqual(h.modes, []);
  h.load('seeked');
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.times, [1.25]);
  assert.equal(h.frames.length, 1);
  assert.equal(h.plays.length, 1);
});

test('queued native-owned seeked cannot replay a composed decoder at its actual end', () => {
  for (const ended of [true, false]) {
    const h = playerVideoLoaded({ requested: 2, decode: 2, paused: true, seeking: false });
    h.video.ended = ended;
    h.load('seeked');
    assert.deepEqual([h.writes, h.times, h.modes, h.frames, h.plays], [[], [], [], [], []]);
  }
  const loop = playerVideoLoaded({ requested: 2, decode: 2, paused: true, seeking: false });
  loop.video.ended = true;
  loop.loop.current = { enabled: true, in: 0, out: 2 };
  loop.load('seeked');
  assert.equal(loop.plays.length, 1, 'valid loop retains its original resume path');
});

function playerAudioPublication(evidence = false) {
  const player = readFileSync(new URL('../src/components/Player.tsx', import.meta.url), 'utf8');
  const store = readFileSync(new URL('../src/store/editor.tsx', import.meta.url), 'utf8');
  const types = { compilerOptions: { target: ts.ScriptTarget.ES2022 } };
  const callbacks = {};
  const playerFile = ts.createSourceFile('Player.tsx', player, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visitPlayer = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(playerFile) === 'isSupersededAudioPublication')
      callbacks.guard = node.initializer.arguments[0].getText(playerFile);
    if (ts.isCallExpression(node) && ['useEffect', 'useLayoutEffect'].includes(node.expression.getText(playerFile))) {
      const body = node.arguments[0]?.getText(playerFile);
      if (body?.includes('Math.abs(playhead - reportedVideoTimeRef.current)')) callbacks.layout = body;
      if (body?.includes('const externalSeek = ')) callbacks.external = body;
      if (body?.includes('let frame = 0, lastPublished = -Infinity')) callbacks.startTick = body;
    }
    ts.forEachChild(node, visitPlayer);
  }; visitPlayer(playerFile);
  const storeFile = ts.createSourceFile('editor.tsx', store, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let reducer;
  const visitStore = node => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'reducer') reducer = node.getText(storeFile);
    ts.forEachChild(node, visitStore);
  }; visitStore(storeFile);

  // Keep React commits and media/RAF timing at the host boundary. The
  // reducer, RAF producer, both effects and video setter helper are real.
  const writes = [], frames = [], pending = [], plays = [];
  let cursor = 1.161066, sample = { time: 0, playing: true };
  const video = { dataset: { previewSource: 'raw' }, currentSrc: 'cached-raw', paused: false,
    seeking: true, readyState: 4, get currentTime() { return cursor; }, set currentTime(t) { writes.push(t); cursor = t; } };
  const clock = () => 0;
  const context = bindPlayerSeek({
    exports: {}, state: { playhead: 0, playheadSeekVersion: 19, scrubbing: false },
    playhead: 0, decodePlayhead: 0, mode: 'video', mediaEndSecs: 3, playing: true,
    playheadRef: { current: 0 }, nativeAudioRef: { current: true },
    nativeAudioReady: true, playingRef: { current: true }, scrubbingRef: { current: false },
    videoRef: { current: video }, windowBoundsRef: { current: { source: 'raw', start: 0, end: 2 } },
    windowStart: 0, windowEnd: 2, suppressSeek: { current: false }, usePrepared: false, ownsNativePreparedHandoff: () => false, preparedSeekResetEpoch:{current:null},
    audioTransportRef: { current: { active: true, time: 0, clock, epoch: {} } }, nativeAudioClockRef: { current: clock },
    playheadSeekVersionRef: { current: 19 }, lastAudioPublication: { current: null }, publicationScope: { current: {} }, reportedVideoTimeRef: { current: 0 },
    audioPlaybackClock: () => sample, requestAnimationFrame: fn => frames.push(fn), cancelAnimationFrame: () => {},
    setVideoTime: () => {}, requestVideoPlay: v => plays.push(v), loopRef: { current: { enabled: false } },
    dispatchRef: { current: action => pending.push(action) },
  });
  const resetEvents = bindPlayerAudioClockReset(context, playerFile, evidence);
  runInNewContext(ts.transpileModule(`${reducer}
    ${callbacks.guard ? `const isSupersededAudioPublication = ${callbacks.guard};` : ''}
    exports.reduce = reducer;
    exports.layout = ${callbacks.layout};
    exports.external = ${callbacks.external};
    exports.startTick = ${callbacks.startTick};`, types).outputText, context);
  const { reduce, layout, external, startTick } = context.exports;
  startTick();
  return { context, video, writes, plays, layout, external, resetEvents, tick(time, now, playing = true) {
    sample = { time, playing }; frames.shift()(now);
  }, commit() {
    for (const action of pending.splice(0)) context.state = reduce(context.state, action);
    context.playhead = context.decodePlayhead = context.state.playhead;
    context.playheadSeekVersionRef.current = context.state.playheadSeekVersion;
    context.playheadRef.current = context.playhead;
  }, setCursor(t) { cursor = t; video.seeking = false; }, action: context.dispatchRef.current };
}
const staleAudioTime = .4411791383219956, nextAudioTime = .928798185941043;

// A bounded decoder event can be delivered between the native tick and React's
// newer render. Replay the observed 3.029 -> 3.290s discrepancy using Player's
// real tick, reducer, metadata/ref callbacks, and reconciliation effects.
function boundedNativeReportRace(delivery, change = () => {}, beforeCommit = false) {
  const h = playerAudioPublication(true), c = h.context;
  const player = readFileSync(new URL('../src/components/Player.tsx', import.meta.url), 'utf8');
  const file = ts.createSourceFile('Player.tsx', player, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const body = {};
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ['onVideoLoaded','bindPreviewVideo','nativeBoundedClockTime','matchesBoundedDecoder','audioPlaybackClock'].includes(node.name.getText(file))) {
      body[node.name.getText(file)] = node.initializer.arguments[0].getText(file);
    }
    ts.forEachChild(node,visit);
  };
  visit(file); assert.ok(body.onVideoLoaded && body.bindPreviewVideo);
  const source = '/api/v1/projects/p/preview-window?index=1', media = 'blob:bounded-1', identity = 'p:stable';
  const old = 3.0290249433106577, newer = 3.2902494331065757;
  Object.assign(c, { currentId:'p', videoUrl:source, mediaUrl:media, previewIdentity:identity,
    windowStart:2, windowEnd:4, mediaEndSecs:5, ordinaryPlayIntent:{current:false},
    decodePlayheadRef:{current:old}, document:{baseURI:'http://127.0.0.1/'}, URL,
    usePrepared:false, setMode:()=>{}, bindVideo:video=>{c.videoRef.current=video;}, confirmFrame:()=>{},recordPreviewPhase:()=>{} });
  c.windowBoundsRef.current={source,start:2,end:4};
  c.publicationScope.current={projectId:'p',source,mediaUrl:media,start:2,end:4,
    mode:'video',playing:true,scrubbing:false,previewIdentity:identity,seekVersion:19};
  let deviceTime=10, nativeTime=3;
  const deviceClock=()=>deviceTime;
  c.audioTransportRef.current={...c.audioTransportRef.current,time:3,started:10,clock:deviceClock};
  c.nativeAudioClockRef.current=deviceClock;
  c.nativeAudioPositionRef={current:()=>nativeTime};
  c.auditionBoundary={current:time=>time>=3.5?3.5:null};
  c.ownsImageClock=()=>false;
  Object.assign(h.video,{duration:2,ended:false,currentSrc:media,paused:false,readyState:4});
  h.video.dataset={previewSource:source,previewIdentity:identity};
  h.setCursor(old-2);h.tick(old,100);h.commit();c.decodePlayheadRef.current=c.decodePlayhead;
  h.setCursor(newer-2);h.tick(newer,600);
  assert.equal(c.reportedVideoTimeRef.current,newer,'audio tick advances before React commits');
  assert.equal(c.decodePlayheadRef.current,old,'the delayed decode render is still old');
  assert.equal(c.state.playhead,old);
  h.setCursor(1.393737);h.writes.length=0;
  runInNewContext(ts.transpileModule(`
    ${body.nativeBoundedClockTime ? `globalThis.nativeBoundedClockTime = ${body.nativeBoundedClockTime};` : ''}
    ${body.matchesBoundedDecoder ? `globalThis.matchesBoundedDecoder = ${body.matchesBoundedDecoder};` : ''}
    exports.loaded = ${body.onVideoLoaded};
    exports.bind = ${body.bindPreviewVideo};
    exports.clock = ${body.audioPlaybackClock};`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,c);
  change(h,c);
  const authority=c.nativeBoundedClockTime();
  const proof=c.matchesBoundedDecoder(h.video)?authority:null;
  if(delivery==='pool-bind'){
    const pool=readFileSync(new URL('../src/components/PreviewVideoPool.tsx',import.meta.url),'utf8');
    const poolFile=ts.createSourceFile('PreviewVideoPool.tsx',pool,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
    const effects=[];
    const collect=node=>{
      if(ts.isCallExpression(node)&&node.expression.getText(poolFile)==='useLayoutEffect'){
        const body=node.arguments[0].getText(poolFile);
        if(body.includes('setEntries(previous')||body.includes('bindVideo(current)')) effects.push(body);
      }
      ts.forEachChild(node,collect);
    };collect(poolFile);assert.equal(effects.length,2);
    let pendingEntries;
    const entries=[{source,src:media,bytes:100}];
    const host={source,src:c.publicationScope.current.mediaUrl,bytes:100,entries,
      nodes:{current:new Map([[source,h.video]])},refs:{current:new Map()},
      setEntries:fn=>{pendingEntries=fn(entries);},bindVideo:c.exports.bind};
    runInNewContext(ts.transpileModule(`(${effects[0]})();(${effects[1]})();`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,host);
    assert.equal(pendingEntries[0].src,host.src);
    assert.equal(h.video.currentSrc,media,'pool bind occurred before new entry committed');
  }else if(delivery==='bind')c.exports.bind(h.video);
  else c.exports.loaded({type:'loadeddata',currentTarget:h.video});
  if(beforeCommit){h.layout();h.external();}
  h.commit();c.decodePlayheadRef.current=c.decodePlayhead;h.layout();h.external();
  return {h,c,old,newer,proof,authority, clock:(device,media)=>{deviceTime=device;nativeTime=media;return c.exports.clock(false);}};
}

for(const delivery of ['loadeddata','bind']) test(`stale bounded decoder ${delivery} cannot retire a newer native audition clock`, () => {
  const {h,c,newer}=boundedNativeReportRace(delivery);
  assert.equal(c.audioTransportRef.current.active,true,'committed native audio must remain active through visual reconciliation');
  assert.equal(c.reportedVideoTimeRef.current,newer,'decoder event cannot overwrite the newer audio report');
  assert.deepEqual(h.resetEvents,[]);
  assert.ok(h.writes.every(t=>t>=newer-2-.00001),'never seek back to stale decode playhead');
});

test('a same-generation bounded media replacement retains native publication before delayed commit', () => {
  const {h,c,newer,proof}=boundedNativeReportRace('bind',(h,c)=>{
    // A fetch can replace the bounded blob, without a new project, seek, or
    // native clock. The old decoder publication still owns the shown cursor.
    const media='blob:bounded-new';
    c.publicationScope.current={...c.publicationScope.current,mediaUrl:media};
    h.video.currentSrc=media;
  },true);
  assert.equal(proof,newer);
  assert.equal(c.audioTransportRef.current.active,true);
  assert.equal(c.reportedVideoTimeRef.current,newer);
  assert.deepEqual(h.resetEvents,[]);
  assert.ok(h.writes.every(t=>t>=newer-2-.00001));
});

test('pooled bounded src replacement cannot rewind native report before DOM commit',()=>{
  const {h,c,newer}=boundedNativeReportRace('pool-bind',(_h,c)=>{
    c.publicationScope.current={...c.publicationScope.current,mediaUrl:'blob:replacement'};
  },true);
  assert.equal(c.reportedVideoTimeRef.current,newer);
  assert.equal(c.audioTransportRef.current.active,true);
  assert.deepEqual(h.resetEvents,[]);
  assert.deepEqual(h.writes,[],'old decoder must not be seeked for new blob');
});
test('stale loadeddata on previous bounded blob cannot overwrite native report',()=>{
  const {h,c,newer}=boundedNativeReportRace('loadeddata',(_h,c)=>{
    c.publicationScope.current={...c.publicationScope.current,mediaUrl:'blob:replacement'};
  },true);
  assert.equal(c.reportedVideoTimeRef.current,newer);
  assert.equal(c.audioTransportRef.current.active,true);
  assert.deepEqual(h.resetEvents,[]);
  assert.deepEqual(h.writes,[]);
});
test('older commit from prior bounded decoder publication must not reset same native generation',()=>{
  const {h,c}=boundedNativeReportRace('bind',(h,c)=>{
    c.publicationScope.current={...c.publicationScope.current,mediaUrl:'blob:replacement'};
    h.video.currentSrc='blob:replacement';
    h.setCursor(1.45);h.tick(3.45,700);
  },true);
  assert.equal(c.audioTransportRef.current.active,true);
  assert.deepEqual(h.resetEvents,[]);
});

test('native publication continues while old bounded blob is pending replacement, with no obsolete decoder seek',()=>{
  const {h,c}=boundedNativeReportRace('pool-bind',(h,c)=>{
    c.publicationScope.current={...c.publicationScope.current,mediaUrl:'blob:replacement'};
    h.setCursor(.1);h.tick(3.45,700);
  },true);
  assert.equal(c.audioTransportRef.current.active,true);
  assert.equal(c.reportedVideoTimeRef.current,3.45);
  assert.deepEqual(h.resetEvents,[]);
  assert.deepEqual(h.writes,[]);
});
test('uncached next bounded window keeps native publication through empty src and new decoder',()=>{
  let pending, prior, pendingProof, pendingMatches;
  const {h,c}=boundedNativeReportRace('bind',(h,c)=>{
    // A native tick crosses the 2s window boundary. Committing that report
    // requests B, but usePreviewSegments has no blob yet. PreviewVideoPool
    // binds null for the empty src. The native clock continues independently.
    c.mediaEndSecs=7;
    c.auditionBoundary.current=time=>time>=6?6:null;
    h.tick(4.01,700);h.commit();c.decodePlayheadRef.current=c.decodePlayhead;
    prior=c.lastAudioPublication.current;
    const source='/api/v1/projects/p/preview-window?index=2',media='blob:bounded-2';
    c.windowStart=4;c.windowEnd=6;
    c.windowBoundsRef.current={source,start:4,end:6};
    c.publicationScope.current={...c.publicationScope.current,source,mediaUrl:'',start:4,end:6};
    c.exports.bind(null);assert.equal(c.videoRef.current,null);
    h.tick(4.3,800);h.tick(4.6,900);
    pending=c.lastAudioPublication.current;
    pendingProof=c.nativeBoundedClockTime();
    pendingMatches=c.matchesBoundedDecoder(null);
    assert.equal(c.reportedVideoTimeRef.current,4.6);
    // B's decoder is a genuinely different pool node. The older committed
    // render still points to the boundary when its bind callback arrives.
    c.publicationScope.current={...c.publicationScope.current,mediaUrl:media};
    let cursor=.01;
    h.video={...h.video,dataset:{previewSource:source,previewIdentity:'p:stable'},
      currentSrc:media,get currentTime(){return cursor;},set currentTime(t){h.writes.push(t);cursor=t;}};
  },true);
  assert.equal(c.audioTransportRef.current.active,true,'empty-src handoff must not retire current graph clock');
  assert.equal(c.reportedVideoTimeRef.current,4.6);
  assert.equal(pendingProof,4.6);
  assert.equal(pendingMatches,false);
  assert.equal(pending.stamp.epoch,prior.stamp.epoch);
  assert.equal(pending.stamp.ordinal,prior.stamp.ordinal+2);
  assert.equal(pending.mediaSource,prior.mediaSource,'retain prior verified decoder while B has no node');
  assert.deepEqual(h.resetEvents,[]);
  assert.ok(h.writes.some(time=>Math.abs(time-.6)<1e-9),'new decoder aligns to current clock');
  assert.ok(h.writes.every(time=>time>=.6-1e-9),'no seek back to old boundary');
});

test('empty-src bounded handoff authority still requires verified prior native generation',()=>{
  const changes=[
    (h,c)=>{h.action({type:'PLAYHEAD_SET',t:4.25});h.commit();
      c.publicationScope.current={...c.publicationScope.current,seekVersion:c.state.playheadSeekVersion};},
    (_h,c)=>{c.publicationScope.current={...c.publicationScope.current,projectId:'different'};},
    (_h,c)=>{c.publicationScope.current={...c.publicationScope.current,previewIdentity:'different'};},
    (_h,c)=>{c.audioTransportRef.current.epoch={};},
    (_h,c)=>{c.nativeAudioClockRef.current=()=>11;},
    (_h,c)=>{c.lastAudioPublication.current={...c.lastAudioPublication.current,mediaSource:'blob:unverified'};},
  ];
  for(const change of changes){
    let authority;
    boundedNativeReportRace('bind',(h,c)=>{
      const source='/api/v1/projects/p/preview-window?index=2';
      c.publicationScope.current={...c.publicationScope.current,source,mediaUrl:'',start:4,end:6};
      c.exports.bind(null);
      change(h,c);authority=c.nativeBoundedClockTime();
      assert.equal(c.matchesBoundedDecoder(null),false);
    });
    assert.equal(authority,null);
  }
});

test('out-of-window native cursor is retained without seeking an exhausted bounded decoder',()=>{
  const {h,c,newer}=boundedNativeReportRace('bind',(_h,c)=>{
    c.windowBoundsRef.current={...c.windowBoundsRef.current,end:3.1};
  },true);
  assert.equal(c.audioTransportRef.current.active,true);
  assert.equal(c.reportedVideoTimeRef.current,newer);
  assert.deepEqual(h.writes,[]);
});

test('bounded decoder authority is not transferable to an explicit seek, clock, project, or source', () => {
  const changes = [
    (h,c)=>{h.action({type:'PLAYHEAD_SET',t:2.4});h.commit();c.decodePlayheadRef.current=2.4;
      c.publicationScope.current={...c.publicationScope.current,seekVersion:c.state.playheadSeekVersion};},
    (_h,c)=>{c.publicationScope.current={...c.publicationScope.current,projectId:'new'};},
    (h,c)=>{c.publicationScope.current={...c.publicationScope.current,previewIdentity:'new'};
      h.video.dataset.previewIdentity='new';},
    (_h,c)=>{c.audioTransportRef.current.epoch={};},
    (_h,c)=>{c.audioTransportRef.current.clock=()=>11;},
    (_h,c)=>{c.nativeAudioClockRef.current=()=>11;},
    (_h,c)=>{c.audioTransportRef.current.active=false;},
    (_h,c)=>{c.nativeAudioRef.current=false;},
    (_h,c)=>{c.playingRef.current=false;},
    (_h,c)=>{c.scrubbingRef.current=true;},
    (_h,c)=>{c.loopRef.current.enabled=true;},
    (h)=>{h.video.dataset.previewSource='wrong';},
    (h)=>{h.video.dataset.previewIdentity='wrong';},
    (h)=>{h.video.currentSrc='blob:obsolete';},
  ];
  for(const [index,change] of changes.entries()){
    const {proof,authority}=boundedNativeReportRace('loadeddata',change);
    assert.equal(proof,null);
    if(index<11)assert.equal(authority,null);
    else assert.equal(authority,3.2902494331065757);
  }
  const explicit=boundedNativeReportRace('loadeddata',(h,c)=>{
    h.action({type:'PLAYHEAD_SET',t:2.4});h.commit();c.decodePlayheadRef.current=2.4;
    c.publicationScope.current={...c.publicationScope.current,seekVersion:c.state.playheadSeekVersion};
  });
  assert.equal(explicit.c.reportedVideoTimeRef.current,2.4);
  assert.ok(explicit.h.writes.some(time=>Math.abs(time-.4)<1e-9),'explicit seek still positions decoder');
});

test('bounded reconciliation preserves actual current clock and a committed InteractiveAudio voice', async () => {
  const p=boundedNativeReportRace('loadeddata');
  const h=updateHarness();h.update();await flush();assert.equal(h.stats.commit,1);
  // At the observed falling edge, the healthy graph would have advanced to
  // 3.44 s and the native media to 3.472 s, still within the word boundary.
  h.element.currentTime=3.472;
  const before={...h.stats};
  const clock=p.clock(10.44,3.472);
  assert.equal(clock.playing,true);assert.ok(Math.abs(clock.time-3.44)<1e-9);
  h.latest.current.playbackClock=()=>p.clock(10.44,h.element.currentTime);
  h.update();await flush();
  for(const key of ['pause','play','reset','commit','seek'])assert.equal(h.stats[key],before[key],key);
  assert.equal(h.element.paused,false);
  const boundary=p.clock(10.52,3.51);
  assert.equal(boundary.playing,false);assert.equal(boundary.time,3.5);
});


for (const delayedUntilPassive of [false, true]) {
  test(`older native audio render is ignored when a newer tick arrives before ${delayedUntilPassive ? 'passive sync' : 'layout'}`, () => {
    const h = playerAudioPublication();
    h.tick(staleAudioTime, 100); h.commit();
    if (delayedUntilPassive) h.layout();
    h.tick(nextAudioTime, 600);
    if (!delayedUntilPassive) h.layout();
    h.setCursor(1.161066);
    h.external();
    assert.equal(h.context.state.playheadSeekVersion, 19);
    assert.deepEqual(h.writes, []);
    assert.equal(h.context.audioTransportRef.current.active, true);
    assert.equal(h.context.reportedVideoTimeRef.current, nextAudioTime);
  });
}

test('opt-in clock evidence identifies a reconciliation reset but not a superseded publication', () => {
  const h = playerAudioPublication(true);
  h.tick(staleAudioTime, 100); h.commit(); h.tick(nextAudioTime, 600);
  h.layout();
  assert.equal(h.context.audioTransportRef.current.active, true);
  assert.equal(h.resetEvents.length, 0);
  h.context.publicationScope.current = {};
  h.layout();
  assert.equal(h.context.audioTransportRef.current.active, false);
  assert.equal(h.resetEvents.length, 1);
  assert.equal(h.resetEvents[0].type, 'cutvoke:audio-clock-reset');
  assert.deepEqual(JSON.parse(JSON.stringify(h.resetEvents[0].detail)), {
    reason: 'playhead-layout', playhead: staleAudioTime, reportedTime: nextAudioTime, anchor: 0,
    playing: true, nativeReady: true, scrubbing: false,
  });
});

test('native publication proof is scoped to a running generation and does not absorb seek intent', () => {
  const newRace = () => {
    const h = playerAudioPublication();
    h.tick(staleAudioTime, 100); h.commit(); h.tick(nextAudioTime, 600); h.setCursor(1.161066);
    return h;
  };
  for (const invalidate of [
    h => { h.context.publicationScope.current = {}; }, // source/bounds or play/scrub render boundary
    h => { h.video.currentSrc = 'new-media-same-element'; },
    h => { h.video.dataset.previewSource = 'new-binding'; },
    h => { h.context.videoRef.current = Object.assign({}, h.video); },
    h => { h.context.audioTransportRef.current.epoch = {}; },
    h => { h.context.nativeAudioClockRef.current = () => 1; },
    h => { h.context.playingRef.current = false; },
    h => { h.context.scrubbingRef.current = true; },
  ]) {
    const h = newRace();
    invalidate(h); h.layout();
    assert.equal(h.context.audioTransportRef.current.active, false);
  }
  for (const action of [
    { type: 'PLAYHEAD_SET', t: staleAudioTime }, // explicit same-time intent must replace proof
    { type: 'PLAYHEAD_SET', t: staleAudioTime, source: 'transport' }, // another producer
  ]) {
    const h = newRace();
    h.action(action); h.commit(); h.external();
    assert.deepEqual(h.writes, [staleAudioTime]);
    assert.equal(h.context.state.audioPlayheadPublication, undefined);
    assert.equal(h.context.state.playheadSeekVersion, action.source ? 19 : 20);
  }
  const short = newRace();
  short.action({ type: 'PLAYHEAD_SET', t: .99 }); short.commit(); short.layout(); short.external();
  assert.equal(short.context.state.playheadSeekVersion, 20);
  assert.deepEqual(short.writes, []); // Preserve the existing playing threshold.
  const staleVersion = newRace();
  staleVersion.action({ type: 'PLAYHEAD_SET', t: .99 }); staleVersion.commit();
  const { stamp } = staleVersion.context.lastAudioPublication.current;
  staleVersion.action({ type: 'PLAYHEAD_SET', source: 'transport', t: nextAudioTime, audioPublication: stamp });
  staleVersion.commit();
  assert.equal(staleVersion.context.state.audioPlayheadPublication, undefined);
  assert.equal(staleVersion.context.state.playhead, nextAudioTime); // Do not redesign action ordering.
  const pending = playerAudioPublication();
  pending.context.audioTransportRef.current.active = false;
  pending.tick(staleAudioTime, 100, false); pending.commit();
  assert.equal(pending.context.state.audioPlayheadPublication, undefined);
  pending.tick(nextAudioTime, 600, false); pending.setCursor(1.161066); pending.external();
  assert.deepEqual(pending.writes, [staleAudioTime]);
});

test('loop creates a new publication epoch, and later same-epoch ordering is not numeric', () => {
  const h = playerAudioPublication();
  h.tick(nextAudioTime, 100); h.commit();
  h.context.loopRef.current = { enabled: true, in: .2, out: 1.2 };
  h.context.pendingNativeEnd.current = {};
  h.setCursor(1.3);
  h.tick(1.3, 600);
  assert.equal(h.context.pendingNativeEnd.current, null, 'loop discards the prior end observation');
  assert.deepEqual(h.writes, [.2]); // Genuine backward loop seek before its render.
  assert.notEqual(h.context.lastAudioPublication.current.stamp.epoch, h.context.state.audioPlayheadPublication.epoch);
  h.commit(); h.video.seeking = true; h.tick(.52, 950);
  h.setCursor(.52); h.layout(); h.external();
  assert.equal(h.context.audioTransportRef.current.active, true);
  assert.deepEqual(h.writes, [.2]);
});


test('normal native audio tick leaves an exhausted composed decoder alone until its window ends', () => {
  for (const ended of [true, false]) {
    const h = playerAudioPublication();
    h.video.duration = 2; h.video.ended = ended; h.video.paused = true; h.setCursor(2);
    h.tick(1.8, 100);
    assert.deepEqual(h.writes, []);
    assert.deepEqual(h.plays, []);
  }
  const loop = playerAudioPublication();
  loop.video.duration = 2; loop.video.ended = true; loop.video.paused = true; loop.setCursor(2);
  loop.context.loopRef.current = { enabled: true, in: 0, out: 2 };
  loop.tick(1.8, 100);
  assert.deepEqual(loop.writes, [1.8]);
  assert.equal(loop.plays.length, 1, 'valid loop retains its prior decoder path');
});

function nativeEndedHandoff() {
  const source = readFileSync(new URL('../src/components/Player.tsx', import.meta.url), 'utf8');
  const file = ts.createSourceFile('Player.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let ended, recover;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'onVideoEnded')
      ended = node.initializer.arguments[0].getText(file);
    if (ts.isBinaryExpression(node) && node.left.getText(file) === 'recoverNativeEnd.current' &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken) recover = node.right.getText(file);
    ts.forEachChild(node, visit);
  }; visit(file);
  assert.ok(ended && recover);
  const video = { ended: true, seeking: false, currentTime: 1.8, currentSrc: 'cached-window', dataset: { previewSource: 'window-0' } };
  const calls = [];
  const context = {
    exports: {}, videoRef: { current: video }, pendingNativeEnd: { current: null },
    recoverNativeEnd: { current: () => {} }, audioTransportRef: { current: { active: true, epoch: {} } },
    publicationScope: { current: {} }, playheadSeekVersionRef: { current: 10 },
    windowBoundsRef: { current: { source: 'window-0', start: 0, end: 2 } },
    playingRef: { current: true }, scrubbingRef: { current: false }, nativeAudioRef: { current: true },
    mode: 'video', playheadRef: { current: 1.8 }, reportedVideoTimeRef: { current: 1.8 },
    completeVideoEnd: v => calls.push(v),
  };
  runInNewContext(ts.transpileModule(`exports.ended = ${ended}; recoverNativeEnd.current = ${recover};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  bindPlayerAudioClockReset(context, file);
  return { context, video, calls, end: () => context.exports.ended({ currentTarget: video }),
    reset: reason => context.resetAudioClock(reason) };
}

test('consumed native-owned end is handed back once at actual mixer failure before a stale video clock', () => {
  const h = nativeEndedHandoff();
  h.end();
  assert.equal(h.calls.length, 0);
  assert.equal(h.context.pendingNativeEnd.current.video, h.video);
  // The existing native tick may already have restarted the old decoder.
  // Only the witnessed logical boundary owns the fallback, not that cursor.
  h.video.ended = false; h.video.currentTime = .1;
  h.reset('mixer-disabled');
  assert.equal(h.context.playheadRef.current, 2);
  assert.equal(h.context.reportedVideoTimeRef.current, 2);
  assert.deepEqual(h.calls, [h.video]);
  assert.equal(h.context.pendingNativeEnd.current, null);
  h.reset('mixer-disabled');
  assert.equal(h.calls.length, 1);
});

test('native-ended fallback refuses changed video, source, scope, seek or clock ownership', () => {
  for (const stale of [
    h => h.context.videoRef.current = { ...h.video },
    h => h.video.currentSrc = 'other-cache',
    h => h.video.dataset.previewSource = 'other-window',
    h => h.context.windowBoundsRef.current = { source: 'other-window', start: 2, end: 4 },
    h => h.context.windowBoundsRef.current.end = 1.9,
    h => h.context.publicationScope.current = {},
    h => h.context.playheadSeekVersionRef.current++,
    h => h.context.audioTransportRef.current.epoch = {},
    h => h.context.playingRef.current = false,
    h => h.context.scrubbingRef.current = true,
    h => h.context.mode = 'image',
  ]) {
    const h = nativeEndedHandoff(); h.end(); stale(h); h.reset('startup-failed');
    assert.equal(h.calls.length, 0);
    assert.equal(h.context.pendingNativeEnd.current, null);
    assert.equal(h.context.playheadRef.current, 1.8);
  }
  const h = nativeEndedHandoff(); h.end(); h.reset('playhead-layout');
  assert.equal(h.calls.length, 0);
  assert.equal(h.context.pendingNativeEnd.current, null);
  for (const changed of [{ ended: false }, { seeking: true }]) {
    const queued = nativeEndedHandoff(); Object.assign(queued.video, changed); queued.end();
    assert.equal(queued.context.pendingNativeEnd.current, null);
  }
});

test('same-generation native prepared handoff owns only ordinary current non-loop playback', () => {
  const source = readFileSync(new URL('../src/components/Player.tsx', import.meta.url), 'utf8');
  const file = ts.createSourceFile('Player.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'ownsNativePreparedHandoff')
      callback = node.initializer.arguments[0].getText(file);
    ts.forEachChild(node, visit);
  }; visit(file);
  assert.ok(callback);
  const check = change => {
    const source='/api/v1/preview-jobs/example/media', epoch={}, clock=()=>0;
    const ctx={exports:{}, nativePreparedHandoff:{current:{projectId:'p',source,clockEpoch:epoch,clock,seekVersion:7}},
      ordinaryPlayIntent:{current:true},playingRef:{current:true},scrubbingRef:{current:false},loopRef:{current:{enabled:false}},
      audioTransportRef:{current:{active:true,epoch,clock}},nativeAudioRef:{current:true},nativeAudioClockRef:{current:clock},
      playheadSeekVersionRef:{current:7},publicationScope:{current:{projectId:'p',source,mediaUrl:source,mode:'video'}}};
    change?.(ctx);
    runInNewContext(ts.transpileModule(`exports.check = ${callback}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx);
    return ctx.exports.check();
  };
  assert.equal(check(),true);
  for (const invalidate of [
    h=>{h.nativePreparedHandoff.current=null;},h=>{h.ordinaryPlayIntent.current=false;},
    h=>{h.playingRef.current=false;},h=>{h.scrubbingRef.current=true;},h=>{h.loopRef.current.enabled=true;},
    h=>{h.audioTransportRef.current.active=false;},h=>{h.nativeAudioRef.current=false;},
    h=>{h.audioTransportRef.current.epoch={};},h=>{h.audioTransportRef.current.clock=()=>0;},
    h=>{h.nativeAudioClockRef.current=()=>0;},h=>{h.playheadSeekVersionRef.current++;},
    h=>{h.publicationScope.current.projectId='other';},h=>{h.publicationScope.current.source='different';},
    h=>{h.publicationScope.current.mediaUrl='different';},h=>{h.publicationScope.current.mode='image';},
  ]) assert.equal(check(invalidate),false);
});

test('a real native prepared handoff fences stale layout/passive output but not a new seek', () => {
  const h=playerAudioPublication(true);
  h.tick(staleAudioTime,100);h.commit();h.tick(nextAudioTime,600);
  h.setCursor(1.161066);
  const c=h.context,transport=c.audioTransportRef.current,source='/api/v1/preview-jobs/example/media';
  c.publicationScope.current={projectId:'p',source,mediaUrl:source,mode:'video'};
  c.nativePreparedHandoff={current:{projectId:'p',source,clockEpoch:transport.epoch,clock:transport.clock,seekVersion:c.playheadSeekVersionRef.current}};
  c.ordinaryPlayIntent={current:true};
  const player=readFileSync(new URL('../src/components/Player.tsx',import.meta.url),'utf8');
  const file=ts.createSourceFile('Player.tsx',player,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  let callback;
  const visit=node=>{if(ts.isVariableDeclaration(node)&&node.name.getText(file)==='ownsNativePreparedHandoff')callback=node.initializer.arguments[0].getText(file);ts.forEachChild(node,visit);};visit(file);
  assert.ok(callback);
  runInNewContext(ts.transpileModule(`ownsNativePreparedHandoff=${callback}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,c);
  h.layout();h.external();
  assert.equal(c.audioTransportRef.current.active,true);
  assert.equal(c.reportedVideoTimeRef.current,nextAudioTime);
  assert.deepEqual(h.writes,[]);
  assert.deepEqual(h.resetEvents,[]);
  // A real reducer action deliberately increments the user seek version.
  h.action({type:'PLAYHEAD_SET',t:staleAudioTime});h.commit();h.layout();h.external();
  assert.equal(c.playheadSeekVersionRef.current,20);
  assert.equal(c.audioTransportRef.current.active,false);
  assert.deepEqual(h.writes,[staleAudioTime]);
  assert.equal(h.resetEvents.length,1);
});

for (const reason of ['seek', 'timeline', 'ordinary']) test(`prepared source capture validates co-committed ${reason} generation`, () => {
  const h=playerAudioPublication(true), c=h.context;
  const player=readFileSync(new URL('../src/components/Player.tsx', import.meta.url),'utf8');
  const file=ts.createSourceFile('Player.tsx',player,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  const fn=file.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='Player');
  assert.ok(fn?.body);
  const statements=fn.body.statements;
  const declare=(node,name)=>ts.isVariableStatement(node)&&node.declarationList.declarations.some(d=>d.name.getText(file)===name);
  const first=statements.findIndex(node=>declare(node,'publicationScope'));
  const end=statements.findIndex(node=>declare(node,'preparedEvidence'));
  assert.ok(first>=0&&end>first);
  const render=statements.slice(first,end).map(n=>n.getText(file)).join('\n');
  let clockBody, bindBody;
  const visit=node=>{if(ts.isVariableDeclaration(node)){
    if(node.name.getText(file)==='audioPlaybackClock')clockBody=node.initializer.arguments[0].getText(file);
    if(node.name.getText(file)==='bindPreviewVideo')bindBody=node.initializer.arguments[0].getText(file);
  }ts.forEachChild(node,visit);};visit(file);
  const oldSource='/api/v1/projects/p/preview-window?index=0', source='/api/v1/preview-jobs/example/media';
  const refs=new Map();
  let cursor=0, deviceTime=10.9;
  Object.assign(c,{currentId:'p',videoUrl:oldSource,mediaUrl:'blob:window',mode:'video',ordinaryPlayIntent:{current:true},previewIdentity:"identity-a",
    useRef(value){const index=cursor++;if(!refs.has(index))refs.set(index,{current:value});return refs.get(index);},
    useCallback:fn=>fn, auditionBoundary:{current:()=>null}, nativeAudioPositionRef:{current:null},
    performance:{now:()=>deviceTime*1000}, nativeAudioClockRef:{current:()=>deviceTime},
    bindVideo:v=>{c.videoRef.current=v;},recordPreviewPhase:()=>{},decodePlayheadRef:{current:.9}});
  c.audioTransportRef.current={active:true,clock:c.nativeAudioClockRef.current,started:10,time:0,epoch:{}};
  c.state={...c.state,currentId:'p',playhead:.9};
  c.playheadRef.current=c.playhead=c.decodePlayhead=.9;c.reportedVideoTimeRef.current=.9;
  h.video.dataset.previewSource=oldSource;h.video.currentSrc='blob:window';
  runInNewContext(ts.transpileModule(`exports.render=function(){${render}
    Object.assign(globalThis,{publicationScope,nativePreparedHandoff,ownsNativePreparedHandoff,preparedSeekResetEpoch});};
    exports.clock=${clockBody};exports.bind=${bindBody};`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,c);
  c.exports.render();cursor=0;
  const seek=1.6;
  h.action({type:'PREPARED_PREVIEW_SET',preview:{projectId:'p',url:source}});
  if(reason==='seek')h.action({type:'PLAYHEAD_SET',t:seek});
  h.commit();
  assert.equal(c.state.preparedPreview.url,source);assert.equal(c.state.playheadSeekVersion,reason==='seek'?20:19);
  if(reason==='timeline')c.previewIdentity='identity-b';
  Object.assign(c,{videoUrl:source,mediaUrl:source,usePrepared:true,windowEnd:3});
  c.windowBoundsRef.current={source,start:0,end:3};
  c.exports.render();
  // Both actions are committed before any native child RAF. The outgoing
  // decoder is still bound during render; then the new decoder reports target.
  if(reason==='ordinary'){
    assert.equal(c.ownsNativePreparedHandoff(),true);
    return;
  }
  assert.equal(c.nativePreparedHandoff.current,null,'new seek or timeline generation cannot inherit old audio ownership');
  if(reason==='timeline')return;
  h.video.dataset.previewSource=source;h.video.currentSrc=source;h.setCursor(0);
  c.decodePlayheadRef.current=seek;c.exports.bind(h.video);
  assert.equal(c.reportedVideoTimeRef.current,seek,'real bind publishes selected target before layout');
  assert.deepEqual(h.writes,[seek]);
  h.layout();h.external();
  assert.equal(c.audioTransportRef.current.active,false,'a bind at seek target must not hide the clock discontinuity');
  assert.equal(c.exports.clock(false).time,seek,'old native clock cannot overwrite new seek before child RAF');
  assert.equal(c.exports.clock(false).playing,false);
  c.audioPlaybackClock=c.exports.clock;h.tick(999,100);h.commit();
  assert.equal(c.state.playhead,seek,'transport RAF before child initialization retains selected playhead');
  assert.equal(c.state.audioPlayheadPublication,undefined);
  assert.ok(Math.abs(c.exports.clock(true).time-seek)<1e-6,'native child initializes at selected seek');
  deviceTime+=.1;
  assert.ok(Math.abs(c.exports.clock(false).time-(seek+.1))<1e-6);
});

// Run the actual React hook and its queued frame callbacks, not a copy of the
// presentation predicate. Mock only the decoder compositor and RAF scheduling.
async function handoffPresentationHarness() {
  const { default: React } = await import('react');
  const { create, act } = await import('react-test-renderer');
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const exports = {}, paints = new Map(), accepted = [];
  let id = 0, output, tree, nativeAuthority = true;
  const videoRef = { current: null };
  const opts = {
    videoRef, identity: 'project:rev1', source: 'prepared-a', active: true, playing: true,
    firstPresentationOnly: () => nativeAuthority,
    canPresent: (v, mediaTime) => !nativeAuthority ||
      (!v.seeking && Math.abs(v.currentTime - 2) < .25 &&
      (mediaTime === undefined || Math.abs(mediaTime - 2) < .25)),
    onPresented: source => accepted.push(source),
  };
  const canvas = { dataset: {}, style: {}, getContext: () => ({ drawImage() {} }) };
  const video = (source, identity = opts.identity) => ({
    dataset: { previewSource: source, previewIdentity: identity },
    currentSrc: 'file:' + source, getAttribute() { return this.currentSrc; },
    currentTime: 2, readyState: 4, paused: false, seeking: false, videoWidth: 10, videoHeight: 10,
    callbacks: new Map(), requests: 0,
    requestVideoFrameCallback(fn) { this.requests++; this.callbacks.set(++id, fn); return id; },
    cancelVideoFrameCallback(handle) { this.callbacks.delete(handle); },
  });
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/useVideoHandoff.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, require: name => { assert.equal(name, 'react'); return React; },
      requestAnimationFrame: fn => { paints.set(++id, fn); return id; }, cancelAnimationFrame: key => paints.delete(key) });
  function Harness() { output = exports.useVideoHandoff({ ...opts }); return React.createElement('canvas', { ref: output.canvasRef }); }
  await act(async () => { tree = create(React.createElement(Harness), { createNodeMock: () => canvas }); });
  return {
    accepted, video, canvas, get holding() { return output.holding; },
    bind: v => act(async () => output.bindVideo(v)),
    confirm: v => act(async () => output.confirmFrame(v)),
    emit: (v, time) => act(async () => {
      for (const [handle, fn] of [...v.callbacks]) {
        v.callbacks.delete(handle); fn(0, { mediaTime: time });
      }
    }),
    paint: () => act(async () => {
      for (const [handle, fn] of [...paints]) { paints.delete(handle); fn(); }
    }),
    opts: (changes, authority = nativeAuthority) => act(async () => {
      nativeAuthority = authority; Object.assign(opts, changes); tree.update(React.createElement(Harness));
    }),
    cleanup: () => act(async () => tree.unmount()),
  };
}

test('native prepared handoff first presentation retries until aligned, then stops duplicate frame requests', async () => {
  const h = await handoffPresentationHarness();
  try {
    const outgoing = h.video('bounded'), incoming = h.video('prepared-a');
    await h.bind(outgoing); // Previous decoder available to continuity canvas.
    await h.bind(incoming);
    assert.equal(h.holding, true);
    await h.emit(incoming, 0); // Native clock already at 2; queued time-zero frame must stay covered.
    assert.equal(h.holding, true);
    assert.deepEqual(h.accepted, []);
    assert.equal(incoming.requests, 2);
    await h.emit(incoming, 2);
    assert.equal(h.holding, false);
    assert.deepEqual(h.accepted, ['prepared-a']);
    for (let i = 0; i < 60; i++) {
      await h.confirm(incoming); await h.emit(incoming, 2);
    }
    assert.equal(incoming.requests, 2, 'steady native clock must not request another reveal');
    assert.deepEqual(h.accepted, ['prepared-a']);
  } finally { await h.cleanup(); }
});

test('native prepared first presentation is scoped to decoder, logical source, actual media and identity', async () => {
  const h = await handoffPresentationHarness();
  try {
    const a = h.video('prepared-a');
    await h.bind(a); await h.emit(a, 2);
    assert.deepEqual(h.accepted, ['prepared-a']);
    // Same element, new media bytes/source URL. Do not reuse the old acceptance.
    a.currentSrc = 'file:prepared-a-reloaded';
    await h.confirm(a); await h.emit(a, 2);
    assert.equal(h.accepted.length, 2);
    // Same element and URLs, new timeline/project identity.
    await h.opts({ identity: 'project:rev2' }); a.dataset.previewIdentity = 'project:rev2';
    await h.confirm(a); await h.emit(a, 2);
    assert.equal(h.accepted.length, 3);
    // Same element and media, new logical prepared source.
    await h.opts({ source: 'prepared-b' }); a.dataset.previewSource = 'prepared-b';
    await h.confirm(a); await h.emit(a, 2);
    assert.equal(h.accepted.length, 4);
    // Same identifiers, new decoder; its first accepted frame must still reveal.
    const b = h.video('prepared-b', 'project:rev2'); b.currentSrc = a.currentSrc;
    await h.bind(b); await h.emit(b, 2);
    assert.equal(h.accepted.length, 5);
    await h.confirm(b); await h.emit(b, 2);
    assert.equal(h.accepted.length, 5);
    // Rebinding a cached old element is a new handoff, not a global URL cache.
    await h.bind(a); await h.emit(a, 2);
    assert.equal(h.accepted.length, 6);
  } finally { await h.cleanup(); }
});

test('native prepared dedup does not suppress ordinary seek or paused end/failure confirmation', async () => {
  const h = await handoffPresentationHarness();
  try {
    const incoming = h.video('prepared-a');
    await h.bind(incoming); await h.emit(incoming, 2);
    assert.deepEqual(h.accepted, ['prepared-a']);
    await h.opts({}, false); // Explicit user seek or native authority loss.
    incoming.currentTime = 4;
    await h.confirm(incoming); await h.emit(incoming, 4);
    assert.deepEqual(h.accepted, ['prepared-a', 'prepared-a']);
    incoming.paused = true; incoming.currentTime = 5;
    await h.confirm(incoming); await h.paint(); await h.paint();
    assert.deepEqual(h.accepted, ['prepared-a', 'prepared-a', 'prepared-a']);
  } finally { await h.cleanup(); }
});

test('native prepared EOF retries first reveal only for the aligned current held decoder after end', () => {
  // The real authority callback and transport RAF are extracted from Player;
  // the mock decoder represents the real-browser no-new-event EOF witness.
  const player = readFileSync(new URL('../src/components/Player.tsx', import.meta.url), 'utf8');
  const file = ts.createSourceFile('Player.tsx', player, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'ownsNativePreparedHandoff')
      callback = node.initializer.arguments[0].getText(file);
    ts.forEachChild(node, visit);
  }; visit(file);
  assert.ok(callback);
  function check(change, time = 3) {
    const h = playerAudioPublication(), c = h.context, video = h.video;
    const source = '/api/v1/preview-jobs/example/media', identity = 'project:rev1';
    const { epoch, clock } = c.audioTransportRef.current;
    const events = [];
    h.setCursor(3);
    Object.assign(video, {
      dataset: { previewSource: source, previewIdentity: identity },
      currentSrc: 'https://cutvoke.test' + source, duration: 3, ended: true, paused: true,
      pause() { events.push('pause'); this.paused = true; },
    });
    c.windowBoundsRef.current = { source, start: 0, end: 3 };
    c.publicationScope.current = { projectId: 'p', source, mediaUrl: source, mode: 'video', previewIdentity: identity };
    c.nativePreparedHandoff = { current: { projectId: 'p', source, previewIdentity: identity,
      clockEpoch: epoch, clock, seekVersion: c.playheadSeekVersionRef.current } };
    Object.assign(c, {
      ordinaryPlayIntent: { current: true },
      handoffCanvasRef: { current: { style: { visibility: 'visible' } } },
      URL, document: { baseURI: 'https://cutvoke.test/' },
      endPlayWithEvidence(reason) {
        assert.equal(reason, 'audio-clock-end');
        events.push('end');
        c.nativePreparedHandoff.current = null;
        c.playingRef.current = false;
      },
      confirmFrame(decoder) {
        assert.equal(decoder, video);
        assert.equal(c.ownsNativePreparedHandoff(), false, 'the endpoint reveal must run after ownership ends');
        events.push('confirm');
      },
    });
    // The last voice may already have disappeared, but the active clock epoch
    // remains exact. No other caller can bypass the ordinary readiness fence.
    c.nativeAudioRef.current = false;
    change?.(c, video, h);
    runInNewContext(ts.transpileModule(`ownsNativePreparedHandoff=${callback}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText, c);
    assert.equal(c.ownsNativePreparedHandoff(), false);
    h.tick(time, 100);
    return events;
  }
  assert.deepEqual(check(), ['pause', 'end', 'confirm']);
  assert.deepEqual(check(undefined, 2.8), [], 'EOF alone must not prematurely reveal while the audio clock remains active');
  const invalid = [
    (c, v) => { v.ended = false; v.duration = 4; },
    (c, v, h) => { h.setCursor(2.6); },
    (c, v) => { v.seeking = true; },
    (c, v) => { v.readyState = 1; },
    (c, v) => { v.currentSrc = 'https://cutvoke.test/obsolete'; },
    (c, v) => { v.dataset.previewSource = 'obsolete'; },
    (c, v) => { v.dataset.previewIdentity = 'project:old'; },
    c => { c.publicationScope.current.previewIdentity = 'project:new'; },
    c => { c.handoffCanvasRef.current.style.visibility = 'hidden'; },
    c => { c.nativePreparedHandoff.current = null; },
    c => { c.ordinaryPlayIntent.current = false; },
    c => { c.audioTransportRef.current.epoch = {}; },
    c => { c.playheadSeekVersionRef.current++; },
    c => { c.scrubbingRef.current = true; },
  ];
  for (const invalidate of invalid) assert.deepEqual(check(invalidate), ['pause', 'end']);
});

test('explicit pause aligns and reveals only the current held prepared decoder after revoking native authority', () => {
  const player = readFileSync(new URL('../src/components/Player.tsx', import.meta.url), 'utf8');
  const file = ts.createSourceFile('Player.tsx', player, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let owns, toggle;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'ownsNativePreparedHandoff')
      owns = node.initializer.arguments[0].getText(file);
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'togglePlay')
      toggle = node.initializer.getText(file);
    ts.forEachChild(node, visit);
  }; visit(file);
  assert.ok(owns && toggle);
  function check(currentTime, change) {
    const source = '/api/v1/preview-jobs/example/media', identity = 'project:rev1';
    const clock = () => 5, epoch = {}, events = [];
    const video = {
      dataset: { previewSource: source, previewIdentity: identity },
      currentSrc: 'https://cutvoke.test' + source, currentTime, readyState: 4, seeking: false, paused: true,
      pause() { assert.equal(c.playingRef.current, false); assert.equal(c.audioTransportRef.current.active, false); events.push('pause'); },
    };
    const c = {
      exports: {}, currentId: 'p', project: {}, hasRenderable: true,
      playingRef: { current: true }, scrubbingRef: { current: false }, loopRef: { current: { enabled: false } },
      nativeAudioRef: { current: true }, nativeAudioClockRef: { current: clock },
      audioTransportRef: { current: { active: true, epoch, clock } }, playheadSeekVersionRef: { current: 19 },
      publicationScope: { current: { projectId: 'p', source, mediaUrl: source, mode: 'video', previewIdentity: identity } },
      nativePreparedHandoff: { current: { projectId: 'p', source, previewIdentity: identity, clockEpoch: epoch, clock, seekVersion: 19 } },
      windowBoundsRef: { current: { source, start: 0, end: 5 } }, decodePlayheadRef: { current: 4.95 },
      handoffCanvasRef: { current: { style: { visibility: 'visible' } } },
      ordinaryPlayIntent: { current: true }, nativeStartupHoldIntent: { current: null }, startupHeldVideo: { current: null },
      URL, document: { baseURI: 'https://cutvoke.test/' }, videoRef: { current: video },
      setPlaying(value) { assert.equal(value, false); }, msg: value => value,
      dispatch(action) { assert.equal(action.type, 'STATUS_SET'); },
      seekPreviewVideo(decoder, target, site) {
        assert.equal(decoder, video); assert.equal(target, 4.95); assert.equal(site, 'external-sync');
        assert.equal(c.ownsNativePreparedHandoff(), false);
        events.push('seek'); decoder.currentTime = target; decoder.seeking = true;
      },
      confirmFrame(decoder) {
        assert.equal(decoder, video); assert.equal(c.ownsNativePreparedHandoff(), false);
        assert.ok(Math.abs(decoder.currentTime - c.decodePlayheadRef.current) <= .03);
        events.push('confirm');
      },
    };
    change?.(c, video);
    runInNewContext(ts.transpileModule(`ownsNativePreparedHandoff=${owns};exports.toggle=${toggle}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText, c);
    c.exports.toggle(true);
    assert.equal(c.decodePlayheadRef.current, 4.95, 'explicit pause must not move selected cursor');
    return events;
  }
  assert.deepEqual(check(4.96), ['pause', 'confirm'], 'aligned decoder needs a retry, not a seek');
  assert.deepEqual(check(5), ['pause', 'seek'], 'unaligned decoder waits for genuine seek completion');
  const invalid = [
    (c, v) => { v.seeking = true; },
    (c, v) => { v.readyState = 1; },
    (c, v) => { v.currentSrc = 'https://cutvoke.test/obsolete'; },
    (c, v) => { v.dataset.previewSource = 'obsolete'; },
    (c, v) => { v.dataset.previewIdentity = 'project:old'; },
    c => { c.publicationScope.current.previewIdentity = 'project:new'; },
    c => { c.handoffCanvasRef.current.style.visibility = 'hidden'; },
    c => { c.nativePreparedHandoff.current = null; },
    c => { c.ordinaryPlayIntent.current = false; },
    c => { c.audioTransportRef.current.epoch = {}; },
    c => { c.playheadSeekVersionRef.current++; },
    c => { c.scrubbingRef.current = true; },
    c => { c.loopRef.current.enabled = true; },
    c => { c.nativeAudioRef.current = false; },
  ];
  for (const invalidate of invalid) assert.deepEqual(check(5, invalidate), ['pause']);
});

// Exercise the actual reset/recovery/ownership callbacks together, including
// the paused prepared decoder which never emitted a native-owned ended event.
test('native mixer failure resumes a held prepared EOF at the selected cursor unless a genuine logical end owns it', () => {
  const player = readFileSync(new URL('../src/components/Player.tsx', import.meta.url), 'utf8');
  const file = ts.createSourceFile('Player.tsx', player, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let owns, recover, ended;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'ownsNativePreparedHandoff')
      owns = node.initializer.arguments[0].getText(file);
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'onVideoEnded')
      ended = node.initializer.arguments[0].getText(file);
    if (ts.isBinaryExpression(node) && node.left.getText(file) === 'recoverNativeEnd.current' &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken) recover = node.right.getText(file);
    ts.forEachChild(node, visit);
  }; visit(file);
  assert.ok(owns && recover && ended);
  function check({ selected = 1.5, reason = 'mixer-disabled', witnessed = false, change } = {}) {
    const source = '/api/v1/preview-jobs/example/media', identity = 'project:rev1';
    const clock = () => 5, epoch = {}, events = [];
    const video = {
      dataset: { previewSource: source, previewIdentity: identity },
      currentSrc: 'https://cutvoke.test' + source, currentTime: 5, duration: 5,
      readyState: 4, seeking: false, paused: true, ended: true,
    };
    const context = {
      exports: {}, recoverNativeEnd: { current: () => {} }, pendingNativeEnd: { current: null },
      playingRef: { current: true }, scrubbingRef: { current: false }, loopRef: { current: { enabled: false } },
      nativeAudioRef: { current: true }, nativeAudioClockRef: { current: clock },
      audioTransportRef: { current: { active: true, epoch, clock, time: 0 } }, playheadSeekVersionRef: { current: 19 },
      publicationScope: { current: { projectId: 'p', source, mediaUrl: source, mode: 'video', previewIdentity: identity } },
      nativePreparedHandoff: { current: { projectId: 'p', source, previewIdentity: identity, clockEpoch: epoch, clock, seekVersion: 19 } },
      ordinaryPlayIntent: { current: true }, mode: 'video', mediaEndSecs: 5,
      windowBoundsRef: { current: { source, start: 0, end: 5 } }, decodePlayheadRef: { current: selected },
      playheadRef: { current: selected }, reportedVideoTimeRef: { current: selected },
      handoffCanvasRef: { current: { style: { visibility: 'visible' } } }, videoRef: { current: video },
      URL, document: { baseURI: 'https://cutvoke.test/' }, readSeekEvidence: () => ({}),
      seekPreviewVideo(decoder, target, site) {
        assert.equal(decoder, video); assert.equal(target, selected); assert.equal(site, 'external-sync');
        assert.equal(context.audioTransportRef.current.active, false);
        assert.equal(context.nativePreparedHandoff.current, null);
        events.push('seek'); decoder.currentTime = target; decoder.seeking = true;
      },
      completeVideoEnd(decoder) {
        assert.equal(decoder, video); assert.equal(context.audioTransportRef.current.active, false);
        context.playingRef.current = false; context.nativePreparedHandoff.current = null;
        events.push('end');
      },
      confirmFrame(decoder) {
        assert.equal(decoder, video); assert.equal(context.playingRef.current, false);
        events.push('confirm');
      },
    };
    change?.(context, video);
    runInNewContext(ts.transpileModule(`ownsNativePreparedHandoff=${owns};recoverNativeEnd.current=${recover};exports.ended=${ended}`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
    bindPlayerAudioClockReset(context, file);
    if (witnessed) context.exports.ended({ currentTarget: video });
    context.resetAudioClock(reason);
    return { context, events };
  }
  for (const reason of ['mixer-disabled', 'startup-failed']) {
    const { context, events } = check({ reason });
    assert.deepEqual(events, ['seek']);
    assert.equal(context.playheadRef.current, 1.5, 'fallback must not jump to the decoder EOF or restart at zero');
    assert.equal(context.reportedVideoTimeRef.current, 1.5);
    assert.equal(context.playingRef.current, true, 'real seeked/loading completes the resumed fallback');
  }
  for (const options of [{ witnessed: true }, { selected: 5 }]) {
    const { context, events } = check(options);
    assert.deepEqual(events, ['end', 'confirm']);
    assert.equal(context.playheadRef.current, 5);
  }
  assert.deepEqual(check({ reason: 'playhead-layout' }).events, [], 'not a mixer failure');
  const invalid = [
    (c, v) => { v.ended = false; }, (c, v) => { v.readyState = 1; },
    (c, v) => { v.seeking = true; }, (c, v) => { v.paused = false; },
    (c, v) => { v.currentTime = 4; }, (c, v) => { v.currentSrc = 'https://cutvoke.test/obsolete'; },
    (c, v) => { v.dataset.previewSource = 'obsolete'; }, (c, v) => { v.dataset.previewIdentity = 'project:old'; },
    c => { c.publicationScope.current.previewIdentity = 'project:new'; },
    c => { c.handoffCanvasRef.current.style.visibility = 'hidden'; },
    c => { c.nativePreparedHandoff.current = null; }, c => { c.ordinaryPlayIntent.current = false; },
    c => { c.audioTransportRef.current.epoch = {}; }, c => { c.playheadSeekVersionRef.current++; },
    c => { c.playingRef.current = false; }, c => { c.scrubbingRef.current = true; }, c => { c.loopRef.current.enabled = true; },
  ];
  for (const change of invalid) assert.deepEqual(check({ change }).events, []);
});

test('retained image clock requires the same already committed video transport and is idempotent',()=>{
  const source=readFileSync(new URL('../src/components/Player.tsx',import.meta.url),'utf8');
  const file=ts.createSourceFile('Player.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  const callbacks={};
  const visit=node=>{
    if(ts.isVariableDeclaration(node)&&['ownsImageClock','enterImageFallback','retainedImagePlaybackClock'].includes(node.name.getText(file)))
      callbacks[node.name.getText(file)]=node.initializer.arguments[0].getText(file);
    ts.forEachChild(node,visit);
  };visit(file);
  const create=()=>{
    const clock=()=>10;
    const g={exports:{},imageClockOwner:{current:null},imageClockSequence:{current:'s'},
      audioTransportRef:{current:{active:true,epoch:{},clock}},nativeAudioClockRef:{current:clock},
      publicationScope:{current:{projectId:'p',mode:'video'}},playheadSeekVersionRef:{current:7},
      nativeAudioRef:{current:true},playingRef:{current:true},scrubbingRef:{current:false},loopRef:{current:{enabled:false}},
      reportedVideoTimeRef:{current:3},sample:{time:3.25,playing:true}};
    g.setMode=mode=>{g.publicationScope.current={...g.publicationScope.current,mode};};
    g.audioPlaybackClock=()=>g.sample;
    runInNewContext(ts.transpileModule(`const ownsImageClock=${callbacks.ownsImageClock}; exports.owns=ownsImageClock; exports.enter=${callbacks.enterImageFallback}; exports.sample=${callbacks.retainedImagePlaybackClock};`,
      {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,g);
    return g;
  };
  const g=create();
  g.exports.enter();
  assert.equal(g.publicationScope.current.mode,'image');assert.equal(g.exports.owns(),true);
  const owner=g.imageClockOwner.current;
  g.exports.enter();assert.equal(g.imageClockOwner.current,owner); // duplicate error after image render
  assert.equal(g.exports.sample(),g.sample);assert.equal(g.reportedVideoTimeRef.current,3.25);
  g.sample={time:3.5,playing:false};assert.equal(g.exports.sample(),g.sample);
  assert.equal(g.reportedVideoTimeRef.current,3.25); // boundary stop cannot overwrite the chosen cursor
  for(const invalidate of [
    g=>g.audioTransportRef.current.active=false,
    g=>g.audioTransportRef.current.epoch={},
    g=>g.audioTransportRef.current.clock=()=>11,
    g=>g.nativeAudioClockRef.current=()=>11,
    g=>g.publicationScope.current.projectId='other',
    g=>g.imageClockSequence.current='other',
    g=>g.playheadSeekVersionRef.current++,
    g=>g.playingRef.current=false,
    g=>g.scrubbingRef.current=true,
    g=>g.loopRef.current.enabled=true,
  ]){
    const h=create();h.exports.enter();assert.equal(h.exports.owns(),true);invalidate(h);
    assert.equal(h.exports.owns(),false);assert.equal(h.exports.sample(),null);
  }
  for(const ineligible of [
    g=>g.audioTransportRef.current.active=false,
    g=>g.audioTransportRef.current.clock=null,
    g=>g.nativeAudioRef.current=false,
    g=>g.loopRef.current.enabled=true,
    g=>g.scrubbingRef.current=true,
    g=>g.imageClockSequence.current=undefined,
  ]){
    const h=create();ineligible(h);h.exports.enter();assert.equal(h.imageClockOwner.current,null);assert.equal(h.exports.owns(),false);
  }
});
