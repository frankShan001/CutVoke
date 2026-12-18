import { execFileSync } from "node:child_process";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

type Project = {
  revision: string;
  sequence: {
    id: string;
    tracks: Array<{ clips: Array<{ id: string; assetRef: {sourcePath: string};
      effects: Array<{ effectId: string }> }> }>;
  };
};
const apiPath = (id: string) => `/api/v1/projects/${encodeURIComponent(id)}`;

async function readProject(request: APIRequestContext, id: string): Promise<Project> {
  const response = await request.get(apiPath(id));
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function apply(request: APIRequestContext, id: string, type: string, payload: object): Promise<Project> {
  const current = await readProject(request, id);
  const response = await request.post(`${apiPath(id)}/commands`, {
    data: {
      type, payload, expectedRevision: current.revision,
      commandId: `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      actor: { kind: "human", id: "browser-test" },
    },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return readProject(request, id);
}

async function createProject(
  request: APIRequestContext,
  width = 160,
  height = 90,
): Promise<{ id: string; name: string; sources: string[] }> {
  const fixture = await readProject(request, "e2e-fixture");
  const sources = fixture.sequence.tracks[0].clips.map((clip) => clip.assetRef.sourcePath);
  const id = `browser-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const name = `回归 ${id}`;
  const response = await request.post("/api/v1/projects", {
    data: { projectId: id, name, width, height, fps: 15 },
  });
  expect(response.status(), await response.text()).toBe(201);
  await apply(request, id, "track.add", { trackId: "v1", kind: "video" });
  for (const [index, sourcePath] of sources.entries()) {
    await apply(request, id, "clip.insert", {
      trackId: "v1", clipId: `color-${index}`, sourcePath,
      timelineStart: { num: index * 5, den: 1 },
      timelineEnd: { num: (index + 1) * 5, den: 1 },
    });
  }
  await apply(request, id, "caption.add", {
    captionId: "caption-one", text: "原字幕",
    start: { num: 1, den: 1 }, end: { num: 3, den: 1 },
  });
  return { id, name, sources };
}

async function openProject(page: Page, name: string, repair = false): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: `打开工程 ${name}` }).click();
  if (repair) await page.getByRole("button", { name: "进入工程修复" }).click();
  await expect(page.getByRole("heading", { name: "时间线" })).toBeVisible({ timeout: 30_000 });
}

const gray = "cutvoke.fx.grayscale";
const decodePng = (input: Buffer) => execFileSync("ffmpeg", ["-v","error","-i","pipe:0","-pix_fmt","rgb24",
  "-c:v","rawvideo","-threads","1","-f","rawvideo","pipe:1"], {input, maxBuffer:3_000_000, timeout:15_000});

for (const [width, height] of [[160, 90], [90, 160]]) {
  test(`Viewer grayscale try-on is read-only until Apply (${width}x${height})`, async ({ page, request }) => {
    const { id, name } = await createProject(request, width, height);
    await openProject(page, name);
    const clip = page.locator(".clip-block").filter({ hasText: "red.mp4" });
    await clip.click();
    const ruler = page.getByRole("slider", { name: "时间线播放头" });
    const rulerBox = (await ruler.boundingBox())!;
    await page.mouse.click(rulerBox.x + 60, rulerBox.y + rulerBox.height / 2);
    await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeGreaterThan(1);
    const before = await readProject(request, id);
    const writes: Array<Record<string, unknown>> = [];
    const trials: Array<Record<string, unknown>> = [];
    page.on("request", req => {
      if (req.method() !== "POST") return;
      if (req.url().endsWith(`${apiPath(id)}/commands`)) writes.push(req.postDataJSON());
      if (req.url().endsWith(`${apiPath(id)}/interactive-frame`) &&
          req.postDataJSON().expectedRevision) trials.push(req.postDataJSON());
    });
    const trigger = page.getByRole("button", { name: "试用黑白滤镜", exact: true });
    await trigger.focus();
    await trigger.press("Enter");
    const dialog = page.getByRole("dialog", { name: "试用黑白滤镜" });
    const frame = page.locator(".player__filter-trial-frame");
    const candidate = dialog.getByRole("button", { name: "试用", exact: true });
    const current = dialog.getByRole("button", { name: "当前", exact: true });
    await expect(candidate).toHaveAttribute("aria-pressed", "true", {timeout: 21_000});
    const readPixel = () => frame.evaluate(async (img: HTMLImageElement) => {
      await img.decode();
      const canvas = document.createElement("canvas"); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      return { rgb: [...ctx.getImageData(img.naturalWidth / 4, img.naturalHeight / 3, 1, 1).data],
        width: img.naturalWidth, height: img.naturalHeight, url: img.src };
    });
    const treated = await readPixel();
    expect(treated.width / treated.height).toBeCloseTo(width / height, 1);
    expect(Math.max(...treated.rgb.slice(0, 3)) - Math.min(...treated.rgb.slice(0, 3))).toBeLessThan(5);
    await page.screenshot({ path: test.info().outputPath("trial.png") });
    await current.click();
    const baseline = await readPixel();
    expect(baseline.rgb[0] - baseline.rgb[1]).toBeGreaterThan(100);
    expect(baseline.url).not.toBe(treated.url);
    await page.screenshot({ path: test.info().outputPath("current.png") });
    expect(trials).toHaveLength(2);
    expect(trials.map(x => x.expectedRevision)).toEqual([before.revision, before.revision]);
    expect(trials[0].t).toBe(trials[1].t);
    expect(trials[0].commands).toEqual([]);
    expect(trials[1].commands).toEqual([{type:"effect.add",payload:{clipId:"color-0",effectId:gray,params:{strength:1}}}]);
    expect(writes).toHaveLength(0);
    expect(await readProject(request, id)).toEqual(before);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await readProject(request, id)).toEqual(before);
    expect(writes).toHaveLength(0);

    // The comparison session is invalidated by seek even if the playhead
    // remains inside the same clip. Reopening uses only the new owner.
    await trigger.click();
    await expect(dialog).toBeVisible();
    await ruler.press("ArrowRight");
    await expect(dialog).toHaveCount(0);
    expect(writes).toHaveLength(0);
    await trigger.click();
    const applyButton = dialog.getByRole("button", { name: "应用", exact: true });
    await expect(applyButton).toBeEnabled({timeout: 21_000});
    await candidate.click();
    const shownPng = Buffer.from(await frame.evaluate(async (img: HTMLImageElement) =>
      Array.from(new Uint8Array(await (await fetch(img.src)).arrayBuffer()))));
    const reviewed = trials.at(-1)!;
    await applyButton.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({type:"effect.add",expectedRevision:before.revision,
      payload:{clipId:"color-0",effectId:gray,params:{strength:1}}});
    const grayscale = () => readProject(request, id).then(p =>
      p.sequence.tracks[0].clips.find(c => c.id === "color-0")?.effects.filter(e => e.effectId === gray).length ?? 0);
    await expect.poll(grayscale).toBe(1);
    const committed = await readProject(request,id);
    const actualFrame = await request.post(`${apiPath(id)}/interactive-frame`, {data:{
      t:reviewed.t, maximum:reviewed.maximum, bakedTitles:true,
      expectedRevision:committed.revision, expectedSequenceId:committed.sequence.id, commands:[],
    }});
    expect(actualFrame.status()).toBe(200);
    expect(decodePng(await actualFrame.body()).equals(decodePng(shownPng))).toBe(true);
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await expect.poll(grayscale).toBe(0);
    await page.getByRole("button", { name: "重做", exact: true }).click();
    await expect.poll(grayscale).toBe(1);
    await page.reload();
    await page.getByRole("button", { name: `打开工程 ${name}`, exact: true }).click();
    await expect(page.getByRole("heading", { name: "时间线" })).toBeVisible();
    expect(await grayscale()).toBe(1);
  });
}

