import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Deterministic cold-decoder regression: the test withholds native media
// bytes until a trusted ruler click has selected the last target. Pixels,
// decoding, the source route, project commands and the drawing canvas are real.
test("cold paused native clip seeks to the latest ruler target after metadata", async ({ page, request }) => {
  const id = "native-cold-seek-" + crypto.randomUUID();
  const endpoint = "/api/v1/projects/" + id;
  const original = await (await request.get("/api/v1/projects/e2e-fixture")).json();
  const created = await request.post("/api/v1/projects", { data: { projectId: id, name: id, width: 160, height: 90, fps: 15 } });
  expect(created.ok(), await created.text()).toBeTruthy();

  const tmp = mkdtempSync(join(tmpdir(), "cutvoke-e2e-native-seek-"));
  let asset: { path: string; assetId: string };
  try {
    const media = join(tmp, "green-then-blue.mp4");
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=lime:s=160x90:r=15:d=1.2",
      "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=15:d=2.8",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", media]);
    const uploaded = await request.post("/api/v1/assets?name=green-then-blue.mp4&projectId=" + id, {
      headers: { "Content-Type": "application/octet-stream" }, data: readFileSync(media),
    });
    expect(uploaded.ok(), await uploaded.text()).toBeTruthy();
    asset = await uploaded.json();
  } finally {
    rmSync(tmp, { force: true, recursive: true });
  }

  const at = (num: number, den = 1) => ({ num, den });
  for (const payload of [
    { clipId: "opening", sourcePath: original.sequence.tracks[0].clips[0].assetRef.sourcePath, timelineStart: at(0), timelineEnd: at(3) },
    { clipId: "far", sourcePath: asset.path, assetId: asset.assetId, sourceStart: at(1, 2), timelineStart: at(8), timelineEnd: at(11) },
  ]) {
    const { revision } = await (await request.get(endpoint)).json();
    const response = await request.post(endpoint + "/commands", { data: {
      type: "clip.insert", commandId: crypto.randomUUID(), expectedRevision: revision,
      payload: { ...payload, trackId: "v", ...(payload.clipId === "opening" ? { createTrackKind: "video" } : {}) },
    } });
    expect(response.ok(), await response.text()).toBeTruthy();
  }
  const project = await (await request.get(endpoint)).json();
  const far = project.sequence.tracks[0].clips.find((clip: { id: string }) => clip.id === "far");
  expect(far.assetRef.sourcePath).toBeTruthy();

  let unblock!: () => void;
  const delayed = new Promise<void>(resolve => { unblock = resolve; });
  let mediaRequests = 0;
  await page.route(url => url.pathname === endpoint + "/source-media" && url.searchParams.get("path") === far.assetRef.sourcePath, async route => {
    mediaRequests++;
    await delayed;
    await route.continue();
  });
  const scene = page.locator(".player__interactive-scene");
  const ruler = page.locator(".timeline-ruler");
  const color = async () => scene.evaluate((canvas: HTMLCanvasElement) => {
    if (!canvas.checkVisibility({ opacityProperty: true })) return "not visible";
    const [r, g, b] = canvas.getContext("2d")!.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
    return r > 200 && g < 40 && b < 40 ? "red" : g > 200 && r < 40 && b < 40 ? "green" :
      b > 200 && r < 40 && g < 40 ? "blue" : [r, g, b].join(",");
  });
  const clickAt = async (seconds: number) => {
    const { x, y, pixelsPerSecond } = await ruler.evaluate(element => {
      const box = element.getBoundingClientRect();
      const marks = Array.from(element.querySelectorAll(".timeline-ruler__label")).map(label =>
        ({ seconds: Number(label.textContent), x: Number.parseFloat(label.parentElement!.style.left) }));
      const mark = marks.find(candidate => candidate.seconds > 0 && candidate.x > 0);
      if (!mark) throw new Error("Ruler requires one numeric nonzero time mark");
      return { x: box.left, y: box.top + box.height / 2, pixelsPerSecond: mark.x / mark.seconds };
    });
    await page.mouse.click(x + seconds * pixelsPerSecond, y);
    await expect.poll(async () => Math.abs(Number(await ruler.getAttribute("aria-valuenow")) - seconds)).toBeLessThan(.15);
  };
  try {
    await page.goto("/");
    await page.getByRole("button", { name: "打开工程 " + id, exact: true }).click();
    await expect.poll(color).toBe("red");
    await page.getByRole("button", { name: "适应工程", exact: true }).click();
    await clickAt(8.2); // cold source desired at 0.7, still no bytes
    await expect.poll(() => mediaRequests).toBeGreaterThan(0);
    await clickAt(9.5); // latest desired at 2.0, a different color band
    unblock();
    await expect.poll(color, { timeout: 7000 }).toBe("blue");
    await clickAt(8.2); // warm seek within the mounted clip
    await expect.poll(color).toBe("green");
    await clickAt(9.5);
    await expect.poll(color).toBe("blue");
    await page.getByRole("button", { name: "播放", exact: true }).click();
    await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeGreaterThan(9.7);
    await expect.poll(color).toBe("blue");
  } finally {
    unblock();
  }
});
