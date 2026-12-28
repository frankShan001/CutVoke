import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const videoSelector = "video.player__video";
const missingVideo = "/__native_image_clock_test__/missing.mp4";
const missingAudio = "/__native_image_clock_test__/missing.wav";
const r = (num: number) => ({ num: String(num), den: "1" });
const projectPath = (id: string) => "/api/v1/projects/" + encodeURIComponent(id);

async function read(request: APIRequestContext, id: string) {
  const response = await request.get(projectPath(id));
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function apply(request: APIRequestContext, id: string, type: string, payload: object) {
  const project = await read(request, id);
  const response = await request.post(projectPath(id) + "/commands", {
    data: { type, payload, expectedRevision: project.revision, commandId: crypto.randomUUID() },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}
async function fixture(request: APIRequestContext, duration: number, nativeAudio: boolean, warmRecovery = false) {
  const id = "native-image-clock-" + crypto.randomUUID();
  expect((await request.post("/api/v1/projects", { data: { projectId: id, name: id, width: 160, height: 90, fps: 15 } })).ok()).toBeTruthy();
  // A silent visual clip and a separate generated tone keep the eligible audio
  // voice identity and timeline topology stable across a visual-only fault.
  const inputs = [
    { kind: "video", name: "silent-red.mp4", args: ["-f", "lavfi", "-i", `color=c=red:s=160x90:r=15:d=${duration}`, "-an", "-c:v", "libx264", "-threads", "2", "-pix_fmt", "yuv420p"] },
  ];
  if (nativeAudio) inputs.push({ kind: "audio", name: "independent-tone.wav", args: ["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${duration}`, "-c:a", "pcm_s16le"] });
  for (const input of inputs) {
    const file = test.info().outputPath(input.name);
    execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", ...input.args, file]);
    const uploaded = await request.post("/api/v1/assets?name=" + input.name + "&projectId=" + id,
      { headers: { "Content-Type": "application/octet-stream" }, data: readFileSync(file) });
    expect(uploaded.ok(), await uploaded.text()).toBeTruthy();
    const asset = await uploaded.json();
    await apply(request, id, "clip.insert", { clipId: input.kind + "-clip", trackId: input.kind, createTrackKind: input.kind,
      sourcePath: asset.path, assetId: asset.assetId, timelineStart: r(0), timelineEnd: r(duration) });
  }
  await apply(request, id, "caption.add", { captionId: "caption", text: "Synthetic preview", start: r(1), end: r(2) });
  const project = await read(request, id);
  const audio = project.sequence.tracks.find((t: any) => t.id === "audio");
  // Warm actual server-rendered recovery windows before playback. On a loaded
  // runner cold two-second encodes can exceed two seconds and chase the clock.
  // Restore this exact visual composition later by removing the one effect.
  const recoveryTags = new Set<string>();
  if (warmRecovery) {
    for (let index = 0; index < Math.ceil(duration / 2); index++) {
      const rendered = await request.get(projectPath(id) + "/preview-window?editorTitles=1&index=" + index);
      expect(rendered.ok()).toBeTruthy();
      const tag = rendered.headers()["etag"];
      expect(tag).toBeTruthy(); recoveryTags.add(tag);
    }
    await apply(request, id, "effect.add", { clipId: "video-clip", effectId: "cutvoke.fx.vibrance", params: { intensity: .25 } });
    const initial = await request.get(projectPath(id) + "/preview-window?editorTitles=1&index=0");
    expect(initial.ok()).toBeTruthy();
  }
  return { id, audio, audioSource: audio?.clips[0].assetRef.sourcePath as string | undefined, recoveryTags };
}

type Clock = { time: number; playing: boolean; end: number };
type Voice = { cursor: number; paused: boolean; muted: boolean; seeking: boolean; ready: number; ended: boolean; index: number };
type Fault = { trusted: boolean; code?: number };
type EventSample = { event: string; phase: string; at: number; voice?: Voice; detail?: any; fault?: Fault };
type Evidence = { voice: Voice | null; clock: Clock | null; ruler: number; videoError: Fault | null; audioError: Fault | null;
  voiceCount: number; startup: { events: Array<{ reason: string }> } | null; events: EventSample[];
  samples: number; notPlaying: number; imageSamples: number; recoverySamples: number; interruptions: number; activeResets: number; dropped: number };

async function observe(page: Page) {
  await page.addInitScript(({ selector, missingVideo, missingAudio }) => {
    // Use the real user preference to isolate bounded rendering; background whole-preview
    // and lookahead preparation are orthogonal to this fallback regression.
    localStorage.setItem("cutvoke.preview-budget.v1", JSON.stringify({ enabled: false }));
    const w = window as any;
    w.__cutvokeNativeStartupDiagnostics = true;
    w.__cutvokeAudioClockResetEvidence = true;
    w.__cutvokePreviewStopEvidence = true;
    const audios: HTMLAudioElement[] = [], events: EventSample[] = [];
    let active: HTMLAudioElement | null = null, armed = false, phase = "initial";
    let clock: Clock | null = null, videoError: Fault | null = null, audioError: Fault | null = null;
    let samples = 0, notPlaying = 0, imageSamples = 0, recoverySamples = 0, interruptions = 0, activeResets = 0, dropped = 0;
    const voice = (element: HTMLAudioElement): Voice => ({ cursor: element.currentTime, paused: element.paused,
      muted: element.muted, seeking: element.seeking, ready: element.readyState, ended: element.ended, index: audios.indexOf(element) });
    const add = (event: string, detail: Partial<EventSample> = {}) => {
      if (!armed) return;
      if (events.length >= 256) { dropped++; return; } // bounded, test-local observation
      events.push({ event, phase, at: performance.now(), ...detail });
    };
    window.Audio = new Proxy(window.Audio, { construct(target, args) {
      const element = Reflect.construct(target, args) as HTMLAudioElement;
      audios.push(element);
      for (const event of ["play", "playing", "pause", "seeking", "seeked", "volumechange", "waiting", "ended", "error"]) {
        element.addEventListener(event, () => {
          if (!armed || element !== active) return;
          const sample = voice(element);
          if (event === "pause" || event === "seeking" || (event === "volumechange" && sample.muted)) interruptions++;
          add(event, { voice: sample });
        });
      }
      return element;
    } });
    window.addEventListener("cutvoke:transport-clock", e => {
      clock = (e as CustomEvent<Clock>).detail;
      if (!armed) return;
      samples++; if (!clock.playing) notPlaying++;
      if (phase === "image") imageSamples++;
      if (phase === "recovery") recoverySamples++;
    });
    window.addEventListener("cutvoke:audio-clock-reset", e => {
      const detail = (e as CustomEvent).detail;
      if (armed && detail.playing) activeResets++;
      add("reset", { detail });
    });
    window.addEventListener("cutvoke:preview-stop", e => add("stop", { detail: (e as CustomEvent).detail }));
    const find = (source: string) => audios.find(element => {
      try { return new URL(element.src).searchParams.get("path") === source; } catch { return false; }
    });
    const snap = (): Evidence => ({
      voice: active ? voice(active) : null, clock,
      ruler: Number(document.querySelector('[aria-label="时间线播放头"]')?.getAttribute("aria-valuenow")),
      videoError, audioError, voiceCount: audios.length, startup: w.__cutvokeNativeStartupEvidence?.() ?? null,
      events, samples, notPlaying, imageSamples, recoverySamples, interruptions, activeResets, dropped,
    });
    w.__nativeImageClockProbe = {
      ready(source: string) {
        const element = find(source);
        return !!element && !element.paused && !element.muted && element.currentTime > .35 && clock?.playing === true;
      },
      arm(source: string) {
        active = find(source) ?? null;
        if (!active) throw new Error("missing synthetic independent audio voice");
        phase = "failure"; armed = true; return snap();
      },
      failVideo() {
        const video = document.querySelector<HTMLVideoElement>(selector)!;
        video.addEventListener("error", e => {
          videoError = { trusted: e.isTrusted, code: video.error?.code }; add("video-error", { fault: videoError });
        }, { once: true });
        // Real HTTP media failure, not a synthetic event or fake decoder state.
        video.src = missingVideo; video.load();
      },
      failAudio() {
        if (!active) throw new Error("missing retained audio voice");
        active.addEventListener("error", e => {
          audioError = { trusted: e.isTrusted, code: active?.error?.code }; add("audio-error", { fault: audioError });
        }, { once: true });
        active.src = missingAudio; active.load();
      },
      mark(value: string) { phase = value; },
      snap,
    };
  }, { selector: videoSelector, missingVideo, missingAudio });
}
const snap = (page: Page): Promise<Evidence> => page.evaluate(() => (window as any).__nativeImageClockProbe.snap());
const video = (page: Page) => page.locator(videoSelector);
const ruler = (page: Page) => page.getByRole("slider", { name: "时间线播放头", exact: true });
const commits = (state: Evidence) => state.startup?.events.filter(e => e.reason === "committed").length ?? 0;
const superseded = (state: Evidence) => state.startup?.events.filter(e => e.reason === "superseded").length ?? 0;
const attach = (name: string, evidence: unknown) => test.info().attach(name, { contentType: "application/json", body: JSON.stringify(evidence) });

async function installFaults(page: Page) {
  await page.route("**" + missingVideo, route => route.fulfill({ status: 404, body: "Unavailable synthetic video" }));
  await page.route("**" + missingAudio, route => route.fulfill({ status: 404, body: "Unavailable synthetic audio" }));
}
async function open(page: Page, id: string, hasNative: boolean) {
  await page.goto("/");
  await page.getByRole("button", { name: "打开工程 " + id, exact: true }).click();
  await expect(page.getByRole("heading", { name: "时间线", exact: true })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => video(page).evaluate(v => (v as HTMLVideoElement).readyState), { timeout: 20_000 }).toBeGreaterThan(1);
  await expect(page.getByTestId("live-audio-meter")).toHaveAttribute("data-ready", String(hasNative), { timeout: 20_000 });
}
async function failVideo(page: Page) {
  await page.evaluate(() => (window as any).__nativeImageClockProbe.failVideo());
  await expect(video(page)).toHaveCount(0);
  await expect.poll(async () => (await snap(page)).videoError).toEqual({ trusted: true, code: 4 });
}
async function startAndEnterImage(page: Page, id: string, source: string) {
  await open(page, id, true);
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await expect.poll(() => page.evaluate(s => (window as any).__nativeImageClockProbe.ready(s), source)).toBe(true);
  const start: Evidence = await page.evaluate(s => (window as any).__nativeImageClockProbe.arm(s), source);
  await failVideo(page);
  await expect(page.locator(".player__play")).toHaveAttribute("aria-label", "暂停");
  await page.evaluate(() => (window as any).__nativeImageClockProbe.mark("image"));
  await expect.poll(async () => (await snap(page)).voice!.cursor).toBeGreaterThan(start.voice!.cursor + .65);
  const image = await snap(page);
  expect(image.voice).toMatchObject({ index: start.voice!.index, paused: false, muted: false });
  return { start, image };
}
async function recover(page: Page, request: APIRequestContext, id: string, recoveryTags: Set<string>) {
  await page.evaluate(() => (window as any).__nativeImageClockProbe.mark("recovery"));
  // The effect removal is a real visual edit. The response comes from the
  // actual bounded-preview endpoint; no fake media state or payload.
  const rendered = page.waitForResponse(response => response.url().includes("/preview-window?") &&
    recoveryTags.has(response.headers()["etag"]), { timeout: 30_000 });
  await apply(request, id, "effect.remove", { clipId: "video-clip", effectId: "cutvoke.fx.vibrance" });
  expect((await rendered).ok()).toBeTruthy();
  await expect(video(page)).toHaveCount(1, { timeout: 20_000 });
  await expect.poll(() => video(page).evaluate(v => (v as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
  await expect.poll(() => video(page).evaluate(v => (v as HTMLVideoElement).paused)).toBe(false);
}

test("a committed native voice survives actual visual decoder failure and picture recovery", async ({ page, request }) => {
  test.setTimeout(180_000);
  const project = await fixture(request, 20, true, true);
  await observe(page); await installFaults(page);
    const { start, image } = await startAndEnterImage(page, project.id, project.audioSource!);
    await attach("native-image-entry", { start, image });
    expect(image.interruptions, "visual-only fault must not interrupt the same native voice").toBe(0);
    expect(image.activeResets).toBe(0);
    expect(image.notPlaying).toBe(0);
    await recover(page, request, project.id, project.recoveryTags);
    await expect.poll(async () => (await snap(page)).voice!.cursor).toBeGreaterThan(image.voice!.cursor + .65);
    const final = await snap(page);
    await attach("native-image-roundtrip", { start, image, final });
    expect(final.voice).toMatchObject({ index: start.voice!.index, paused: false, muted: false });
    expect((await read(request, project.id)).sequence.tracks.find((t: any) => t.id === "audio")).toEqual(project.audio);
    expect(final.interruptions, "visual-only failure/recovery must not interrupt the same voice").toBe(0);
    expect(final.activeResets).toBe(0);
    expect(commits(final)).toBe(commits(start));
    expect(superseded(final)).toBe(superseded(start));
    expect(final.notPlaying).toBe(0);
    expect(final.imageSamples).toBeGreaterThan(2);
    expect(final.recoverySamples).toBeGreaterThan(2);
    expect(final.clock!.time).toBeGreaterThan(start.clock!.time + .9);
    expect(image.clock!.playing).toBe(true);
    expect(Math.abs(image.voice!.cursor - image.clock!.time)).toBeLessThan(.35);
    expect(Math.abs(final.voice!.cursor - final.clock!.time)).toBeLessThan(.35);
    expect(Math.abs(image.ruler - image.clock!.time)).toBeLessThan(.35);
    expect(Math.abs(final.ruler - final.clock!.time)).toBeLessThan(.35);
});

test("retained image clock stops once at the natural endpoint", async ({ page, request }) => {
  test.setTimeout(90_000);
  const project = await fixture(request, 5, true);
  await observe(page); await installFaults(page);
    await startAndEnterImage(page, project.id, project.audioSource!);
    await expect(page.getByRole("button", { name: "播放", exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(ruler(page)).toHaveAttribute("aria-valuenow", "5");
    await expect.poll(async () => (await snap(page)).voice!.paused).toBe(true);
    const final = await snap(page); await attach("native-image-end", final);
    expect(final.events.filter(e => e.event === "stop").map(e => e.detail.reason)).toEqual(["image-end"]);
    expect(commits(final)).toBe(1);
});

test("genuine native failure while retaining image clock releases to wall fallback", async ({ page, request }) => {
  test.setTimeout(90_000);
  const project = await fixture(request, 12, true);
  await observe(page); await installFaults(page);
    const { image } = await startAndEnterImage(page, project.id, project.audioSource!);
    await page.evaluate(() => (window as any).__nativeImageClockProbe.failAudio());
    await expect.poll(async () => (await snap(page)).audioError).toEqual({ trusted: true, code: 4 });
    await expect.poll(async () => (await snap(page)).clock!.time).toBeGreaterThan(image.clock!.time + .65);
    const final = await snap(page); await attach("native-image-audio-fault", final);
    expect(final.clock!.playing).toBe(false);
    expect(final.voice!.paused).toBe(true);
    expect(final.events.some(e => e.event === "reset" && e.detail.reason === "mixer-disabled")).toBe(true);
    await expect(page.locator(".player__play")).toHaveAttribute("aria-label", "暂停");
});

test("image pause and seek rearm a fresh wall playback before video recovery", async ({ page, request }) => {
  test.setTimeout(180_000);
  const project = await fixture(request, 20, true, true);
  await observe(page); await installFaults(page);
    await startAndEnterImage(page, project.id, project.audioSource!);
    await page.getByRole("button", { name: "暂停", exact: true }).click();
    await expect.poll(async () => (await snap(page)).voice!.paused).toBe(true);
    await ruler(page).press("Home");
    await expect(ruler(page)).toHaveAttribute("aria-valuenow", "0");
    await page.getByRole("button", { name: "播放", exact: true }).click();
    await expect.poll(async () => (await snap(page)).voice!.cursor).toBeGreaterThan(.3);
    const replay = await snap(page);
    expect(replay.clock!.playing).toBe(false); // fresh image play retains original wall-clock behavior
    await recover(page, request, project.id, project.recoveryTags);
    await expect.poll(async () => (await snap(page)).clock!.playing).toBe(true);
    const final = await snap(page); await attach("native-image-pause-seek-recovery", { replay, final });
    expect(commits(final)).toBeGreaterThanOrEqual(3);
});

test("a real changed native voice set still rearms playback during image recovery", async ({ page, request }) => {
  test.setTimeout(90_000);
  const project = await fixture(request, 20, true);
  await observe(page); await installFaults(page);
    const { start, image } = await startAndEnterImage(page, project.id, project.audioSource!);
    await apply(request, project.id, "clip.insert", { clipId: "audio-peer", trackId: "peer", createTrackKind: "audio",
      sourcePath: project.audioSource!, timelineStart: r(0), timelineEnd: r(20) });
    await expect.poll(async () => (await snap(page)).voiceCount).toBeGreaterThan(start.voiceCount);
    await expect.poll(async () => commits(await snap(page))).toBeGreaterThan(commits(start));
    await expect.poll(async () => (await snap(page)).voice!.cursor).toBeGreaterThan(image.voice!.cursor + .5);
    const final = await snap(page); await attach("native-image-new-voice", final);
    expect(final.events.some(e => e.event === "pause")).toBe(true);
    expect(final.voice).toMatchObject({ paused: false, muted: false });
});

test("image playback without a native voice keeps the wall clock and video recovery", async ({ page, request }) => {
  test.setTimeout(180_000);
  const project = await fixture(request, 12, false, true);
  await observe(page); await installFaults(page);
    await open(page, project.id, false);
    const start = await snap(page);
    await failVideo(page);
    await expect(page.getByAltText("时间线预览帧")).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "播放", exact: true }).click();
    await expect.poll(async () => (await snap(page)).ruler).toBeGreaterThan(start.ruler + .65);
    const image = await snap(page);
    expect(image.clock!.playing).toBe(false);
    await recover(page, request, project.id, project.recoveryTags);
    await expect.poll(async () => (await snap(page)).ruler).toBeGreaterThan(image.ruler + .65);
    const final = await snap(page); await attach("image-wall-fallback", { start, image, final });
    expect(final.clock!.playing).toBe(true);
    expect(final.voice).toBeNull();
});
