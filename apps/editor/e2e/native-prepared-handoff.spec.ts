import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";

const duration = 5;
const frameRate = 15;
const videoSelector = "video.player__video";
const faultPath = "/__test_native_prepared_handoff__/missing.mp4";

async function fixture(request: APIRequestContext) {
  const id = "prepared-handoff-" + crypto.randomUUID(), endpoint = "/api/v1/projects/" + id;
  const created = await request.post("/api/v1/projects", { data: { projectId: id, name: id, width: 160, height: 90, fps: frameRate } });
  expect(created.ok(), await created.text()).toBeTruthy();
  // Red at time zero, green everywhere after the selected in-play position.
  // The decoder must not reveal its first (red) frame at the advancing audio clock.
  const media = test.info().outputPath("handoff-colors.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=red:s=160x90:r=15:d=1",
    "-f", "lavfi", "-i", "color=c=green:s=160x90:r=15:d=4",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-threads", "2", "-pix_fmt", "yuv420p", "-c:a", "aac", media]);
  const uploaded = await request.post("/api/v1/assets?name=handoff-colors.mp4&projectId=" + id, {
    headers: { "Content-Type": "application/octet-stream" }, data: readFileSync(media),
  });
  expect(uploaded.ok(), await uploaded.text()).toBeTruthy();
  const asset = await uploaded.json();
  async function command(type: string, payload: object) {
    const project = await (await request.get(endpoint)).json();
    const response = await request.post(endpoint + "/commands", { data: {
      type, payload, commandId: crypto.randomUUID(), expectedRevision: project.revision,
    } });
    expect(response.ok(), await response.text()).toBeTruthy();
  }
  await command("clip.insert", { clipId: "shot", trackId: "video", createTrackKind: "video", sourcePath: asset.path, assetId: asset.assetId,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: duration, den: 1 } });
  // Force a composed preview instead of the source-media shortcut.
  await command("caption.add", { captionId: "caption", text: "handoff test", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } });
  return { id, endpoint, revision: (await (await request.get(endpoint)).json()).revision };
}

type Clock = { time: number; playing: boolean; end: number };
type Frame = { id: number; prepared: boolean; mediaTime: number; ready: number; paused: boolean; seeking: boolean;
  visible: boolean; hold: boolean; pixel: number[]; clock: Clock | null };
type Phase = { name: string; id: number | null; prepared: boolean; time: number; playing: boolean; audioActive: boolean; nativeReady: boolean };
type Reset = { reason: string; playing: boolean; nativeReady: boolean; scrubbing: boolean; playhead: number };
type Stop = { reason: string; observedTime: number };
type Evidence = { latestClock: Clock | null; frames: Frame[]; phases: Phase[]; resets: Reset[]; stops: Stop[];
  startup: { events: Array<{ reason: string }> } | null; faults: Array<{ trusted: boolean; code?: number }>; voiceState: Array<{ paused: boolean; muted: boolean }> };