test("reviewed frame rejects stale revision or sequence and includes fresh baked captions", async ({ request }) => {
  const { id } = await createProject(request);
  const send = (expectedRevision: string, expectedSequenceId: string, trial = false) =>
    request.post(`${apiPath(id)}/interactive-frame`, {data:{t:1.5,maximum:640,bakedTitles:true,
      expectedRevision, expectedSequenceId, commands: trial ? [{ type:"effect.add", payload:{clipId:"color-0",effectId:gray,params:{strength:1}} }] : [] }});
  const before = await readProject(request,id);
  const sequenceId = before.sequence.id;
  const eventsUrl = `${apiPath(id)}/events?since=0`;
  const history = await (await request.get(eventsUrl)).json();
  const old = await send(before.revision,sequenceId);
  const oldTrial = await send(before.revision,sequenceId,true);
  expect(old.status()).toBe(200); expect(oldTrial.status()).toBe(200);
  // A caption trial has the same project revision and visual identity as
  // the baseline. It must not reuse the warm baseline PNG.
  const captionTrial = await request.post(`${apiPath(id)}/interactive-frame`, {data:{
    t:1.5, maximum:640, bakedTitles:true, expectedRevision:before.revision,
    expectedSequenceId:sequenceId, commands:[{type:"caption.update",
      payload:{captionId:"caption-one",text:"TEST ONLY GLYPHS 123456789"}}],
  }});
  expect(captionTrial.status()).toBe(200);
  const a = decodePng(await old.body()), b = decodePng(await captionTrial.body());
  expect(a.length).toBe(b.length);
  expect([...a.subarray(0,3)]).toEqual([...b.subarray(0,3)]);
  let changed = 0;
  for (let offset = 0; offset < a.length; offset += 3)
    if (Math.max(...[0,1,2].map(i => Math.abs(a[offset+i]-b[offset+i]))) > 35) changed += 1;
  expect(changed).toBeGreaterThan(16);
  expect(await (await request.get(eventsUrl)).json()).toEqual(history);
  expect(await readProject(request,id)).toEqual(before);
  expect(await (await send(before.revision,sequenceId)).body()).toEqual(await old.body());
  const updated = await apply(request,id,"caption.patch",{updates:[{captionId:"caption-one",text:"Updated caption 12345"}]});
  expect((await send(before.revision,sequenceId)).status()).toBe(409);
  expect((await send(updated.revision,sequenceId+"-other")).status()).toBe(409);
  const fresh = await send(updated.revision,sequenceId);
  const freshTrial = await send(updated.revision,sequenceId,true);
  expect(fresh.status()).toBe(200); expect(freshTrial.status()).toBe(200);
  expect(await fresh.body()).not.toEqual(await old.body());
  expect(await freshTrial.body()).not.toEqual(await oldTrial.body());
  expect(await readProject(request,id)).toEqual(updated);
});

