import { expect, test } from "@playwright/test";

// Unlike a delayed video decoder, a terminal image fallback with no usable
// frame needs an explicit retry. Space must not consume the timeline in darkness.
test("terminal preview failure preserves explicit retry and does not inherit autoplay", async ({ page, request }) => {
  test.setTimeout(90_000);
  const id = "terminal-preview-" + crypto.randomUUID();
  const endpoint = "/api/v1/projects/" + id;
  const fixture = await (await request.get("/api/v1/projects/e2e-fixture")).json();
  const [red, , blue] = fixture.sequence.tracks[0].clips;
  const created = await request.post("/api/v1/projects", { data: { projectId: id, name: id, width: 160, height: 90, fps: 15 } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const at = (num: number) => ({ num, den: 1 });
  for (const [clip, start, end] of [[red, 0, 3], [blue, 8, 11]] as const) {
    const response = await request.post(endpoint + "/commands", { data: {
      type: "clip.insert", commandId: crypto.randomUUID(),
      expectedRevision: (await (await request.get(endpoint)).json()).revision,
      payload: { clipId: "clip-" + start, trackId: "v", ...(start === 0 ? { createTrackKind: "video" } : {}),
        sourcePath: clip.assetRef.sourcePath, timelineStart: at(start), timelineEnd: at(end) },
    } });
    expect(response.ok(), await response.text()).toBeTruthy();
  }
  const project = await (await request.get(endpoint)).json();
  const sourcePath = project.sequence.tracks[0].clips.find((clip: { id: string }) => clip.id === "clip-8").assetRef.sourcePath;
  let failed = true, decodedFrameResponses = 0;
  await page.route(`**/projects/${id}/preview-jobs`, route => route.fulfill({ status: 404, json: {} }));
  await page.route(url => url.pathname === endpoint + "/preview-window" && Number(url.searchParams.get("index")) >= 4,
    route => failed ? route.fulfill({ status: 422, json: { error: { message: "terminal renderer failure" } } }) : route.continue());
  await page.route(url => url.pathname === endpoint + "/source-media" && url.searchParams.get("path") === sourcePath,
    route => failed ? route.fulfill({ status: 422, json: { error: { message: "terminal source failure" } } }) : route.continue());
  await page.route(url => url.pathname === endpoint + "/preview-frame" && Number(url.searchParams.get("t")) >= 8,
    route => failed ? route.fulfill({ status: 422, json: { error: { message: "terminal renderer failure" } } }) : route.continue());
  page.on("response", response => {
    if (response.url().includes(endpoint + "/preview-frame?") && response.status() === 200 && Number(new URL(response.url()).searchParams.get("t")) >= 8)
      decodedFrameResponses++;
  });
  const ruler = page.getByRole("slider", { name: "时间线播放头", exact: true });
  const clock = async () => Number(await ruler.getAttribute("aria-valuenow"));
  const image = page.getByRole("img", { name: "时间线预览帧", exact: true });
  const pixel = async () => image.evaluate((img: HTMLImageElement) => {
    if (!img.complete || !img.naturalWidth) return null;
    const canvas = document.createElement("canvas"); canvas.width = 160; canvas.height = 90;
    const ctx = canvas.getContext("2d")!; ctx.drawImage(img, 0, 0, 160, 90);
    return [...ctx.getImageData(80, 45, 1, 1).data];
  });
  await page.goto("/");
  await page.getByRole("button", { name: "打开工程 " + id, exact: true }).click();
  await expect.poll(() => page.locator(".player__interactive-scene").evaluate((canvas: HTMLCanvasElement) => {
    const [r,g,b] = canvas.getContext("2d")!.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
    return r > 200 && g < 40 && b < 40;
  })).toBe(true);
  await page.getByRole("button", { name: "适应工程", exact: true }).click();
  const { x, y, pixelsPerSecond } = await ruler.evaluate(element => {
    const box = element.getBoundingClientRect();
    const marks = Array.from(element.querySelectorAll(".timeline-ruler__label")).map(label =>
      ({ seconds: Number(label.textContent), x: Number.parseFloat(label.parentElement!.style.left) }));
    const mark = marks.find(candidate => candidate.seconds > 0 && candidate.x > 0);
    if (!mark) throw new Error("Ruler requires one numeric nonzero time mark");
    return { x: box.left, y: box.top + box.height / 2, pixelsPerSecond: mark.x / mark.seconds };
  });
  await page.mouse.click(x + 8.2 * pixelsPerSecond, y);
  await expect.poll(async () => Math.abs(await clock() - 8.2)).toBeLessThan(.15);
  const failure = page.locator(".player__preview-error[role='alert']");
  const retry = failure.getByRole("button", { name: "重试预览", exact: true });
  await expect(failure).toContainText("terminal renderer failure", { timeout: 15000 });
  await expect(image).toHaveCount(0);
  const stopped = await clock();
  await ruler.focus(); await page.keyboard.press("Space");
  // Observe the actual transport not just the button label.
  await page.waitForTimeout(600);
  expect(Math.abs(await clock() - stopped)).toBeLessThan(.08);
  await expect(page.getByRole("button", { name: "播放", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(retry).toBeVisible();

  // Repair returns real FFmpeg PNGs without any synthetic drawn frame.
  failed = false;
  await retry.click();
  await expect(image).toBeVisible();
  await expect.poll(async () => {
    const p = await pixel();
    return !!p && p[0] < 40 && p[1] < 40 && p[2] > 200;
  }).toBe(true);
  await page.waitForTimeout(600);
  expect(Math.abs(await clock() - stopped)).toBeLessThan(.08);
  const priorFrames = decodedFrameResponses;
  await ruler.focus(); await page.keyboard.press("Space");
  await expect.poll(clock).toBeGreaterThan(stopped + .15);
  await expect.poll(() => decodedFrameResponses).toBeGreaterThan(priorFrames);
  expect((await (await request.get(endpoint)).json()).revision).toEqual(project.revision);
});