async function observe(page: Page) {
  await page.addInitScript(({ selector, faultPath }) => {
    const w = window as any;
    w.__cutvokeNativeStartupDiagnostics = true;
    w.__cutvokeAudioClockResetEvidence = true;
    w.__cutvokePreviewStopEvidence = true;
    const ids = new WeakMap<HTMLVideoElement, number>();
    let serial = 0;
    const id = (v: HTMLVideoElement) => {
      if (!ids.has(v)) ids.set(v, ++serial);
      return ids.get(v)!;
    };
    const prepared = (v: HTMLVideoElement | null) => !!v?.dataset.previewSource?.includes("/preview-jobs/");
    const active = () => document.querySelector<HTMLVideoElement>(selector);
    const hold = () => document.querySelector<HTMLCanvasElement>(".player__continuity-frame")?.style.visibility === "visible";
    const frames: Frame[] = [], phases: Phase[] = [], resets: Reset[] = [], stops: Stop[] = [];
    const faults: Evidence["faults"] = [];
    let latestClock: Clock | null = null;
    // Only test-local, bounded evidence. No observer affects product decisions.
    const push = <T,>(items: T[], sample: T) => { if (items.length < 1024) items.push(sample); };
    window.addEventListener("cutvoke:transport-clock", e => { latestClock = (e as CustomEvent<Clock>).detail; });
    window.addEventListener("cutvoke:audio-clock-reset", e => push(resets, (e as CustomEvent<Reset>).detail));
    window.addEventListener("cutvoke:preview-stop", e => push(stops, (e as CustomEvent<Stop>).detail));
    w.__cutvokeNativeSeekEvidence = {
      phase(name: string, video: HTMLVideoElement | null, detail: { playing: boolean; audioActive: boolean; nativeAudioReady: boolean }) {
        push(phases, { name, id: video ? id(video) : null, prepared: prepared(video), time: video?.currentTime ?? 0,
          playing: detail.playing, audioActive: detail.audioActive, nativeReady: detail.nativeAudioReady });
      },
    };
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d")!;
    let watched: HTMLVideoElement | null = null, callback = 0, generation = 0;
    const watch = () => {
      const video = active();
      if (video === watched) return;
      if (watched && callback) watched.cancelVideoFrameCallback(callback);
      watched = video; generation++;
      const current = generation;
      if (!video) return;
      const frame = (_: number, metadata: VideoFrameCallbackMetadata) => {
        if (current !== generation || video !== active()) return;
        let pixel: number[] = [];
        try { ctx.drawImage(video, 0, 0, 1, 1); pixel = [...ctx.getImageData(0, 0, 1, 1).data]; } catch {}
        if (video.currentSrc) push(frames, { id: id(video), prepared: prepared(video), mediaTime: metadata.mediaTime,
          ready: video.readyState, paused: video.paused, seeking: video.seeking,
          visible: !video.hidden && video.style.visibility === "visible", hold: hold(), pixel, clock: latestClock });
        callback = video.requestVideoFrameCallback(frame);
      };
      callback = video.requestVideoFrameCallback(frame);
    };
    const start = () => { new MutationObserver(watch).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] }); watch(); };
    if (document.documentElement) start(); else window.addEventListener("DOMContentLoaded", start, { once: true });
    const voices: HTMLAudioElement[] = [];
    window.Audio = new Proxy(window.Audio, { construct(target, args) {
      const voice = Reflect.construct(target, args) as HTMLAudioElement;
      voices.push(voice); return voice;
    } });
    // Force a real HTTP media failure, rather than dispatching a synthetic error.
    w.__handoffFailVoice = () => {
      const voice = voices.find(v => !v.paused && !v.muted && v.currentTime > .1);
      if (!voice) return false;
      voice.addEventListener("error", e => push(faults, { trusted: e.isTrusted, code: voice.error?.code }), { once: true });
      voice.src = faultPath; voice.load(); return true;
    };
    // Stress a real decoder which has already reached EOF before the audio clock.
    w.__handoffEarlyEof = () => document.addEventListener("loadedmetadata", e => {
      const video = e.target;
      if (video instanceof HTMLVideoElement && video === active() && prepared(video)) video.currentTime = video.duration;
    }, true);
    w.__preparedHandoffEvidence = (): Evidence => ({ latestClock, frames, phases, resets, stops, faults,
      startup: w.__cutvokeNativeStartupEvidence?.() ?? null,
      voiceState: voices.map(v => ({ paused: v.paused, muted: v.muted })) });
  }, { selector: videoSelector, faultPath });
}

const read = (page: Page): Promise<Evidence> => page.evaluate(() => (window as any).__preparedHandoffEvidence());
const green = (pixel: number[]) => pixel[1] > 80 && pixel[0] < 30;
const nativeReveals = (e: Evidence) => e.phases.filter(p => p.prepared && p.name === "presented" && p.playing && p.audioActive && p.nativeReady);