test("a late cancelled A frame cannot take over a new A after trying B", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page,name);
  const before = await readProject(request,id);
  const trigger = page.getByRole("button",{name:"试用黑白滤镜",exact:true});
  const dialog = page.getByRole("dialog",{name:"试用黑白滤镜"});
  const marked = page.locator(".player__filter-trial-frame");
  const ruler = page.getByRole("slider",{name:"时间线播放头"});
  const xy = (await ruler.boundingBox())!;
  let held = false;
  let release = () => {};
  const gate = new Promise<void>(res => { release = res; });
  const candidates: string[] = [];
  let didDeliver = () => {};
  const delivered = new Promise<void>(res => { didDeliver = res; });
  await page.route("**/interactive-frame", async route => {
    const body = route.request().postDataJSON();
    if (!body.expectedRevision || !body.commands?.length) return route.continue();
    candidates.push(body.commands[0].payload.clipId);
    if (candidates.length !== 1) return route.continue();
    const real = await route.fetch();
    expect(real.status()).toBe(200);
    held = true;
    await gate;
    // A bad, delayed response from the cancelled visit must not replace the
    // healthy image, change ownership or expose an error on the new visit.
    try { await route.fulfill({status:200,contentType:"image/png",body:"stale A"}); }
    catch { /* Chromium may already have aborted the connection. */ }
    finally { didDeliver(); }
  });
  try {
    await page.locator(".clip-block").filter({hasText:"red.mp4"}).click();
    await page.mouse.click(xy.x+40,xy.y+xy.height/2);
    await trigger.click();
    await expect.poll(() => held).toBe(true);
    await expect(dialog.getByRole("button",{name:"应用",exact:true})).toBeDisabled();
    await page.locator(".clip-block").filter({hasText:"green.mp4"}).click();
    await page.mouse.click(xy.x+240,xy.y+xy.height/2);
    await trigger.click();
    await expect(marked).toBeVisible();
    await page.locator(".clip-block").filter({hasText:"red.mp4"}).click();
    await page.mouse.click(xy.x+40,xy.y+xy.height/2);
    await trigger.click();
    await expect(marked).toBeVisible();
    const latest = await marked.getAttribute("src");
    release();
    await delivered;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await expect(marked).toHaveAttribute("src",latest!);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    expect(candidates).toEqual(["color-0","color-1","color-0"]);
    expect(await readProject(request,id)).toEqual(before);
  } finally { release(); }
});

