import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, test } from "@playwright/test";

for (const path of ["clip", "scene"] as const) {
  test(`paused ${path} preview distinguishes an exact 30 fps boundary from a preceding scrub`, async ({ page, request }, testInfo) => {
    const source = testInfo.outputPath("boundary.mp4");
    mkdirSync(dirname(source), { recursive: true });
    const marker = [[122, "0x333333"], [123, "0x808080"], [126, "white"]]
      .map(([n, color]) => `drawbox=x=120:y=50:w=80:h=80:c=${color}:t=fill:enable='eq(n,${n})'`).join(",");
    execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", "-f", "lavfi",
      "-i", `color=black:s=320x180:r=30:d=6,${marker}`,
      "-an", "-c:v", "libx264", "-threads", "2", "-crf", "12", "-pix_fmt", "yuv420p", source], { timeout: 15000 });

    const projectId = `boundary-${path}-${crypto.randomUUID()}`;
    const route = `/api/v1/projects/${projectId}`;
    const current = async () => (await request.get(route)).json();
    const created = await request.post("/api/v1/projects", { data: { projectId, name: projectId, width: 320, height: 180, fps: 30 } });
    expect(created.ok(), await created.text()).toBeTruthy();
    const uploaded = await request.post("/api/v1/assets", {
      params: { projectId, name: "boundary.mp4" },
      headers: { "Content-Type": "application/octet-stream" }, data: readFileSync(source),
    });
    expect(uploaded.ok(), await uploaded.text()).toBeTruthy();
    const { assetId } = await uploaded.json();
    const time = (num: number) => ({ num, den: 1 });
    const edit = async (type: string, payload: object) => {
      const result = await request.post(`${route}/commands`, { data: { type, payload, expectedRevision: (await current()).revision } });
      expect(result.ok(), await result.text()).toBeTruthy();
    };
    await edit("clip.insert", { trackId: "video", createTrackKind: "video", clipId: "shot", assetId,
      timelineStart: time(0), timelineEnd: time(6) });
    if (path === "clip") {
      await edit("effect.add", { clipId: "shot", effectId: "cutvoke.fx.grayscale", params: { strength: 1 } });
    } else {
      await edit("composition.adjustment", { trackId: "adjust", clipId: "adjustment", timelineStart: time(0), timelineEnd: time(6) });
    }
    const stored = await current();
    expect(Number(stored.sequence.fps.num) / Number(stored.sequence.fps.den)).toBe(30);
    await page.addInitScript(() => {
      localStorage.setItem("cutvoke.preview-budget.v1", JSON.stringify({
        enabled: true, continuous: false, aheadSeconds: 0, delayMs: 600, wallSeconds: 15,
      }));
    });
    await page.goto("/");
    await page.getByRole("button", { name: `打开工程 ${projectId}`, exact: true }).click();
    const ruler = page.getByRole("slider", { name: "时间线播放头", exact: true });
    const geometry = () => ruler.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const major = Array.from(element.querySelectorAll(".timeline-ruler__label"))
        .map(label => [Number(label.textContent), Number.parseFloat(label.parentElement!.style.left)])
        .find(([seconds, left]) => seconds > 0 && left > 0);
      if (!major) throw new Error("No numeric ruler tick");
      return { scale: major[1] / major[0], x: rect.x, y: rect.y + rect.height / 2 };
    });
    let bounds = await geometry();
    for (let i = 0; i < 6 && bounds.scale !== 40; i++) {
      await page.getByRole("button", { name: bounds.scale < 40 ? "放大" : "缩小", exact: true }).and(page.locator(".timeline__zoom-btn")).click();
      bounds = await geometry();
    }
    expect(bounds.scale).toBe(40);

    const scene = page.locator("canvas.player__interactive-scene");
    const seek = async (offset: number, rulerTime: number, frameTime: number, min: number, max: number) => {
      const response = page.waitForResponse(item =>
        new URL(item.url()).pathname === `${route}/interactive-frame`
        && Math.abs(item.request().postDataJSON()?.t - rulerTime) < 0.05);
      await page.mouse.click(Math.round(bounds.x + offset), bounds.y);
      await expect(ruler).toHaveAttribute("aria-valuenow", String(rulerTime));
      const actual = await response;
      expect(actual.status()).toBe(200);
      expect(actual.request().postDataJSON().t).toBe(frameTime);
      expect(actual.request().postDataJSON().clipId).toBe(path === "clip" ? "shot" : undefined);
      await expect(scene).toBeVisible();
      await expect(scene).toHaveAttribute("data-ready", "true");
      await expect.poll(async () => {
        const value = await scene.evaluate(canvas => {
          const el = canvas as HTMLCanvasElement;
          return el.getContext("2d")!.getImageData(el.width >> 1, el.height >> 1, 1, 1).data[0];
        });
        return value >= min && value <= max;
      }).toBe(true);
    };
    await seek(168, 4.2, 4.2, 225, 255); // make the previous rendered frame independently distinguishable
    await seek(164, 4.1, 4.1, 96, 155);
    await seek(163, 4.075, 122 / 30, 20, 75);
    expect(await current()).toEqual(stored);
  });
}