async function snapshot(page: Page) {
  return page.evaluate(selector => {
    const video = document.querySelector<HTMLVideoElement>(selector);
    const continuity = document.querySelector<HTMLCanvasElement>(".player__continuity-frame");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d")!;
    const pixel = (element: HTMLVideoElement | HTMLCanvasElement | null) => {
      if (!element) return [];
      try { ctx.drawImage(element, 0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; } catch { return []; }
    };
    return { time: video?.currentTime, ready: video?.readyState ?? 0, paused: video?.paused, ended: video?.ended,
      seeking: video?.seeking, muted: video?.muted, prepared: !!video?.dataset.previewSource?.includes("/preview-jobs/"),
      hold: continuity?.style.visibility === "visible", holdPixel: pixel(continuity), videoPixel: pixel(video),
      busy: document.querySelector(".player__canvas-frame")?.getAttribute("aria-busy"),
      ruler: Number(document.querySelector('[aria-label="时间线播放头"]')?.getAttribute("aria-valuenow")) };
  }, videoSelector);
}

async function gatePrepared(page: Page, projectId: string, holdMedia: boolean) {
  let releaseJob!: () => void, releaseMedia!: () => void;
  const jobGate = new Promise<void>(resolve => { releaseJob = resolve; });
  const mediaGate = new Promise<void>(resolve => { releaseMedia = resolve; });
  let heldJobs = 0, deliveredJobs = 0, mediaRequests = 0, faultRequests = 0;
  // Hold only delivery of real completed server jobs; no mocked job status or preview.
  const job = async (route: Route) => {
    const response = await route.fetch();
    const result = await response.json().catch(() => null);
    if (result?.state === "completed") { heldJobs++; await jobGate; deliveredJobs++; }
    await route.fulfill({ response }).catch(() => {});
  };
  await page.route("**/projects/" + projectId + "/preview-jobs", job);
  await page.route(/\/preview-jobs\/[^/]+$/, job);
  await page.route(/\/preview-jobs\/[^/]+\/media(?:\?.*)?$/, async route => {
    mediaRequests++;
    if (holdMedia) await mediaGate;
    else await new Promise(resolve => setTimeout(resolve, 100));
    await route.continue().catch(() => {});
  });
  await page.route("**" + faultPath, route => {
    faultRequests++;
    return route.fulfill({ status: 404, contentType: "text/plain", body: "Unavailable synthetic test source" });
  });
  return { releaseJob, releaseMedia, counts: () => ({ heldJobs, deliveredJobs, mediaRequests, faultRequests }) };
}

async function openBounded(page: Page, id: string, held: () => number) {
  await page.goto("/");
  await page.getByRole("button", { name: "打开工程 " + id, exact: true }).click();
  await expect(page.getByRole("heading", { name: "时间线", exact: true })).toBeVisible({ timeout: 30_000 });
  const video = page.locator(videoSelector);
  await expect(video).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId("live-audio-meter")).toHaveAttribute("data-ready", "true", { timeout: 20_000 });
  await expect.poll(held, { timeout: 75_000 }).toBeGreaterThan(0);
  await expect(video).toHaveAttribute("data-preview-source", /preview-window/);
  return video;
}

async function playBounded(page: Page, after: number, color: (pixel: number[]) => boolean) {
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await expect.poll(async () => {
    const evidence = await read(page);
    return !!evidence.startup?.events.some(e => e.reason === "committed") &&
      evidence.frames.some(f => !f.prepared && !f.paused && f.ready >= 2 && !f.seeking && f.mediaTime > after && color(f.pixel) && f.clock?.playing);
  }, { timeout: 10_000, intervals: [30, 50] }).toBe(true);
}

async function finalGreen(page: Page, reason: string) {
  await expect.poll(async () => (await read(page)).stops.some(s => s.reason === reason && s.observedTime >= duration - .1),
    { timeout: 15_000 }).toBe(true);
  await expect.poll(async () => {
    const final = await snapshot(page);
    return final.prepared && final.time! >= duration - .1 && final.ruler === duration && final.ready >= 2 &&
      final.paused && !final.seeking && green(final.videoPixel) && !final.hold && final.busy === "false";
  }).toBe(true);
  return snapshot(page);
}