test("Viewer discards a trial on a background edit and does not block playback", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page,name);
  const red = page.locator(".clip-block").filter({hasText:"red.mp4"});
  await red.click();
  const trigger = page.getByRole("button",{name:"试用黑白滤镜",exact:true});
  const dialog = page.getByRole("dialog",{name:"试用黑白滤镜"});
  await trigger.click();
  await expect(dialog.getByRole("button",{name:"应用",exact:true})).toBeEnabled({timeout:21_000});
  const updated = await apply(request,id,"caption.patch",{updates:[{captionId:"caption-one",text:"Another editor changed this"}]});
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".player__filter-trial-frame")).toHaveCount(0);
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(dialog.getByRole("button",{name:"应用",exact:true})).toBeEnabled({timeout:21_000});
  await page.getByRole("button",{name:"播放",exact:true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button",{name:"暂停",exact:true})).toBeVisible();
  expect(await readProject(request,id)).toEqual(updated);
});

test("an Agent lease clears the ready trial and leaves the project unchanged", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page,name);
  await page.locator(".clip-block").filter({ hasText:"red.mp4" }).click();
  const before = await readProject(request,id);
  const trigger = page.getByRole("button",{name:"试用黑白滤镜",exact:true});
  const dialog = page.getByRole("dialog",{name:"试用黑白滤镜"});
  await trigger.click();
  await expect(dialog.getByRole("button",{name:"应用",exact:true})).toBeEnabled({timeout:21_000});
  let commits = 0;
  page.on("request", req => { if (req.method() === "POST" && req.url().endsWith(`${apiPath(id)}/commands`)) commits++; });
  const acquired = await request.post(`${apiPath(id)}/edit-lock`,{data:{owner:"viewer-lease-fixture",ttlSeconds:30}});
  expect(acquired.ok()).toBe(true);
  const { lease } = await acquired.json();
  try {
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toHaveCount(0);
    expect(commits).toBe(0);
    expect(await readProject(request,id)).toEqual(before);
  } finally {
    await request.post(`${apiPath(id)}/edit-lock/release`,{data:{leaseId:lease.leaseId}});
  }
});

test("reviewed cache keeps exact playhead times within the same legacy frame bucket", async ({ page, request }) => {
  const { id } = await createProject(request);
  const fixture = await readProject(request,id);
  const path = fixture.sequence.tracks[0].clips[0].assetRef.sourcePath;
  for (const clipId of ["color-0","color-1","color-2"]) await apply(request,id,"clip.remove",{clipId});
  await apply(request,id,"clip.insert",{trackId:"v1",clipId:"boundary",sourcePath:path,
    timelineStart:{num:0,den:1},timelineEnd:{num:61,den:30}});
  const before = await readProject(request,id);
  await page.goto(apiPath(id));
  // The legacy HTTP 204 serializer writes an empty JSON body. Chromium
  // fetch observes the status; Playwright's Node parser rejects that body.
  const send = (t: number) => page.evaluate(async ({url, payload}) => {
    const response = await fetch(url, {method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify(payload)});
    return { status:response.status, png:response.status === 200
      ? Array.from(new Uint8Array(await response.arrayBuffer())) : [] };
  }, {url:`${apiPath(id)}/interactive-frame`, payload:{
    t, maximum:640, expectedRevision:before.revision, expectedSequenceId:before.sequence.id, commands:[],
  }});
  // Coverage ends at 2.0333…, within a 15fps legacy cache bucket.
  const covered = 2.01, uncovered = 2.05;
  expect(Math.trunc(covered * 15)).toBe(Math.trunc(uncovered * 15));
  const first = await send(covered);
  expect(first.status).toBe(200);
  const pixels = decodePng(Buffer.from(first.png));
  expect(pixels[0]-pixels[2]).toBeGreaterThan(150);
  expect((await send(uncovered)).status).toBe(204);
  const again = await send(covered);
  expect(again.status).toBe(200);
  expect(decodePng(Buffer.from(again.png)).equals(pixels)).toBe(true);
  expect(await readProject(request,id)).toEqual(before);
});
