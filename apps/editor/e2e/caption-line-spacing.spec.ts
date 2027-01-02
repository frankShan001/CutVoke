import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

// The ordinary caption command does not expose lineSpacing. Create actual
// current-format offline projects with this supported persisted style field,
// then open them through the editor's real directory workflow.
test("explicit multiline caption spacing preserves the editable bottom row and matches baked preview/export", async ({ page, request }, testInfo) => {
  test.setTimeout(180_000);
  const root = testInfo.outputPath("caption-spacing-fixtures");
  mkdirSync(root, { recursive: true });
  const text = "清晨微风\n穿过山海";
  const results = JSON.parse(execFileSync("python", ["-c", [
    "import json,sys,subprocess",
    "from pathlib import Path",
    "from PIL import Image",
    "from cutvoke.domain.model import Caption",
    "from cutvoke.domain.protocol import Actor,Command",
    "from cutvoke.domain.rational import Rational",
    "from cutvoke.editing.service import EditService",
    "from cutvoke.storage.project_directory import DirectoryProjectStore",
    "from cutvoke.rendering.render import RenderService",
    "root=Path(sys.argv[1]); text=sys.argv[2]",
    "image=root/'black.png'; Image.new('RGB',(1080,1920)).save(image)",
    "def bands(pixels):",
    " rows=[y for y in range(1920) if sum(1 for x in range(1080) if min(pixels[x,y])>180)>5]",
    " groups=[]",
    " for y in rows:",
    "  if not groups or y>groups[-1][-1]+1: groups.append([])",
    "  groups[-1].append(y)",
    " return [(r[0]+r[-1])/2 for r in groups]",
    "out=[]",
    "for spacing,key in [(1.15,'spacing115'),(1.75,'spacing175'),(0.65,'spacing065'),(1.0,'spacingdefault')]:",
    " with DirectoryProjectStore(root/key,create_id=key,name=key) as store:",
    "  service=EditService(store); project=service.create_project(key,width=1080,height=1920,fps=Rational.of(24))",
    "  service.execute(Command(type='clip.insert',payload={'trackId':'video','createTrackKind':'video','sourcePath':str(image),'timelineStart':{'num':0,'den':1},'timelineEnd':{'num':2,'den':1}},command_id=key,project_id=key,expected_revision=project.revision,actor=Actor('test','spacing')))",
    "  project=service.get_project(key)",
    "  project.sequence.captions.append(Caption('test-cap',text,Rational.of(0),Rational.of(2),fontSize=48,x=.5,y=.45,scale=1,rotation=0,fontFamily='Noto Sans SC',lineSpacing=spacing,color='#ffffff',strokeWidth=0,shadow=0))",
    "  store.save(project); project=service.get_project(key)",
    "  if key in ('spacing065','spacingdefault'):",
    "   out.append({'key':key,'spacing':spacing,'preview':[],'export':[]}); continue",
    "  renderer=RenderService(); preview=root/(key+'.png'); exported=root/(key+'.mp4')",
    "  renderer.extract_frame(project,0,str(preview)); renderer.render(project,str(exported),quality='low')",
    "  rgb=subprocess.run(['ffmpeg','-v','error','-i',str(exported),'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],capture_output=True,check=True,timeout=30).stdout",
    "  out.append({'key':key,'spacing':spacing,'preview':bands(Image.open(preview).convert('RGB').load()),'export':bands(Image.frombytes('RGB',(1080,1920),rgb).load())})",
    "print(json.dumps(out))",
  ].join("\n"), root, text], { cwd: resolve("../.."), encoding: "utf8", timeout: 90_000 })) as Array<{
    key: string; spacing: number; preview: number[]; export: number[];
  }>;
  const openFixture = async (key: string) => {
    await page.goto("/");
    await page.getByRole("textbox", { name: "工程目录路径", exact: true }).fill(join(root, key, "project.cutvoke"), { timeout: 15_000 });
    await page.getByRole("button", { name: "打开工程目录", exact: true }).click({ timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "时间线", exact: true })).toBeVisible({ timeout: 30_000 });
  };
  const dom: number[][] = [];
  for (const result of results) {
    await openFixture(result.key);
    const response = await request.get(`/api/v1/projects/${result.key}`);
    expect(response.ok()).toBeTruthy();
    const stored = await response.json();
    expect(stored.sequence.captions[0].lineSpacing).toBe(result.spacing);
    const caption = page.locator(".caption-overlay__text");
    await expect(caption).toBeVisible();
    await expect(caption.locator(".caption-overlay__row")).toHaveCount(result.spacing === 1 ? 0 : 2);
    await page.evaluate(() => document.fonts.ready);
    // Use the real laid-out text ranges, normalized to project pixels. The
    // two variants have identical glyphs, so font rasterization offsets cancel.
    const rows = await caption.evaluate(el => {
      const overlay = el.closest(".caption-overlay")!.getBoundingClientRect();
      const scale = 1920 / overlay.height;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const centers: number[] = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const chars = node.textContent || "";
        for (let index = 0; index < chars.length; index++) {
          if (chars[index] === "\n") continue;
          const range = document.createRange();
          range.setStart(node, index); range.setEnd(node, index + 1);
          const rect = range.getBoundingClientRect();
          if (rect.width > 0) centers.push((rect.top + rect.height / 2 - overlay.top) * scale);
        }
      }
      // The short authored rows each have exactly four characters.
      return [centers.slice(0, 4), centers.slice(4, 8)].map(row => row.reduce((a, b) => a + b, 0) / row.length);
    });
    dom.push(rows);
    // Also anchor the absolute pitch, not merely the change between fixtures.
    // The default caption remains on the original 1.2em browser layout.
    const expectedPitch = result.spacing === 1
      ? Math.round(48 * 1920 / 1080) * 1.2
      : Math.round(48 * 1920 / 1080 * result.spacing * 1.25);
    expect(Math.abs(rows[1] - rows[0] - expectedPitch), JSON.stringify({ result, rows })).toBeLessThanOrEqual(5);
    await page.locator(".caption-overlay").screenshot({ path: testInfo.outputPath(result.key + "-editable.png") });
    await page.getByRole("button", { name: "返回工程列表", exact: true }).click();
  }
  console.log("[caption-spacing] " + JSON.stringify({ native: results, editable: dom }));
  await testInfo.attach("caption-spacing-observations", {
    body: JSON.stringify({ native: results, editable: dom }, null, 2), contentType: "application/json",
  });
  const delta = (rows: number[][]) => rows[1].map((y, index) => y - rows[0][index]);
  for (const key of ["preview", "export"] as const) {
    const native = results.slice(0, 2).map(r => r[key]);
    expect(native.every(rows => rows.length === 2)).toBeTruthy();
    const [upper, bottom] = delta(native);
    expect(Math.abs(upper + 64)).toBeLessThanOrEqual(2);
    expect(Math.abs(bottom)).toBeLessThanOrEqual(2);
  }
  const [upper, bottom] = delta(dom);
  expect(Math.abs(upper - delta(results.slice(0, 2).map(r => r.preview))[0]), JSON.stringify({ native: results, editable: dom })).toBeLessThanOrEqual(5);
  expect(Math.abs(bottom)).toBeLessThanOrEqual(5);
  // Compact custom spacing is allowed to overlap; the last baseline stays
  // anchored. Default spacing and single-line captions retain the old path.
  expect(Math.abs(dom[2][1] - dom[0][1])).toBeLessThanOrEqual(5);
  const update = async (payload: object, commandId: string) => {
    const before = await (await request.get("/api/v1/projects/spacing065")).json();
    const response = await request.post("/api/v1/projects/spacing065/commands", { data: {
      type: "caption.update", payload: { captionId: "test-cap", ...payload },
      expectedRevision: before.revision, commandId, actor: { kind: "human", id: "spacing-test" },
    } });
    expect(response.ok(), await response.text()).toBeTruthy();
    const current = await (await request.get("/api/v1/projects/spacing065")).json();
    expect(current.sequence.captions[0].lineSpacing).toBe(0.65);
  };
  const r = (num: number, den = 1) => ({ num, den });
  await update({
    text: "清晨\r\n\r\n山海", animInStyle: "typewriter", animIn: 900, wordHighlightColor: "#ff0000",
    words: [
      { text: "清晨", start: r(0), end: r(1, 2) },
      { text: "山海", start: r(9, 10), end: r(8, 5) },
    ],
  }, "spacing-typewriter");
  await openFixture("spacing065");
  const ruler = page.getByRole("slider", { name: "时间线播放头" });
  await ruler.press("Home");
  const row = page.locator(".caption-overlay__row");
  await expect(row).toHaveCount(3);
  await expect(row.nth(0)).toHaveText("清");
  await expect(row.nth(1)).toHaveText("");
  await expect(row.nth(2)).toHaveText("");
  await expect(row.nth(0).locator("span")).toHaveCSS("color", "rgb(255, 0, 0)");
  const positions = () => row.evaluateAll(elements => {
    const overlay = elements[0].closest(".caption-overlay")!.getBoundingClientRect();
    return elements.map(el => {
      const box = el.getBoundingClientRect();
      return (box.top + box.height / 2 - overlay.top) * 1920 / overlay.height;
    });
  });
  const early = await positions();
  for (let i = 0; i < 3; i++) await ruler.press("PageUp");
  await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeCloseTo(1.25, 4);
  await expect(row.nth(0)).toHaveText("清晨");
  await expect(row.nth(1)).toHaveText("");
  await expect(row.nth(2)).toHaveText("山海");
  await expect(row.nth(2).locator("span")).toHaveCSS("color", "rgb(255, 0, 0)");
  const late = await positions();
  console.log("[caption-spacing-typewriter] " + JSON.stringify({ early, late }));
  expect(Math.abs(late[2] - late[0] - 2 * Math.round(48 * 1920 / 1080 * 0.65 * 1.25))).toBeLessThanOrEqual(5);
  for (let i = 0; i < 3; i++) expect(Math.abs(early[i] - late[i])).toBeLessThanOrEqual(5);
  await page.getByRole("button", { name: "返回工程列表", exact: true }).click();
  await update({ text: "单行字幕", words: [], animIn: 0, animInStyle: "none" }, "spacing-single-line");
  await openFixture("spacing065");
  await expect(page.locator(".caption-overlay__text")).toHaveText("单行字幕");
  await expect(row).toHaveCount(0);
});