test("prepared handoff reveals only the aligned frame while native audio continues", async ({ page, request }) => {
  test.setTimeout(130_000);
  const project = await fixture(request);
  await page.addInitScript(() => localStorage.setItem("cutvoke.preview-budget.v1", JSON.stringify({ wallSeconds: 90 })));
  await observe(page);
  const gate = await gatePrepared(page, project.id, false);
  const cdp = await page.context().newCDPSession(page);
  try {
    const video = await openBounded(page, project.id, () => gate.counts().heldJobs);
    const ruler = page.getByRole("slider", { name: "时间线播放头", exact: true });
    await ruler.press("PageUp"); await ruler.press("PageUp");
    await expect.poll(() => ruler.getAttribute("aria-valuenow").then(Number)).toBeGreaterThan(1.2);
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(1.2);
    await playBounded(page, 1.4, green);
    // Exercise realistic scheduling pressure only during the prepared source swap.
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    gate.releaseJob();
    await expect.poll(async () => (await read(page)).stops.some(s => s.reason === "audio-clock-end" && s.observedTime === duration),
      { timeout: 15_000 }).toBe(true);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await finalGreen(page, "audio-clock-end");
    const evidence = await read(page);
    const first = evidence.frames.find(f => f.prepared && f.visible && !f.hold && f.clock?.playing);
    const moving = evidence.frames.filter(f => f.prepared && f.visible && !f.hold && !f.paused && !f.seeking &&
      f.ready >= 2 && f.mediaTime > 1.4 && green(f.pixel) && f.clock?.playing);
    const presented = nativeReveals(evidence);
    await test.info().attach("prepared-reveal", { contentType: "application/json", body: JSON.stringify({
      first, moving: moving.length, presented, resets: evidence.resets, stops: evidence.stops, requests: gate.counts(),
    }) });
    expect(gate.counts().deliveredJobs).toBeGreaterThan(0);
    expect(gate.counts().mediaRequests).toBeGreaterThan(0);
    expect(evidence.phases.some(p => p.prepared && p.audioActive)).toBe(true);
    expect(first, "first visible prepared frame must be aligned").toBeTruthy();
    expect(green(first!.pixel), "the time-zero red frame must remain covered").toBe(true);
    expect(Math.abs(first!.mediaTime - first!.clock!.time)).toBeLessThan(.35);
    expect(presented, "one first reveal for the current prepared decoder during native ownership").toHaveLength(1);
    expect(presented[0].id).toBe(first!.id);
    expect(moving.length, "prepared source must submit moving green frames before native completion").toBeGreaterThan(0);
    expect(evidence.resets.filter(r => r.playing && r.nativeReady && !r.scrubbing && r.reason === "playhead-layout")).toHaveLength(0);
    expect((await (await request.get(project.endpoint)).json()).revision).toBe(project.revision);
  } finally {
    gate.releaseJob(); gate.releaseMedia();
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 }).catch(() => {});
    await cdp.detach().catch(() => {});
  }
});

for (const fault of ["early decoder EOF", "native HTTP 404"] as const) {
  test(`prepared handoff releases continuity after ${fault}`, async ({ page, request }) => {
    test.setTimeout(130_000);
    const project = await fixture(request);
    await page.addInitScript(() => localStorage.setItem("cutvoke.preview-budget.v1", JSON.stringify({ wallSeconds: 90 })));
    await observe(page);
    const gate = await gatePrepared(page, project.id, true);
    try {
      await openBounded(page, project.id, () => gate.counts().heldJobs);
      await playBounded(page, .25, pixel => pixel[0] > 150);
      gate.releaseJob();
      await expect.poll(() => gate.counts().mediaRequests, { timeout: 10_000 }).toBeGreaterThan(0);
      await expect.poll(async () => {
        const pending = await snapshot(page);
        return pending.prepared && pending.hold && pending.ready < 2 && pending.holdPixel[0] > 150;
      }).toBe(true);
      if (fault === "early decoder EOF") {
        await page.evaluate(() => (window as any).__handoffEarlyEof());
        gate.releaseMedia();
        await expect.poll(async () => {
          const pending = await snapshot(page);
          return pending.prepared && pending.ready >= 2 && pending.ended && !pending.seeking &&
            pending.hold && green(pending.videoPixel) && pending.ruler < 4.7;
        }, { timeout: 5_000 }).toBe(true);
        expect(nativeReveals(await read(page))).toHaveLength(0);
        await finalGreen(page, "audio-clock-end");
        const evidence = await read(page);
        expect(nativeReveals(evidence)).toHaveLength(0);
        expect(evidence.phases.some(p => p.prepared && p.name === "presented" && !p.playing && p.time >= duration - .1)).toBe(true);
      } else {
        expect(await page.evaluate(() => (window as any).__handoffFailVoice())).toBe(true);
        await expect.poll(() => gate.counts().faultRequests).toBeGreaterThan(0);
        await expect.poll(async () => (await read(page)).faults.some(f => f.trusted && f.code === 4)).toBe(true);
        await expect.poll(async () => (await read(page)).resets.some(r => r.reason === "mixer-disabled" || r.reason === "startup-failed")).toBe(true);
        gate.releaseMedia();
        const final = await finalGreen(page, "video-ended");
        expect(final.muted).toBe(false);
        expect((await read(page)).voiceState.every(v => v.paused || v.muted)).toBe(true);
      }
      const evidence = await read(page);
      await test.info().attach("prepared-boundary", { contentType: "application/json", body: JSON.stringify({
        final: await snapshot(page), faults: evidence.faults, resets: evidence.resets, stops: evidence.stops,
        presented: evidence.phases.filter(p => p.prepared && p.name === "presented"),
      }) });
      expect((await (await request.get(project.endpoint)).json()).revision).toBe(project.revision);
    } finally { gate.releaseJob(); gate.releaseMedia(); }
  });
}

