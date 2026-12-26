import { expect, test, type APIRequestContext } from "@playwright/test";
import { execFileSync } from "node:child_process";

const endpoint = (id: string) => `/api/v1/projects/${id}`;
async function current(request: APIRequestContext, id: string) {
  const response = await request.get(endpoint(id));
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

async function fixture(request: APIRequestContext, fixedCamera: "A" | "B" | null) {
  const id = "native-multicam-" + crypto.randomUUID();
  // The normal e2e server provides real five-second media with decoded
  // audio. C is a separate uploaded test signal on an independent audio track.
  const original = await current(request, "e2e-fixture");
  const clips = original.sequence.tracks[0].clips;
  const created = await request.post("/api/v1/projects", {
    data: { projectId: id, name: id, width: 160, height: 90, fps: 15 },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const apply = async (type: string, payload: Record<string, unknown>) => {
    const response = await request.post(endpoint(id) + "/commands", { data: {
      type, payload, commandId: crypto.randomUUID(),
      expectedRevision: (await current(request, id)).revision,
    } });
    expect(response.ok(), await response.text()).toBeTruthy();
  };
  const audio = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=5",
    "-f", "wav", "pipe:1"]);
  const uploaded = await request.post("/api/v1/assets?name=independent.wav&projectId=" + id, {
    headers: { "Content-Type": "application/octet-stream" }, data: audio,
  });
  expect(uploaded.ok(), await uploaded.text()).toBeTruthy();
  const independent = await uploaded.json();
  for (const [index, label] of ["A", "B", "C"].entries()) {
    await apply("clip.insert", {
      trackId: label, createTrackKind: label === "C" ? "audio" : "video",
      clipId: "clip-" + label, ...(label === "C" ? { sourcePath: independent.path, assetId: independent.assetId } : { sourcePath: clips[index].assetRef.sourcePath }),
      timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 5, den: 1 },
    });
  }
  if (fixedCamera) {
    await apply("multicam.create", { trackIds: ["A", "B"], activeTrackId: fixedCamera });
    await apply("multicam.switch", { trackId: "A" });
    await apply("multicam.switch", { trackId: "B", time: { num: 2, den: 1 } });
  }
  return { id, project: await current(request, id) };
}

for (const fixedCamera of ["A", "B", null] as const) {
  test(`native playback keeps ${fixedCamera ? "fixed camera " + fixedCamera + " audible across the picture cut" : "ordinary video tracks audible without a multicam group"}`, async ({ page, request }, testInfo) => {
    test.setTimeout(90_000);
    const { id, project } = await fixture(request, fixedCamera);
    if (fixedCamera) {
      expect(project.sequence.multicam).toMatchObject({ activeTrackId: "A", audioTrackId: fixedCamera,
        cuts: [{ time: { num: "2", den: "1" }, trackId: "B" }] });
    }
    const paths = Object.fromEntries(project.sequence.tracks.map((track: { id: string; clips: { assetRef: { sourcePath: string } }[] }) =>
      [track.clips[0].assetRef.sourcePath, track.id]));
    expect(Object.keys(paths)).toHaveLength(3);
    // Warm the actual server windows before playback, so the assertion is
    // about native-mixer routing and not the speed of this test runner.
    for (const index of [0, 1, 2]) {
      const response = await request.get(endpoint(id) + "/preview-window?index=" + index + "&editorTitles=1");
      expect(response.ok(), response.ok() ? "" : await response.text()).toBeTruthy();
    }
    await page.addInitScript(({ paths }) => {
      // Only observe the real post-gain analyser associated with each
      // MediaElementSource; do not stub media, clocks, transport or WebAudio.
      const owners = new WeakMap<AudioNode, HTMLMediaElement>();
      const createSource = AudioContext.prototype.createMediaElementSource;
      AudioContext.prototype.createMediaElementSource = function (element) {
        const source = createSource.call(this, element);
        owners.set(source, element);
        return source;
      };
      const connect = AudioNode.prototype.connect;
      (AudioNode.prototype as any).connect = function (target: AudioNode | AudioParam, ...args: number[]) {
        const owner = owners.get(this);
        if (owner && target instanceof AudioNode) owners.set(target, owner);
        return (connect as any).call(this, target, ...args);
      };
      const counts = { early: { A: 0, B: 0, C: 0 }, late: { A: 0, B: 0, C: 0 } };
      let mutedVideoObserved = false;
      const read = AnalyserNode.prototype.getFloatTimeDomainData;
      AnalyserNode.prototype.getFloatTimeDomainData = function (samples) {
        read.call(this, samples);
        const owner = owners.get(this);
        if (!owner || owner.paused || owner.muted || owner.seeking) return;
        const path = new URL(owner.currentSrc || owner.src, location.href).searchParams.get("path") || "";
        const label = paths[path] as "A" | "B" | "C" | undefined;
        if (!label) return;
        const t = owner.currentTime;
        const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
        if (rms > .001 && t > .25 && t < 1.8) counts.early[label]++;
        if (rms > .001 && t > 2.15 && t < 4.5) counts.late[label]++;
        const video = document.querySelector<HTMLVideoElement>("video.player__video");
        if (video?.muted && video.readyState >= 2 &&
            document.querySelector('[data-testid="live-audio-meter"]')?.getAttribute("data-ready") === "true") mutedVideoObserved = true;
      };
      (window as any).__multicamEvidence = () => ({ counts, mutedVideoObserved });
    }, { paths });
    await page.goto("/");
    await page.getByRole("button", { name: "打开工程 " + id, exact: true }).click();
    await expect(page.getByTestId("live-audio-meter")).toHaveAttribute("data-ready", "true", { timeout: 25_000 });
    await page.getByRole("button", { name: "播放", exact: true }).click();
    const ruler = page.getByRole("slider", { name: "时间线播放头" });
    await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow")), { timeout: 30_000 }).toBeGreaterThan(4.7);
    const evidence = await page.evaluate(() => (window as any).__multicamEvidence());
    await testInfo.attach("native-audio-sources", { contentType: "application/json", body: JSON.stringify(evidence) });
    for (const range of ["early", "late"] as const) {
      for (const label of ["A", "B", "C"] as const) {
        const audible = !fixedCamera || label === fixedCamera || label === "C";
        if (audible) expect(evidence.counts[range][label], `${range} ${label} must decode actual audible samples`).toBeGreaterThan(3);
        else expect(evidence.counts[range][label], `${range} ${label} must remain silent`).toBe(0);
      }
    }
    expect(evidence.mutedVideoObserved, "native mix must replace, not duplicate, composed audio").toBe(true);
    expect((await current(request, id)).revision).toBe(project.revision);
  });
}
