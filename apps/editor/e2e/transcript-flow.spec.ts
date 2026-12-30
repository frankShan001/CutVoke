import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";

const r = (n: number, den = 1) => ({ num: String(n), den: String(den) });
const seconds = (value: { num: string; den: string }) => Number(value.num) / Number(value.den);
const path = (id: string) => `/api/v1/projects/${encodeURIComponent(id)}`;
async function read(request: APIRequestContext, id: string) { const response = await request.get(path(id)); expect(response.ok()).toBeTruthy(); return response.json(); }
async function apply(request: APIRequestContext, id: string, type: string, payload: object) {
  const project = await read(request, id);
  const response = await request.post(`${path(id)}/commands`, { data: { type, payload, expectedRevision: project.revision,
    commandId: `transcript-${Date.now()}-${Math.random()}`, actor: { kind: "human", id: "synthetic-test" } } });
  expect(response.ok(), await response.text()).toBeTruthy(); return read(request, id);
}
async function fixture(request: APIRequestContext, audioEnd = 5) {
  const source = (await read(request, "e2e-fixture")).sequence.tracks[0].clips[0].assetRef.sourcePath;
  const id = `transcript-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const response = await request.post('/api/v1/projects', { data: { projectId: id, name: id, width: 160, height: 90, fps: 15 } });
  expect(response.status()).toBe(201);
  for (const kind of ['video', 'audio']) {
    await apply(request, id, 'track.add', { trackId: kind, kind });
    await apply(request, id, 'clip.insert', { clipId: `${kind}-clip`, trackId: kind, sourcePath: kind === 'audio' ? fileURLToPath(new URL('../../../src/cutvoke/assets/audio/tech_minimal.wav', import.meta.url)) : source, timelineStart: r(0), timelineEnd: r(kind === 'audio' ? audioEnd : 5) });
  }
  await apply(request, id, 'caption.add', { captionId: 'a', text: '你好，开场句子', start: r(1), end: r(2) });
  await apply(request, id, 'caption.add', { captionId: 'b', text: '你好，重叠句子', start: r(3, 2), end: r(3) });
  await apply(request, id, 'caption.add', { captionId: 'words', text: '你好世界', start: r(3), end: r(4), words: [
    { text: '你好', start: r(3), end: r(7, 2) }, { text: '世界', start: r(7, 2), end: r(4) } ] });
  await apply(request, id, 'marker.add', { markerId: 'end', name: '结尾', time: r(9, 2) });
  return id;
}
async function open(page: Page, id: string) {
  await page.goto('/');
  await page.getByRole('button', { name: `打开工程 ${id}`, exact: true }).click();
  await expect(page.getByRole('heading', { name: '时间线', exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('tablist', { name: '创作域' }).getByRole('tab', { name: '字幕', exact: true }).click();
  const panel = page.getByTestId('transcript-editor');
  await panel.locator('summary').click();
  await expect(panel.getByRole('searchbox')).toBeVisible();
  return panel;
}
const reviewButton = (page: Page) => page.getByTestId('transcript-editor').getByRole('button', { name: '预览删除影响', exact: true });
const confirmButton = (page: Page) => page.getByTestId('transcript-editor').getByRole('button', { name: '确认删除所选内容及画面', exact: true });

// All media and projects are synthetic and isolated by e2e_server.py; no ASR/model calls.
test('transcript search, merged sentence preview and explicit single-command deletion undo all lanes', async ({ page, request }) => {
  const id = await fixture(request); const before = await read(request, id);
  const submitted: Array<{ type: string; dryRun?: boolean }> = [];
  page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith(`${path(id)}/commands`)) submitted.push(req.postDataJSON()); });
  const panel = await open(page, id);
  await panel.getByRole('searchbox').fill('句子');
  await expect(panel.locator('.transcript-editor__sentence')).toHaveCount(2);
  await panel.getByRole('checkbox').nth(0).check(); await panel.getByRole('checkbox').nth(1).check();
  await expect(panel).toContainText('所选范围：1 段，共 2.00 秒（重叠已合并）');
  await panel.getByRole('button', { name: '定位', exact: true }).first().click();
  await expect(page.locator('.player-controls__time')).toContainText('0:01');
  await reviewButton(page).click();
  await expect(confirmButton(page)).toBeVisible();
  await expect(panel.getByRole('region', { name: '删除影响预览' })).toContainText('此预览未修改工程');
  expect((await read(request, id)).sequence).toEqual(before.sequence);
  expect((await read(request, id)).revision).toBe(before.revision);
  expect(submitted.filter(item => item.type === 'transcript.delete')).toEqual([expect.objectContaining({ dryRun: true })]);
  await panel.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirmButton(page)).toHaveCount(0);
  expect((await read(request, id)).revision).toBe(before.revision);
  await reviewButton(page).click(); await confirmButton(page).click();
  await expect.poll(async () => (await read(request, id)).revision).not.toBe(before.revision);
  await expect(confirmButton(page)).toHaveCount(0);
  const after = await read(request, id);
  expect(after.sequence.tracks.map((track: any) => track.clips.map((clip: any) => [seconds(clip.timelineStart), seconds(clip.timelineEnd), seconds(clip.sourceStart)])))
    .toEqual([[[0, 1, 0], [1, 3, 3]], [[0, 1, 0], [1, 3, 3]]]);
  expect(after.sequence.captions.map((caption: any) => caption.text)).toEqual(['你好世界']);
  expect(seconds(after.sequence.markers[0].time)).toBe(2.5);
  expect(submitted.filter(item => item.type === 'transcript.delete' && !item.dryRun)).toHaveLength(1);
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect.poll(async () => (await read(request, id)).sequence).toEqual(before.sequence);
});

test('Chinese word selection locates exact timing and ordinary caption editing never deletes media', async ({ page, request }) => {
  const id = await fixture(request); const panel = await open(page, id); const before = await read(request, id);
  await panel.locator('select').selectOption('words');
  await panel.getByRole('button', { name: '你好', exact: true }).click();
  await expect(page.locator('.player-controls__time')).toContainText('0:03');
  await expect(panel).toContainText('共 0.50 秒');
  await reviewButton(page).click(); await expect(confirmButton(page)).toBeVisible();
  // Changing the word selection invalidates the reviewed command immediately.
  await panel.getByRole('button', { name: '世界', exact: true }).click();
  await expect(confirmButton(page)).toHaveCount(0);
  await panel.getByRole('button', { name: '世界', exact: true }).click();
  await reviewButton(page).click(); await confirmButton(page).click();
  await expect.poll(async () => (await read(request, id)).sequence.captions.find((caption: any) => caption.id === 'words')?.text).toBe('世界');
  await expect(panel.locator('select')).toHaveValue('');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect.poll(async () => (await read(request, id)).sequence).toEqual(before.sequence);
  await page.getByRole('button', { name: '选择字幕 words', exact: true }).click();
  await page.getByRole('textbox', { name: '编辑字幕文字' }).fill('只改文本');
  await page.getByRole('textbox', { name: '编辑字幕文字' }).press('Tab');
  await expect.poll(async () => (await read(request, id)).sequence.captions.find((caption: any) => caption.id === 'words')?.text).toBe('只改文本');
  expect((await read(request, id)).sequence.tracks).toEqual(before.sequence.tracks);
});


// A real bounded decoder response arriving after native playback has started
// must not make its older visual cursor become audio/transport authority.
test('delayed bounded decoder arrives during a native word audition without retiring its clock', async ({ page, request }) => {
  const id = await fixture(request);
  await apply(request,id,'caption.add',{captionId:'long-audition',text:'延长试听',start:r(3),end:r(9,2),words:[
    {text:'延长试听', start:r(3), end:r(9,2)}
  ]});
  // Keep the same real bounded media path throughout this scenario instead of
  // letting a prepared whole-project video hide the decoder race.
  await page.route(`**/projects/${id}/preview-jobs`,route=>route.fulfill({status:404,json:{}}));
  let release!: () => void;
  const gate = new Promise<void>(resolve=>{release=resolve;});
  let fetched=0, served=0;
  await page.route(url=>url.pathname.endsWith(`/projects/${id}/preview-window`) &&
    url.searchParams.get('index')==='1', async route=>{
    // A prefetched copy must not bypass the same foreground-media gate.
    const response=await route.fetch();
    // Preserve the application's own retry behavior on non-success responses.
    if(!response.ok()){await route.fulfill({response}).catch(()=>{});return;}
    fetched++;
    await gate;
    // A speculative prefetch can be abandoned while a foreground lease starts.
    // Require a delivered response and trusted load below, not merely this fetch.
    await route.fulfill({response}).then(()=>{served++;}).catch(()=>{});
  });
  await page.addInitScript(()=>{
    const captured:HTMLAudioElement[]=[];
    const clocks:Array<{time:number;playing:boolean}>=[];
    const resets:Array<{reason:string;playing:boolean;nativeReady:boolean}>=[];
    const loaded:Array<{running:boolean;trusted:boolean}>=[];
    (window as any).__cutvokeAudioClockResetEvidence=true;
    window.Audio=new Proxy(window.Audio,{construct(target,args){
      const audio=Reflect.construct(target,args) as HTMLAudioElement;
      captured.push(audio);return audio;
    }});
    window.addEventListener('cutvoke:transport-clock',event=>{
      const {time,playing}=(event as CustomEvent).detail;
      if(clocks.length<512)clocks.push({time,playing});
    });
    window.addEventListener('cutvoke:audio-clock-reset',event=>{
      const {reason,playing,nativeReady}=(event as CustomEvent).detail;
      resets.push({reason,playing,nativeReady});
    });
    document.addEventListener('loadeddata',event=>{
      const video=event.target;
      if(video instanceof HTMLVideoElement &&
          video.dataset.previewSource?.includes('/preview-window?') &&
          new URL(video.dataset.previewSource,document.baseURI).searchParams.get('index')==='1')
        loaded.push({trusted:event.isTrusted,running:captured.some(voice=>!voice.paused&&!voice.muted&&voice.currentTime>=3)});
    },true);
    (window as any).__boundedAuditionEvidence=()=>({clocks,resets,loaded,voices:captured.map(voice=>({
      time:voice.currentTime,paused:voice.paused,muted:voice.muted
    }))});
  });
  try {
    const panel=await open(page,id);
    await expect(page.getByTestId('live-audio-meter')).toHaveAttribute('data-ready','true',{timeout:20_000});
    await page.evaluate(()=>{
      const raf=window.requestAnimationFrame.bind(window), cancel=window.cancelAnimationFrame.bind(window);
      const delayed=new Map<number,number>();
      window.requestAnimationFrame=callback=>{
        const id=raf(()=>{delayed.set(id,window.setTimeout(()=>{delayed.delete(id);callback(performance.now());},250));});
        return id;
      };
      window.cancelAnimationFrame=id=>{cancel(id);const timer=delayed.get(id);if(timer!==undefined)clearTimeout(timer);};
    });
    await panel.locator('select').selectOption('long-audition');
    await panel.getByRole('button',{name:'延长试听',exact:true}).click();
    // Wait for genuine media on the server, but do not deliver it to the
    // decoder until the detached native voices have actually started.
    await expect.poll(()=>fetched,{timeout:20_000}).toBeGreaterThan(0);
    const snapshot=()=>page.evaluate(()=>(window as any).__boundedAuditionEvidence()) as Promise<{
      clocks:Array<{time:number;playing:boolean}>;
      resets:Array<{reason:string;playing:boolean;nativeReady:boolean}>;
      loaded:Array<{running:boolean;trusted:boolean}>;
      voices:Array<{time:number;paused:boolean;muted:boolean}>}>;
    await panel.getByRole('button',{name:'试听 3.00–4.50 秒',exact:true}).click();
    await expect.poll(async()=>(await snapshot()).voices.some(voice=>!voice.paused&&!voice.muted&&voice.time>=3&&voice.time<4.5),
      {intervals:[10,20,30]}).toBe(true);
    release();
    await expect.poll(()=>served).toBeGreaterThan(0);
    await expect.poll(async()=>(await snapshot()).loaded.some(event=>event.trusted&&event.running)).toBe(true);
    await expect(page.locator('.player__play')).toHaveAttribute('aria-label','播放');
    await expect(page.locator('.statusbar__msg')).toHaveText('已暂停');
    await expect.poll(async()=>(await snapshot()).clocks.at(-1)?.time).toBe(4.5);
    await expect.poll(async()=>(await snapshot()).voices.every(voice=>voice.paused&&Math.abs(voice.time-4.5)<.1)).toBe(true);
    const evidence=await snapshot();
    const first=evidence.clocks.findIndex(clock=>clock.playing&&clock.time>=3&&clock.time<4.5);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(evidence.clocks.slice(first).filter(clock=>!clock.playing&&clock.time<4.5)).toHaveLength(0);
    expect(Math.max(...evidence.clocks.filter(clock=>clock.playing&&clock.time>=3).map(clock=>clock.time))).toBeLessThan(4.58);
    expect(evidence.resets.filter(reset=>reset.reason==='playhead-layout'&&reset.playing&&reset.nativeReady)).toHaveLength(0);
  } finally { release(); }
});

for (const scenario of ['normal', 'delayed-frames', 'checkpoint-after-close'] as const) {
const delayedFrames = scenario === 'delayed-frames';
const checkpointAfterClose = scenario === 'checkpoint-after-close';
test(checkpointAfterClose ? 'word audition checkpoint survives browser page closure'
  : `transcript audition stops actual video and native audio at the selected word boundary${delayedFrames ? ' with delayed animation frames' : ''}`, async ({ page, request }, testInfo) => {
  const checkpointPrefix = 'cutvoke-test-word-audition-checkpoint-v1:';
  let checkpoints = 0;
  const retainCheckpoint = (message: { text(): string }) => {
    const value = message.text();
    if (checkpoints >= 2 || value.length > 65536 || !value.startsWith(checkpointPrefix)) return;
    void testInfo.attach(`audition-word-checkpoint-${++checkpoints}`, {
      body: value.slice(checkpointPrefix.length), contentType: 'application/json',
    }).catch(() => { /* Preserve the original assertion or timeout. */ });
  };
  // Save evidence before the deadline, rather than depending on a responsive
  // browser after Playwright has already cancelled the test.
  page.on('console', retainCheckpoint);
  try {
  await page.addInitScript(() => {
    (window as any).__cutvokeNativeStartupDiagnostics = true;
    (window as any).__cutvokeAudioClockResetEvidence = true;
    (window as any).__cutvokePreviewStopEvidence = true;
    const captured: HTMLAudioElement[] = []; (window as any).__transcriptAudio = captured;
    // Bounded numeric/event-only evidence: never record source URLs or project paths.
    const began = performance.now();
    const events: object[] = []; let dropped = 0;
    const critical: object[] = []; let criticalDropped = 0;
    const record = (kind: string, value: object) => {
      // Keep the initial startup evidence even if transport ticks flood the tail.
      if (events.length === 240) { events.splice(120, 1); dropped++; }
      const sample = { ms: performance.now() - began, kind, ...value };
      events.push(sample);
      // Keep actual media transitions separate from per-frame transport/pause noise.
      if (kind !== 'transport' && kind !== 'timeupdate' &&
          (kind !== 'pause-call' || (value as { paused?: boolean }).paused === false)) {
        if (critical.length === 160) { critical.splice(80, 1); criticalDropped++; }
        critical.push(sample);
      }
    };
    (window as any).__auditionEvidence = () => ({ events, dropped, critical, criticalDropped });
    window.addEventListener('cutvoke:audio-clock-reset', event => {
      const { reason, anchor, playhead, reportedTime, playing, nativeReady, scrubbing } = (event as CustomEvent).detail;
      record('audio-clock-reset', { reason, anchor, playhead, reportedTime, playing, nativeReady, scrubbing });
    });
    window.addEventListener('cutvoke:preview-stop', event => {
      const { reason, observedTime, decisionEnd, playhead, playing } = (event as CustomEvent).detail;
      record('preview-stop', { reason, observedTime, decisionEnd, playhead, playing });
    });
    const Original = window.Audio;
    (window as any).__nativePauseTimes = [];
    (window as any).__nativePlayTimes = [];
    window.Audio = new Proxy(Original, { construct(target, args) {
      const audio = Reflect.construct(target, args) as HTMLAudioElement;
      const voice = captured.length;
      const state = () => ({ voice, time: audio.currentTime, paused: audio.paused,
        muted: audio.muted, seeking: audio.seeking, readyState: audio.readyState,
        networkState: audio.networkState, errorCode: audio.error?.code ?? null });
      for (const kind of ['play', 'playing', 'pause', 'seeking', 'seeked', 'waiting', 'stalled', 'timeupdate', 'ended', 'error', 'loadeddata', 'canplay']) {
        audio.addEventListener(kind, () => record(kind, state()));
      }
      const pause = audio.pause.bind(audio), play = audio.play.bind(audio);
      audio.play = () => { record('play-call', state()); (window as any).__nativePlayTimes.push(audio.currentTime); return play(); };
      audio.pause = () => { record('pause-call', state()); if (!audio.paused) (window as any).__nativePauseTimes.push(audio.currentTime); pause(); };
      captured.push(audio); return audio;
    } });
    (window as any).__transport = [];
    let previousAuditionClock: { time: number; playing: boolean } | undefined;
    let fallingEdges = 0;
    let stoppedCheckpoint = false;
    let checkpointArmed = false;
    const emitCheckpoint = (reason: 'falling-edge' | 'no-falling-edge-yet') => {
      try {
        const clock = previousAuditionClock;
        const startup = (window as any).__cutvokeNativeStartupEvidence?.();
        console.debug('cutvoke-test-word-audition-checkpoint-v1:' + JSON.stringify({
          reason, clock: clock ? { time: clock.time, playing: clock.playing } : null,
          dropped, criticalDropped, critical: critical.slice(-32), startup: startup?.events?.slice(-12),
          uiPlaying: document.querySelector('.player__play')?.getAttribute('aria-label') === '暂停',
          voices: captured.slice(0, 8).map(voice => ({
            time: voice.currentTime, paused: voice.paused, muted: voice.muted,
            seeking: voice.seeking, readyState: voice.readyState,
          })),
        }));
      } catch { /* A diagnostic must not affect the test or media. */ }
    };
    (window as any).__armWordAuditionCheckpoint = () => {
      checkpointArmed = true;
      window.setTimeout(() => {
        if (checkpointArmed && !stoppedCheckpoint) emitCheckpoint('no-falling-edge-yet');
      }, 3000);
    };
    window.addEventListener('cutvoke:transport-clock', event => {
      const detail = (event as CustomEvent).detail;
      (window as any).__transport.push(detail);
      record('transport', { time: detail.time, playing: detail.playing });
      const previous = previousAuditionClock;
      previousAuditionClock = detail;
      // Observe the same transition as the natural failure *before* the next
      // audio RAF may pause/seek voices. Avoid extra reads on ordinary frames.
      if (fallingEdges >= 6 || previous?.playing !== true || previous.time < 3 ||
          previous.time >= 3.5 || detail.playing !== false || detail.time < 3 || detail.time > 3.5) return;
      fallingEdges++;
      try {
        const video = document.querySelector<HTMLVideoElement>('.player video');
        const startup = (window as any).__cutvokeNativeStartupEvidence?.();
        record('audition-clock-falling-edge', {
          previousTime: previous.time, time: detail.time,
          uiPlaying: document.querySelector('.player__play')?.getAttribute('aria-label') === '暂停',
          hidden: document.hidden,
          video: video ? { time: video.currentTime, paused: video.paused,
            seeking: video.seeking, readyState: video.readyState } : null,
          voices: captured.slice(0, 8).map(voice => ({ time: voice.currentTime, paused: voice.paused,
            muted: voice.muted, seeking: voice.seeking, readyState: voice.readyState })),
          startup: startup?.events?.slice(-4),
        });
        if (checkpointArmed && !stoppedCheckpoint) {
          stoppedCheckpoint = true;
          emitCheckpoint('falling-edge');
        }
      } catch { /* Extra evidence must not affect playback or assertions. */ }
    });
  });
  if (checkpointAfterClose) {
    // Exercise the same installed listener, console bridge and test attachment
    // without requiring a rare native-media failure to occur on demand.
    await page.goto('data:text/html,<title>Audition checkpoint fixture</title>');
    await page.evaluate(() => {
      (window as any).__armWordAuditionCheckpoint();
      for (const [time, playing] of [[3.1, true], [3.3, false]] as const) {
        window.dispatchEvent(new CustomEvent('cutvoke:transport-clock', { detail: { time, playing } }));
      }
    });
    const retained = () => testInfo.attachments.find(item => item.name === 'audition-word-checkpoint-1')?.body;
    await expect.poll(() => Boolean(retained())).toBe(true);
    await page.close();
    await expect(page.evaluate(() => document.visibilityState)).rejects.toThrow(/closed/i);
    const body = JSON.parse(retained()!.toString('utf8'));
    expect(body).toMatchObject({
      reason: 'falling-edge', clock: { time: 3.3, playing: false }, voices: [],
      critical: [expect.objectContaining({ kind: 'audition-clock-falling-edge', previousTime: 3.1, time: 3.3 })],
    });
    return;
  }
  const id = await fixture(request); const panel = await open(page, id);
  await expect(page.getByTestId('live-audio-meter')).toHaveAttribute('data-ready', 'true', { timeout: 20_000 });
  if (delayedFrames) await page.evaluate(() => {
    // Delay render callbacks, not timers or the audio device. A bounded
    // audition must not rely on the screen's refresh cadence to stop sound.
    const raf = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    const delayed = new Map<number, number>();
    window.requestAnimationFrame = callback => {
      const id = raf(() => { delayed.set(id, window.setTimeout(() => { delayed.delete(id); callback(performance.now()); }, 250)); });
      return id;
    };
    window.cancelAnimationFrame = id => { cancel(id); const timer = delayed.get(id); if (timer !== undefined) clearTimeout(timer); delayed.delete(id); };
  });
  await panel.locator('select').selectOption('words'); await panel.getByRole('button', { name: '你好', exact: true }).click();
  await page.evaluate(() => (window as any).__armWordAuditionCheckpoint());
  await panel.getByRole('button', { name: '试听 3.00–3.50 秒', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__transcriptAudio.some((audio: HTMLAudioElement) => !audio.paused && audio.currentTime >= 3)), { intervals: [10, 20, 30] }).toBe(true);
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '播放');
  await expect.poll(() => page.evaluate(() => (window as any).__transcriptAudio.every((audio: HTMLAudioElement) => audio.paused))).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).__transport.at(-1)?.time)).toBe(3.5);
  await expect(page.locator('.statusbar__msg')).toHaveText('已暂停');
  const stopped = await page.evaluate(() => ({ audio: (window as any).__transcriptAudio.map((audio: HTMLAudioElement) => audio.currentTime),
    submitted: (window as any).__transport.filter((value: any) => value.playing && value.time >= 3).map((value: any) => value.time),
    nativePauses: (window as any).__nativePauseTimes.filter((time: number) => time >= 3),
    nativeStarts: (window as any).__nativePlayTimes.filter((time: number) => time >= 3) }));
  expect(stopped.submitted.some((time: number) => time > 3.1)).toBe(true);
  expect(Math.max(...stopped.submitted)).toBeLessThan(3.58);
  expect(stopped.audio.every((time: number) => Math.abs(time - 3.5) < .1)).toBe(true);
  expect(stopped.nativeStarts.length).toBeGreaterThan(0);
  expect(Math.min(...stopped.nativeStarts)).toBeLessThan(3.08);
  expect(stopped.nativePauses.length).toBeGreaterThan(0);
  expect(Math.max(...stopped.nativePauses)).toBeLessThan(3.58);
  await page.screenshot({ path: '../../.artifacts/transcript-word-review.png' });
  // Starting a longer audition, then an explicit seek, stops every audio voice too.
  await panel.locator('.transcript-editor__sentence').filter({ hasText: '你好，开场句子' }).getByRole('button', { name: '试听', exact: true }).click();
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '暂停');
  await panel.locator('.transcript-editor__sentence').filter({ hasText: '你好世界' }).getByRole('button', { name: '定位', exact: true }).click();
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '播放');
  await expect.poll(() => page.evaluate(() => (window as any).__transcriptAudio.every((audio: HTMLAudioElement) => audio.paused))).toBe(true);
  await panel.locator('.transcript-editor__sentence').filter({ hasText: '你好，开场句子' }).getByRole('button', { name: '试听', exact: true }).click();
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '暂停');
  await page.locator('.player__play').click();
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '播放');
  await expect(page.locator('.statusbar__msg')).toHaveText('已暂停');
  await expect.poll(() => page.evaluate(() => (window as any).__transcriptAudio.every((audio: HTMLAudioElement) => audio.paused))).toBe(true);
  } catch (error) {
    // Diagnostics must not replace the original failure, even if the page crashed.
    try {
      const evidence = await page.evaluate(() => {
        let nativeStartup;
        try { nativeStartup = (window as any).__cutvokeNativeStartupEvidence?.(); } catch { /* Best effort. */ }
        return {
          ...((window as any).__auditionEvidence?.() ?? {}),
          nativeStartup,
          voices: ((window as any).__transcriptAudio ?? []).slice(0, 16).map((audio: HTMLAudioElement, voice: number) => ({
            voice, time: audio.currentTime, paused: audio.paused, muted: audio.muted,
            seeking: audio.seeking, readyState: audio.readyState, errorCode: audio.error?.code ?? null,
          })),
          nativeStarts: ((window as any).__nativePlayTimes ?? []).slice(-80),
          nativePauses: ((window as any).__nativePauseTimes ?? []).slice(-80),
        };
      });
      await testInfo.attach('audition-media-timeline', {
        body: JSON.stringify({ delayedFrames, ...evidence }, null, 2), contentType: 'application/json',
      });
    } catch { /* Preserve the original assertion/page failure. */ }
    throw error;
  } finally {
    page.off('console', retainCheckpoint);
  }
});

}

for (const checkpointAfterClose of [false, true]) {
test(checkpointAfterClose ? 'warm audition checkpoint retains a missing sample before page closure'
  : 'one late native resume restarts a word audition before any audible playback', async ({ page, request }, testInfo) => {
  const checkpointPrefix = 'cutvoke-test-warm-audition-checkpoint-v1:';
  let saved = false;
  const retainCheckpoint = (message: { text(): string }) => {
    const value = message.text();
    if (saved || value.length > 16384 || !value.startsWith(checkpointPrefix)) return;
    saved = true;
    void testInfo.attach('warm-audition-checkpoint', {
      body: value.slice(checkpointPrefix.length), contentType: 'application/json',
    }).catch(() => { /* Keep the original browser failure. */ });
  };
  page.on('console', retainCheckpoint);
  try {
  await page.addInitScript(prefix => {
    const qa = window as any;
    qa.__cutvokeNativeStartupDiagnostics = true;
    const voices: HTMLAudioElement[] = [];
    const samples: Array<{time: number; observedAtMs: number; cursor: number[]; rms: number}> = [];
    const nativeEvents: Array<{kind: 'playing' | 'mute' | 'unmute'; voice: number; observedAtMs: number;
      cursor: number; paused: boolean; muted: boolean}> = [];
    const muteDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
    let observedMuteWrites = 0;
    const observe = (kind: 'playing' | 'mute' | 'unmute', voice: number, audio: HTMLAudioElement) => {
      if (nativeEvents.length < 32) nativeEvents.push({ kind, voice, observedAtMs: performance.now(),
        cursor: audio.currentTime, paused: audio.paused, muted: audio.muted });
    };
    const initialMuted: boolean[] = [];
    const native = window.Audio;
    qa.__warmResumeObservation = { voices, samples, initialMuted, nativeEvents,
      observedMuteWrites: () => observedMuteWrites, injected: 0 };
    window.Audio = new Proxy(native, { construct(target, args) {
      const audio = Reflect.construct(target, args) as HTMLAudioElement;
      const order = voices.push(audio) - 1;
      audio.addEventListener('playing', () => observe('playing', order, audio));
      // Read the cursor at the native setter, not at a later volumechange or
      // transport event. Keep the actual browser getter/setter in charge.
      const getMuted = muteDescriptor?.get, setMuted = muteDescriptor?.set;
      if (getMuted && setMuted) {
        try {
          Object.defineProperty(audio, 'muted', {
            configurable: true,
            enumerable: muteDescriptor?.enumerable ?? true,
            get() { return getMuted.call(this); },
            set(value: boolean) {
              const before = getMuted.call(this);
              setMuted.call(this, value);
              const after = getMuted.call(this);
              if (before !== after) observe(after ? 'mute' : 'unmute', order, this);
            },
          });
          observedMuteWrites++;
        } catch { /* Leave native playback alone if the observation cannot be installed. */ }
      }
      const play = audio.play.bind(audio);
      let calls = 0;
      audio.play = async () => {
        const call = ++calls;
        if (call <= 3) initialMuted.push(audio.muted);
        await play();
        if (order === 1 && call === 2) {
          qa.__warmResumeObservation.injected++;
          await new Promise(resolve => setTimeout(resolve, 130));
        }
      };
      return audio;
    } });
    let armed = false;
    qa.__armWarmAuditionCheckpoint = () => {
      if (armed) return;
      armed = true;
      window.setTimeout(() => {
        try {
          if (samples.length && voices.length === 2 && voices.every(voice => voice.paused)) return;
          // Let the runner retain evidence even if a later poll or the page fails.
          console.debug(prefix + JSON.stringify({
            sampleCount: samples.length, observedMuteWrites, nativeEvents,
            voices: voices.slice(0, 8).map(voice => ({
              cursor: voice.currentTime, paused: voice.paused, muted: voice.muted,
            })),
          }));
        } catch { /* The checkpoint must not affect playback or test assertions. */ }
      }, 2000);
    };
    window.addEventListener('cutvoke:transport-clock', (event: Event) => {
      const { time, playing } = (event as CustomEvent).detail;
      if (playing && voices.length === 2 && voices.every(audio => !audio.muted && !audio.paused)) {
        const rms = Number((document.querySelector('[data-testid="live-audio-meter"]') as HTMLElement | null)?.dataset.rms ?? 0);
        if (samples.length < 120) samples.push({time, observedAtMs: performance.now(), cursor: voices.map(audio => audio.currentTime), rms});
      }
    });
  }, checkpointPrefix);
  if (checkpointAfterClose) {
    await page.goto('data:text/html,<title>Warm audition checkpoint fixture</title>');
    await page.evaluate(() => {
      (window as any).__armWarmAuditionCheckpoint();
      for (let i = 0; i < 2; i++) {
        const audio = new Audio();
        audio.muted = true;
        audio.dispatchEvent(new Event('playing'));
      }
    });
    const retained = () => testInfo.attachments.find(item => item.name === 'warm-audition-checkpoint')?.body;
    await expect.poll(() => Boolean(retained())).toBe(true);
    await page.close();
    await expect(page.evaluate(() => document.visibilityState)).rejects.toThrow(/closed/i);
    expect(JSON.parse(retained()!.toString('utf8'))).toMatchObject({
      sampleCount: 0, observedMuteWrites: 2, voices: [{ muted: true }, { muted: true }],
      nativeEvents: [
        { kind: 'mute', voice: 0 }, { kind: 'playing', voice: 0 },
        { kind: 'mute', voice: 1 }, { kind: 'playing', voice: 1 },
      ],
    });
    return;
  }
  const id = await fixture(request), panel = await open(page, id);
  const before = await read(request, id);
  await expect(page.getByTestId('live-audio-meter')).toHaveAttribute('data-ready', 'true', { timeout: 20_000 });
  await panel.locator('select').selectOption('words');
  await panel.getByRole('button', { name: '你好', exact: true }).click();
  await page.evaluate(() => (window as any).__armWarmAuditionCheckpoint());
  await panel.getByRole('button', { name: '试听 3.00–3.50 秒', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__warmResumeObservation.samples.length), { intervals: [10, 20, 30] }).toBeGreaterThan(0);
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '播放');
  const outcome = await page.evaluate(() => {
    const qa = window as any, source = qa.__warmResumeObservation;
    return { injected: source.injected, events: qa.__cutvokeNativeStartupEvidence().events,
      muted: source.initialMuted, samples: source.samples, nativeEvents: source.nativeEvents,
      observedMuteWrites: source.observedMuteWrites(), paused: source.voices.every((v: HTMLAudioElement) => v.paused),
      cursors: source.voices.map((v: HTMLAudioElement) => v.currentTime) };
  });
  try {
    await testInfo.attach('warm-audition-observation', { body: JSON.stringify(outcome), contentType: 'application/json' });
  } catch { /* A diagnostic attachment must not change the test result. */ }
  expect(outcome.injected).toBe(1);
  expect(outcome.muted).toEqual([true, true, true, true, true, true]);
  expect(outcome.events.filter((e: any) => e.reason === 'resume-drift-retry')).toHaveLength(1);
  expect(outcome.events.filter((e: any) => e.reason === 'committed')).toHaveLength(1);
  expect(outcome.samples.some((s: any) => s.time >= 3 && s.time < 3.5 && s.rms > 0)).toBe(true);
  expect(outcome.samples[0].cursor.every((t: number) => t >= 3 && t < 3.14)).toBe(true);
  expect(outcome.paused).toBe(true);
  expect(outcome.cursors.every((t: number) => Math.abs(t - 3.5) < .1)).toBe(true);
  expect((await read(request, id)).revision).toBe(before.revision);
  } finally {
    page.off('console', retainCheckpoint);
  }
});
}

test('locked downstream track blocks transcript preview and deletion', async ({ page, request }) => {
  const id = await fixture(request); await apply(request, id, 'track.update', { trackId: 'audio', locked: true });
  const before = await read(request, id); const panel = await open(page, id);
  await panel.getByRole('checkbox').first().check();
  await expect(reviewButton(page)).toBeDisabled(); await expect(panel).toContainText('所选范围会影响锁定轨道');
  expect((await read(request, id)).sequence).toEqual(before.sequence);
});

test('late read-only trial is discarded after revision changes', async ({ page, request }) => {
  const id = await fixture(request); const panel = await open(page, id); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); let received!: () => void; const ready = new Promise<void>(resolve => { received = resolve; });
  await page.route(`**${path(id)}/commands`, async route => {
    if (route.request().postDataJSON().dryRun) { const response = await route.fetch(); received(); await gate; await route.fulfill({ response }); }
    else await route.continue();
  });
  await panel.getByRole('checkbox').first().check(); await reviewButton(page).click(); await ready;
  await apply(request, id, 'caption.add', { captionId: 'new', text: '并发更新', start: r(4), end: r(5) });
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.locator('.cv-caption-row__text').filter({ hasText: '并发更新' })).toBeVisible();
  release(); await expect(reviewButton(page)).toBeEnabled();
  await expect(confirmButton(page)).toHaveCount(0); await expect(panel).toContainText('工程或选择已变化');
});

test('revision conflict during confirmed transcript deletion is never retried', async ({ page, request }) => {
  const id = await fixture(request); const panel = await open(page, id); const before = await read(request, id); let attempts = 0;
  await page.route(`**${path(id)}/commands`, async route => {
    const body = route.request().postDataJSON();
    if (body.type === 'transcript.delete' && !body.dryRun) { attempts++;
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'REVISION_CONFLICT', message: 'Concurrent edit', retryable: true } }) });
    } else await route.continue();
  });
  await panel.getByRole('checkbox').first().check(); await reviewButton(page).click(); await confirmButton(page).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.getByRole('alertdialog').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(confirmButton(page)).toHaveCount(0); expect(attempts).toBe(1);
  expect((await read(request, id)).sequence).toEqual(before.sequence);
});

test('transcript preview waits for pending caption saves and rejects changed selected timing', async ({ page, request }) => {
  const id = await fixture(request); const panel = await open(page, id);
  await panel.getByRole('checkbox').first().check();
  await page.getByRole('button', { name: '选择字幕 a', exact: true }).click();
  let release!: () => void, received!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { received = resolve; });
  let trials = 0;
  await page.route(`**${path(id)}/commands`, async route => {
    const body = route.request().postDataJSON();
    if (body.type === 'caption.update') { received(); await gate; await route.continue(); }
    else { if (body.dryRun) trials++; await route.continue(); }
  });
  await page.getByRole('textbox', { name: '编辑字幕文字' }).fill('正在保存的新句子');
  await ready;
  await reviewButton(page).click();
  expect(trials).toBe(0);
  release();
  await expect.poll(async () => (await read(request, id)).sequence.captions.find((caption: any) => caption.id === 'a')?.text).toBe('正在保存的新句子');
  await expect(reviewButton(page)).toBeDisabled();
  await expect(confirmButton(page)).toHaveCount(0);
  expect(trials).toBe(0);
});

test('a lease acquired after trial blocks confirmed transcript deletion', async ({ page, request }) => {
  const id = await fixture(request); const panel = await open(page, id); const before = await read(request, id);
  await panel.getByRole('checkbox').first().check(); await reviewButton(page).click(); await expect(confirmButton(page)).toBeVisible();
  const response = await request.post(`${path(id)}/edit-lock`, { data: { owner: 'synthetic-agent', ttlSeconds: 30 } });
  expect(response.ok()).toBeTruthy(); const lease = (await response.json()).lease;
  try {
    await expect(confirmButton(page)).toBeDisabled({ timeout: 10_000 });
    expect((await read(request, id)).sequence).toEqual(before.sequence);
  } finally {
    expect((await request.post(`${path(id)}/edit-lock/release`, { data: { leaseId: lease.leaseId } })).ok()).toBeTruthy();
  }
});

for (const checkpointAfterClose of [false, true]) {
test(checkpointAfterClose ? 'loop audition checkpoint retains missing running evidence before page closure'
  : 'audition ignores prior loop bounds and stops detached audio synchronously when hidden', async ({ page, request }, testInfo) => {
  const checkpointPrefix = 'cutvoke-test-loop-hidden-audition-v1:';
  let checkpoints = 0;
  const retainCheckpoint = (message: { text(): string }) => {
    const value = message.text();
    if (checkpoints >= 4 || value.length > 65536 || !value.startsWith(checkpointPrefix)) return;
    void testInfo.attach(`audition-loop-hidden-checkpoint-${++checkpoints}`, {
      body: value.slice(checkpointPrefix.length), contentType: 'application/json',
    }).catch(() => { /* Preserve the original assertion or timeout. */ });
  };
  page.on('console', retainCheckpoint);
  try {
  await page.addInitScript(({ prefix, checkpointDelay }) => {
    (window as any).__cutvokeNativeStartupDiagnostics = true;
    const captured: HTMLAudioElement[] = []; (window as any).__transcriptAudio = captured;
    // Bounded numeric/event-only evidence: never record source URLs or project paths.
    const began = performance.now();
    const events: object[] = []; let dropped = 0;
    const critical: object[] = []; let criticalDropped = 0;
    const record = (kind: string, value: object) => {
      // Keep the initial startup evidence even if transport ticks flood the tail.
      if (events.length === 240) { events.splice(120, 1); dropped++; }
      const sample = { ms: performance.now() - began, kind, ...value };
      events.push(sample);
      // Keep actual media transitions separate from per-frame transport/pause noise.
      if (kind !== 'transport' && kind !== 'timeupdate' &&
          (kind !== 'pause-call' || (value as { paused?: boolean }).paused === false)) {
        if (critical.length === 160) { critical.splice(80, 1); criticalDropped++; }
        critical.push(sample);
      }
    };
    (window as any).__auditionEvidence = () => ({ events, dropped, critical, criticalDropped });
    const Original = window.Audio;
    window.Audio = new Proxy(Original, { construct(target, args) {
      const audio = Reflect.construct(target, args) as HTMLAudioElement;
      const voice = captured.length;
      const state = () => ({ voice, time: audio.currentTime, paused: audio.paused,
        muted: audio.muted, seeking: audio.seeking, readyState: audio.readyState,
        networkState: audio.networkState, errorCode: audio.error?.code ?? null });
      for (const kind of ['play', 'playing', 'pause', 'seeking', 'seeked', 'waiting', 'stalled', 'timeupdate', 'ended', 'error', 'loadeddata', 'canplay']) {
        audio.addEventListener(kind, () => record(kind, state()));
      }
      const pause = audio.pause.bind(audio), play = audio.play.bind(audio);
      audio.play = () => { record('play-call', state()); return play(); };
      audio.pause = () => { record('pause-call', state()); pause(); };
      captured.push(audio); return audio;
    } });
    (window as any).__auditionHistory = [];
    type Phase = 'await-first-running' | 'await-range-end' | 'await-hidden-stop' | 'hidden-fired';
    let phase: Phase | undefined;
    let checkpointTimer = 0;
    const emitCheckpoint = (reason: 'phase-waiting' | 'hidden-fired') => {
      try {
        const history = (window as any).__auditionHistory;
        let startup;
        try { startup = (window as any).__cutvokeNativeStartupEvidence?.(); } catch { /* Optional native evidence must not discard the checkpoint. */ }
        type Sample = { time: number; playing: boolean; audioRunning: boolean };
        const sample = ({ time, playing, audioRunning }: Sample) => ({ time, playing, audioRunning });
        const windowSamples = history.filter((entry: Sample) => entry.playing && entry.time >= 3 && entry.time < 3.5);
        console.debug(prefix + JSON.stringify({
          phase, reason, sampleCount: history.length, dropped, criticalDropped,
          history: history.slice(-24).map(sample),
          wordWindow: {
            playingCount: windowSamples.length,
            audioRunningCount: windowSamples.filter((entry: Sample) => entry.audioRunning).length,
            samples: (windowSamples.length <= 16 ? windowSamples
              : [...windowSamples.slice(0, 8), ...windowSamples.slice(-8)]).map(sample),
          },
          critical: critical.slice(-32), startup: startup?.events?.slice(-12),
          voices: captured.slice(0, 8).map(voice => ({
            time: voice.currentTime, paused: voice.paused, muted: voice.muted,
            seeking: voice.seeking, readyState: voice.readyState,
          })),
        }));
      } catch { /* Diagnostic evidence must not affect transport or predicates. */ }
    };
    (window as any).__loopHiddenEvidencePhase = (next: Phase) => {
      window.clearTimeout(checkpointTimer);
      phase = next;
      if (next === 'hidden-fired') emitCheckpoint('hidden-fired');
      else checkpointTimer = window.setTimeout(() => emitCheckpoint('phase-waiting'), checkpointDelay);
    };
    window.addEventListener('cutvoke:transport-clock', event => {
      const detail = (event as CustomEvent).detail;
      const history = (window as any).__auditionHistory;
      history.push({ ...detail, audioRunning: captured.some(audio => !audio.paused) });
      record('transport', { time: detail.time, playing: detail.playing });
    });
  }, { prefix: checkpointPrefix, checkpointDelay: checkpointAfterClose ? 50 : 3000 });
  if (checkpointAfterClose) {
    // Exercise the same fallback timer and runner attachment with no qualifying
    // native-audio sample, then prove the evidence survives losing the page.
    await page.goto('data:text/html,<title>Loop audition checkpoint fixture</title>');
    await page.evaluate(() => {
      (window as any).__loopHiddenEvidencePhase('await-first-running');
      for (const [time, playing] of [[3.1, true], [3.5, false]] as const) {
        window.dispatchEvent(new CustomEvent('cutvoke:transport-clock', { detail: { time, playing } }));
      }
    });
    const retained = () => testInfo.attachments.find(item => item.name === 'audition-loop-hidden-checkpoint-1')?.body;
    await expect.poll(() => Boolean(retained())).toBe(true);
    await page.close();
    await expect(page.evaluate(() => document.visibilityState)).rejects.toThrow(/closed/i);
    expect(JSON.parse(retained()!.toString('utf8'))).toMatchObject({
      phase: 'await-first-running', reason: 'phase-waiting', sampleCount: 2, voices: [],
      wordWindow: { playingCount: 1, audioRunningCount: 0,
        samples: [{ time: 3.1, playing: true, audioRunning: false }] },
      history: [{ time: 3.1, playing: true, audioRunning: false },
        { time: 3.5, playing: false, audioRunning: false }],
    });
    return;
  }
  const id = await fixture(request); const panel = await open(page, id);
  await expect(page.getByTestId('live-audio-meter')).toHaveAttribute('data-ready', 'true', { timeout: 20_000 });
  await panel.locator('select').selectOption('words'); await panel.getByRole('button', { name: '你好', exact: true }).click();
  await page.getByRole('button', { name: '设循环入点', exact: true }).click();
  await page.getByRole('button', { name: '下一帧', exact: true }).click();
  await page.getByRole('button', { name: '设循环出点', exact: true }).click();
  await page.getByRole('button', { name: '循环播放区间', exact: true }).click();
  await expect(page.getByRole('button', { name: '循环播放区间', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(() => (window as any).__loopHiddenEvidencePhase('await-first-running'));
  await panel.getByRole('button', { name: '试听 3.00–3.50 秒', exact: true }).click();
  await expect(page.getByRole('button', { name: '循环播放区间', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => page.evaluate(() => (window as any).__auditionHistory.some((sample: any) =>
    sample.playing && sample.audioRunning && sample.time >= 3 && sample.time < 3.5))).toBe(true);
  await page.evaluate(() => (window as any).__loopHiddenEvidencePhase('await-range-end'));
  await expect.poll(() => page.evaluate(() => (window as any).__auditionHistory.at(-1)?.time)).toBe(3.5);
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '播放');
  await expect(page.locator('.player-controls__time')).toContainText('0:03.500');
  await expect.poll(() => page.evaluate(() => (window as any).__transcriptAudio.every((audio: HTMLAudioElement) => audio.paused))).toBe(true);
  const lastRunningTime = await page.evaluate(() => Math.max(...(window as any).__auditionHistory
    .filter((sample: any) => sample.playing && sample.time >= 3).map((sample: any) => sample.time)));
  expect(lastRunningTime).toBeLessThan(3.58);
  // Dispatch while visible, with the standard hidden predicate, so this proves
  // synchronous voice pausing during active audio, without an automation round
  // trip racing a short audition's completion.
  await page.evaluate(() => {
    (window as any).__loopHiddenEvidencePhase('await-hidden-stop');
    (window as any).__hiddenStopVerified = new Promise<boolean>(resolve => {
      const hideWhileRunning = (event: Event) => {
        const sample = (event as CustomEvent).detail;
        const audio = (window as any).__transcriptAudio as HTMLAudioElement[];
        if (!sample.playing || sample.time < 1.1 || sample.time >= 1.8 || !audio.some(element => !element.paused)) return;
        window.removeEventListener('cutvoke:transport-clock', hideWhileRunning);
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
        resolve(audio.every(element => element.paused));
        try { (window as any).__loopHiddenEvidencePhase('hidden-fired'); } catch { /* Keep the original assertion independent. */ }
      };
      window.addEventListener('cutvoke:transport-clock', hideWhileRunning);
    });
  });
  await panel.locator('.transcript-editor__sentence').first().getByRole('button', { name: '试听', exact: true }).click();
  const pausedImmediately = await page.evaluate(() => (window as any).__hiddenStopVerified);
  expect(pausedImmediately).toBe(true);
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '播放');
  } catch (error) {
    try {
      const evidence = await page.evaluate(() => {
        const history = (window as any).__auditionHistory ?? [];
        const retained = history.length <= 240 ? history : [...history.slice(0, 120), ...history.slice(-120)];
        return ({
        ...((window as any).__auditionEvidence?.() ?? {}),
        history: retained.map((sample: { time: number; playing: boolean; end?: number; audioRunning: boolean }) => ({
          time: sample.time, playing: sample.playing, end: sample.end, audioRunning: sample.audioRunning,
        })),
        historyDropped: history.length - retained.length,
        voices: ((window as any).__transcriptAudio ?? []).slice(0, 16).map((audio: HTMLAudioElement, voice: number) => ({
          voice, time: audio.currentTime, paused: audio.paused, seeking: audio.seeking,
          readyState: audio.readyState, errorCode: audio.error?.code ?? null,
        })),
      });
      });
      await testInfo.attach('audition-loop-hidden-media-timeline', {
        body: JSON.stringify(evidence, null, 2), contentType: 'application/json',
      });
    } catch { /* Preserve the original assertion/page failure. */ }
    throw error;
  } finally {
    page.off('console', retainCheckpoint);
  }
});
}

test('obsolete transcript trial cannot block or clear a newer trial after sequence switch', async ({ page, request }) => {
  const id = await fixture(request); const initial = await read(request, id);
  await apply(request, id, 'sequence.add', { sequenceId: 'second' });
  await apply(request, id, 'caption.add', { captionId: 'second-caption', text: '第二序列', start: r(1), end: r(2) });
  await apply(request, id, 'sequence.switch', { sequenceId: initial.sequence.id });
  const panel = await open(page, id);
  let count = 0;
  const releases: Array<() => void> = [], arrivals: Array<Promise<void>> = [];
  const ready: Array<() => void> = [];
  for (let i = 0; i < 2; i++) arrivals.push(new Promise<void>(resolve => { ready[i] = resolve; }));
  await page.route(`**${path(id)}/commands`, async route => {
    if (!route.request().postDataJSON().dryRun) return route.continue();
    const index = count++; const response = await route.fetch();
    const gate = new Promise<void>(resolve => { releases[index] = resolve; }); ready[index]();
    await gate; await route.fulfill({ response });
  });
  await panel.getByRole('checkbox').first().check(); await reviewButton(page).click(); await arrivals[0];
  await apply(request, id, 'sequence.switch', { sequenceId: 'second' });
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(panel.locator('.transcript-editor__sentence').filter({ hasText: '第二序列' })).toBeVisible();
  await expect(panel.locator('.transcript-editor__sentence')).toHaveCount(1);
  await expect(panel.getByRole('checkbox')).toBeEnabled();
  await panel.getByRole('checkbox').check(); await reviewButton(page).click(); await arrivals[1];
  const obsoleteDelivered = page.waitForResponse(response => response.url().endsWith(`${path(id)}/commands`) &&
    response.request().postDataJSON()?.payload?.captionIds?.includes('a'));
  releases[0]();
  // Wait for the obsolete response to reach the browser before checking ownership.
  await obsoleteDelivered;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await expect(reviewButton(page)).toBeDisabled(); await expect(confirmButton(page)).toHaveCount(0);
  await expect(panel).not.toContainText('工程或选择已变化');
  releases[1]();
  await expect(confirmButton(page)).toBeVisible();
});

test('a user keyboard seek within an audition cancels native audio before its boundary', async ({ page, request }, testInfo) => {
  // Cache bounded, numeric evidence in the runner before the global test timeout.
  // A page evaluation in catch may be unavailable after Playwright cancels the test.
  const evidencePrefix = 'cutvoke-test-keyboard-evidence:';
  let retainedEvidence: string | undefined;
  let snapshots = 0;
  const retainEvidence = (message: { text(): string }) => {
    const text = message.text();
    if (text.startsWith(evidencePrefix) && text.length <= 262144 && snapshots < 2) {
      retainedEvidence = text.slice(evidencePrefix.length);
      // Persist before the test deadline, not only from its cancelled catch block.
      void testInfo.attach(`audition-keyboard-checkpoint-${++snapshots}`, {
        body: retainedEvidence, contentType: 'application/json',
      }).catch(() => { /* Diagnostics must not replace the test failure. */ });
    }
  };
  page.on('console', retainEvidence);
  try {
  await page.addInitScript(() => {
    (window as any).__cutvokeNativeStartupDiagnostics = true;
    const elements: HTMLAudioElement[] = []; (window as any).__transcriptAudio = elements;
    window.Audio = new Proxy(window.Audio, { construct(target, args) { const audio = Reflect.construct(target, args); elements.push(audio); return audio; } });
    (window as any).__transport = [];
    window.addEventListener('cutvoke:transport-clock', event => (window as any).__transport.push((event as CustomEvent).detail));
  });
  const id = await fixture(request); const panel = await open(page, id);
  await expect(page.getByTestId('live-audio-meter')).toHaveAttribute('data-ready', 'true', { timeout: 20_000 });
  await page.evaluate(() => {
    const samples: object[] = []; let dropped = 0;
    (window as any).__keyboardEvidence = () => {
      // Optional diagnostic reads must not interrupt transport listeners or the
      // original predicate, including when a getter/snapshot itself throws.
      let startup;
      try { startup = (window as any).__cutvokeNativeStartupEvidence?.(); } catch { /* Best effort. */ }
      return { samples, dropped, startup };
    };
    // At most two emissions: the first observed playback stop, and one fallback.
    // This does not participate in the keyboard predicate, promise or timeout.
    const emitEvidence = () => {
      try { console.debug('cutvoke-test-keyboard-evidence:' + JSON.stringify((window as any).__keyboardEvidence())); } catch { /* Never interrupt playback/test predicates. */ }
    };
    setTimeout(emitEvidence, 5000);
    let observedPlaying = false, emittedStop = false;
    (window as any).__keyboardSeek = new Promise<number>(resolve => {
      const seekWhileRunning = (event: Event) => {
        const sample = (event as CustomEvent).detail;
        const audio = (window as any).__transcriptAudio as HTMLAudioElement[];
        if (samples.length === 160) { samples.splice(80, 1); dropped++; }
        samples.push({ time: sample.time, playing: sample.playing,
          rulerTime: Number(document.querySelector('.timeline-ruler')?.getAttribute('aria-valuenow')),
          voices: audio.slice(0, 16).map(element => ({ time: element.currentTime, paused: element.paused, readyState: element.readyState })) });
        if (sample.playing) observedPlaying = true;
        if (observedPlaying && !sample.playing && !emittedStop) {
          emittedStop = true; emitEvidence();
        }
        if (!sample.playing || sample.time < 1.1 || sample.time >= 1.8 || !audio.some(element => !element.paused)) return;
        const ruler = document.querySelector<HTMLElement>('.timeline-ruler')!;
        const before = Number(ruler.getAttribute('aria-valuenow'));
        // The transport event precedes the React commit. Keyboard navigation
        // uses the rendered playhead, so wait until that value is in the same
        // audition window rather than assuming it already matches the clock.
        if (!Number.isFinite(before) || before < 1.1 || before >= 1.8) return;
        window.removeEventListener('cutvoke:transport-clock', seekWhileRunning);
        ruler.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        resolve(before + 1 / 15);
      };
      window.addEventListener('cutvoke:transport-clock', seekWhileRunning);
    });
  });
  await panel.locator('.transcript-editor__sentence').first().getByRole('button', { name: '试听', exact: true }).click();
  const expected = await page.evaluate(() => (window as any).__keyboardSeek);
  expect(expected).toBeGreaterThan(1.1); expect(expected).toBeLessThan(1.9);
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '播放');
  await expect.poll(() => page.evaluate(() => (window as any).__transport.at(-1)?.time)).toBeCloseTo(expected, 4);
  await expect.poll(() => page.evaluate(() => (window as any).__transcriptAudio.every((audio: HTMLAudioElement) => audio.paused))).toBe(true);
  } catch (error) {
    try {
      // Prefer a fresh snapshot when possible, but never discard the runner cache.
      let evidence = retainedEvidence;
      try {
        const current = await page.evaluate(() => (window as any).__keyboardEvidence?.());
        if (current) evidence = JSON.stringify(current);
      } catch { /* The original global timeout may already have closed the page. */ }
      if (evidence) await testInfo.attach('audition-keyboard-timeline', { body: evidence, contentType: 'application/json' });
    } catch { /* Keep the original failure when the page cannot respond. */ }
    throw error;
  } finally {
    page.off('console', retainEvidence);
  }
});

for (const cancellation of ['pause', 'seek'] as const) {
  test(`native startup held after real play settles cannot revive audio after ${cancellation}`, async ({ page, request }) => {
    await page.addInitScript(() => {
      const audio: HTMLAudioElement[] = [];
      (window as any).__heldStartupAudio = audio;
      (window as any).__requestedStartupCount = 0;
      (window as any).__heldStartupCount = 0;
      (window as any).__releasedStartupCount = 0;
      const gate = new Promise<void>(resolve => { (window as any).__releaseStartup = resolve; });
      window.Audio = new Proxy(window.Audio, { construct(target, args) {
        const element = Reflect.construct(target, args) as HTMLAudioElement;
        const play = element.play.bind(element);
        element.play = async () => {
          (window as any).__requestedStartupCount++;
          await play(); // Actual media playback; only its acknowledgement is delayed.
          (window as any).__heldStartupCount++;
          await gate;
          (window as any).__releasedStartupCount++;
        };
        audio.push(element); return element;
      } });
    });
    const id = await fixture(request); const panel = await open(page, id);
    await expect(page.getByTestId('live-audio-meter')).toHaveAttribute('data-ready', 'true', { timeout: 20_000 });
    await panel.locator('.transcript-editor__sentence').first().getByRole('button', { name: '试听', exact: true }).click();
    await expect.poll(() => page.evaluate(() => {
      const w = window as any;
      return w.__requestedStartupCount > 0 && w.__heldStartupCount === w.__requestedStartupCount;
    }), { intervals: [10, 20] }).toBe(true);
    const cancelButton = cancellation === 'pause' ? page.locator('.player__play')
      : panel.locator('.transcript-editor__sentence').filter({ hasText: '你好世界' }).getByRole('button', { name: '定位', exact: true });
    // Check pending and dispatch cancellation in ONE browser task. The 2s
    // timeout cannot interleave between this evidence and the actual action.
    const pending = await cancelButton.evaluate(button => {
      const w = window as any, audio = w.__heldStartupAudio as HTMLAudioElement[];
      const snapshot = { requested: w.__requestedStartupCount, held: w.__heldStartupCount,
        released: w.__releasedStartupCount, pending: audio.some(e => !e.paused && e.muted),
        safe: audio.every(e => e.paused || e.muted), playing: document.querySelector('.player__play')?.getAttribute('aria-label') };
      if (!snapshot.pending || !snapshot.safe || snapshot.playing !== '暂停' || snapshot.requested <= 0 ||
        snapshot.held !== snapshot.requested || snapshot.released !== 0) throw new Error(`startup no longer pending: ${JSON.stringify(snapshot)}`);
      (button as HTMLElement).click();
      return snapshot;
    });
    expect(pending.held).toBeGreaterThan(0);
    await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '播放');
    if (cancellation === 'seek') await expect(page.locator('.timeline-ruler')).toHaveAttribute('aria-valuenow', '3');
    await page.evaluate(() => (window as any).__releaseStartup());
    await expect.poll(() => page.evaluate(() => ({ requested: (window as any).__requestedStartupCount,
      held: (window as any).__heldStartupCount, released: (window as any).__releasedStartupCount })))
      .toEqual({ requested: pending.requested, held: pending.held, released: pending.held });
    await expect.poll(() => page.evaluate(() => (window as any).__heldStartupAudio.every((element: HTMLAudioElement) => element.paused))).toBe(true);
    // Check later render turns after ALL held acknowledgements settle.
    const stable = await page.evaluate(async () => {
      const samples = [];
      for (let i = 0; i < 8; i++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const w = window as any;
        samples.push({ requested: w.__requestedStartupCount, held: w.__heldStartupCount, released: w.__releasedStartupCount,
          paused: (w.__heldStartupAudio as HTMLAudioElement[]).every(e => e.paused),
          label: document.querySelector('.player__play')?.getAttribute('aria-label'),
          time: Number(document.querySelector('.timeline-ruler')?.getAttribute('aria-valuenow')) });
      }
      return samples;
    });
    for (const sample of stable) {
      expect(sample).toMatchObject({ requested: pending.requested, held: pending.held, released: pending.held, paused: true, label: '播放' });
      if (cancellation === 'seek') expect(sample.time).toBe(3);
    }
  });
}


test('native audio survives video to image to video recovery without a new seek or source', async ({ page, request }) => {
  await page.addInitScript(() => {
    const audios: HTMLAudioElement[] = [];
    (window as any).__roundtripAudios = audios;
    const Original = window.Audio;
    window.Audio = new Proxy(Original, { construct(target, args) {
      const audio = Reflect.construct(target, args) as HTMLAudioElement;
      audios.push(audio); return audio;
    } });
    (window as any).__roundtripClock = null;
    window.addEventListener('cutvoke:transport-clock', event => {
      (window as any).__roundtripClock = (event as CustomEvent).detail;
    });
  });
  const id = await fixture(request, 12);
  const persisted = await read(request, id);
  const audioSource = persisted.sequence.tracks.find((t: any) => t.id === 'audio').clips[0].assetRef.sourcePath as string;
  await open(page, id);
  // Directory-backed projects import assets under content-hash filenames.
  // Identify this exact persisted source, not the original library basename.
  await page.evaluate(source => { (window as any).__roundtripSource = source; }, audioSource);
  const video = page.locator('video.player__video');
  const meter = page.getByTestId('live-audio-meter');
  await expect(meter).toHaveAttribute('data-ready', 'true', { timeout: 20_000 });
  await expect.poll(() => video.evaluate(v => (v as HTMLVideoElement).readyState)).toBeGreaterThan(1);
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__roundtripAudios.some((a: HTMLAudioElement) =>
    a.src && new URL(a.src).searchParams.get('path') === (window as any).__roundtripSource && !a.paused && !a.muted && a.currentTime > .1))).toBe(true);
  // Inject only the decoder failure signal. Audio elements, AudioContext,
  // React mode transitions and the subsequent visual edit remain real.
  await video.evaluate(v => {
    (window as any).__roundtripVoice = (window as any).__roundtripAudios.find((a: HTMLAudioElement) => a.src && new URL(a.src).searchParams.get('path') === (window as any).__roundtripSource);
    Object.defineProperty(v, 'error', { configurable: true, value: { code: 3, message: 'controlled decoder failure' } });
    v.dispatchEvent(new Event('error'));
  });
  await expect(video).toHaveCount(0);
  await expect(page.locator('.player__play')).toHaveAttribute('aria-label', '暂停');
  await expect.poll(() => page.evaluate(() => {
    const a = (window as any).__roundtripVoice as HTMLAudioElement;
    return !a.paused && !a.muted;
  })).toBe(true);
  const imageCursor = await page.evaluate(() => (window as any).__roundtripVoice.currentTime as number);
  const before = await read(request, id);
  // Only a visual effect changes. No transport command, source, audio mapping,
  // project identity or explicit seek changes across this recovery.
  await apply(request, id, 'effect.add', { clipId: 'video-clip', effectId: 'cutvoke.fx.vibrance', params: { intensity: .25 } });
  await expect(video).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => {
    const a = (window as any).__roundtripVoice as HTMLAudioElement;
    const clock = (window as any).__roundtripClock;
    return !a.paused && !a.muted && clock?.playing && clock.time > 0;
  })).toBe(true);
  await expect.poll(() => page.evaluate(() => Number(document.querySelector('[data-testid="live-audio-meter"]')?.getAttribute('data-rms')))).toBeGreaterThan(.001);
  const resumed = await page.evaluate(() => ({ time: (window as any).__roundtripVoice.currentTime as number,
    transport: (window as any).__roundtripClock.time as number }));
  expect(resumed.time).toBeGreaterThanOrEqual(imageCursor - .15);
  await expect.poll(() => page.evaluate(() => (window as any).__roundtripVoice.currentTime as number)).toBeGreaterThan(resumed.time + .1);
  await expect.poll(() => page.evaluate(() => (window as any).__roundtripClock.time as number)).toBeGreaterThan(resumed.transport + .1);
  const samples = await page.evaluate(async () => {
    const result: boolean[] = [];
    for (let i = 0; i < 8; i++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const a = (window as any).__roundtripVoice as HTMLAudioElement;
      result.push(!a.paused && !a.muted && (window as any).__roundtripClock.playing);
    }
    return result;
  });
  expect(samples).toEqual(Array(8).fill(true));
  expect((await read(request, id)).sequence.tracks.find((t: any) => t.id === 'audio')).toEqual(before.sequence.tracks.find((t: any) => t.id === 'audio'));
  await page.getByRole('button', { name: '暂停', exact: true }).click();
});