// Combined boundary: the real prepared decoder has already reached its end
// while a healthy native clock still owns the picture, then that voice fails.
test("prepared handoff releases continuity when native audio fails after decoder EOF", async ({ page, request }) => {
  test.setTimeout(130_000);
  const project = await fixture(request);
  await page.addInitScript(() => localStorage.setItem("cutvoke.preview-budget.v1", JSON.stringify({ wallSeconds: 90 })));
  await observe(page);
  const gate = await gatePrepared(page, project.id, true);
  try {
    await openBounded(page, project.id, () => gate.counts().heldJobs);
    await playBounded(page, .25, pixel => pixel[0] > 150);
    gate.releaseJob();
    await expect.poll(() => gate.counts().mediaRequests, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect.poll(async () => {
      const pending = await snapshot(page);
      return pending.prepared && pending.hold && pending.ready < 2 && pending.holdPixel[0] > 150;
    }).toBe(true);
    await page.evaluate(() => (window as any).__handoffEarlyEof());
    gate.releaseMedia();
    await expect.poll(async () => {
      const pending = await snapshot(page), evidence = await read(page);
      return pending.prepared && pending.ready >= 2 && pending.ended && !pending.seeking &&
        pending.hold && green(pending.videoPixel) && pending.ruler < 4.7 && !!evidence.latestClock?.playing;
    }, { timeout: 5_000 }).toBe(true);
    const before = await snapshot(page), beforeEvidence = await read(page);
    expect(nativeReveals(beforeEvidence)).toHaveLength(0);
    expect(await page.evaluate(() => (window as any).__handoffFailVoice())).toBe(true);
    await expect.poll(() => gate.counts().faultRequests).toBeGreaterThan(0);
    await expect.poll(async () => (await read(page)).faults.some(f => f.trusted && f.code === 4)).toBe(true);
    await expect.poll(async () => (await read(page)).resets.some(r => r.reason === "mixer-disabled" || r.reason === "startup-failed")).toBe(true);
    const final = await finalGreen(page, "video-ended");
    const evidence = await read(page);
    const fault = evidence.resets.find(r => r.reason === "mixer-disabled" || r.reason === "startup-failed");
    const first = evidence.frames.find(f => f.prepared && f.visible && !f.hold);
    const presented = evidence.phases.filter(p => p.prepared && p.name === "presented");
    const resumed = presented.find(p => !p.audioActive && p.playing);
    await test.info().attach("prepared-eof-fault", { contentType: "application/json", body: JSON.stringify({
      before, final, beforeClock: beforeEvidence.latestClock, first, resumed,
      faults: evidence.faults, resets: evidence.resets, stops: evidence.stops, voiceState: evidence.voiceState,
    }) });
    expect(fault).toBeTruthy();
    expect(fault!.playhead).toBeLessThan(4.7);
    expect(first, "fallback must reveal a decoded frame from the failed native cursor").toBeTruthy();
    expect(resumed, "fallback must continue instead of jumping to the already decoded EOF").toBeTruthy();
    expect(Math.abs(first!.mediaTime - fault!.playhead)).toBeLessThan(.35);
    expect(Math.abs(resumed!.time - fault!.playhead)).toBeLessThan(.35);
    expect(first!.mediaTime < 1 ? first!.pixel[0] > 150 : green(first!.pixel)).toBe(true);
    expect(evidence.frames.some(f => f.prepared && !f.hold && f.visible && !f.paused && f.clock?.playing &&
      f.mediaTime > fault!.playhead + .2 && f.mediaTime < duration - .1)).toBe(true);
    expect(evidence.stops).toHaveLength(1);
    expect(final.muted).toBe(false);
    expect(evidence.voiceState.every(v => v.paused || v.muted)).toBe(true);
    expect((await (await request.get(project.endpoint)).json()).revision).toBe(project.revision);
  } finally { gate.releaseJob(); gate.releaseMedia(); }
});
