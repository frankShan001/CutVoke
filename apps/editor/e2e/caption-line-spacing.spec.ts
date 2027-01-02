import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

// The ordinary caption command does not expose lineSpacing. Create actual
// current-format offline projects with this supported persisted style field,
// then open them through the editor's real directory workflow.
test("explicit multiline caption spacing preserves the editable bottom row and matches baked preview/export", async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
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
    "for spacing,key in [(1.15,'spacing115'),(1.75,'spacing175')]:",
    " with DirectoryProjectStore(root/key,create_id=key,name=key) as store:",
    "  service=EditService(store); project=service.create_project(key,width=1080,height=1920,fps=Rational.of(24))",
    "  service.execute(Command(type='clip.insert',payload={'trackId':'video','createTrackKind':'video','sourcePath':str(image),'timelineStart':{'num':0,'den':1},'timelineEnd':{'num':2,'den':1}},command_id=key,project_id=key,expected_revision=project.revision,actor=Actor('test','spacing')))",
    "  project=service.get_project(key)",
    "  project.sequence.captions.append(Caption('test-cap',text,Rational.of(0),Rational.of(2),fontSize=48,x=.5,y=.45,scale=1,rotation=0,fontFamily='Noto Sans SC',lineSpacing=spacing,color='#ffffff',strokeWidth=0,shadow=0))",
    "  store.save(project); project=service.get_project(key)",
    "  renderer=RenderService(); preview=root/(key+'.png'); exported=root/(key+'.mp4')",
    "  renderer.extract_frame(project,0,str(preview)); renderer.render(project,str(exported),quality='low')",
    "  rgb=subprocess.run(['ffmpeg','-v','error','-i',str(exported),'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],capture_output=True,check=True,timeout=30).stdout",
    "  out.append({'key':key,'spacing':spacing,'preview':bands(Image.open(preview).convert('RGB').load()),'export':bands(Image.frombytes('RGB',(1080,1920),rgb).load())})",
    "print(json.dumps(out))",
  ].join("\n"), root, text], { cwd: resolve("../.."), encoding: "utf8", timeout: 90_000 })) as Array<{
    key: string; spacing: number; preview: number[]; export: number[];
  }>;
  const dom: number[][] = [];
  for (const result of results) {
    await page.goto("/");
    await page.getByRole("textbox", { name: "工程目录路径", exact: true }).fill(join(root, result.key, "project.cutvoke"));
    await page.getByRole("button", { name: "打开工程目录", exact: true }).click();
    await expect(page.getByRole("heading", { name: "时间线", exact: true })).toBeVisible({ timeout: 30_000 });
    const response = await request.get(`/api/v1/projects/${result.key}`);
    expect(response.ok()).toBeTruthy();
    const stored = await response.json();
    expect(stored.sequence.captions[0].lineSpacing).toBe(result.spacing);
    const caption = page.locator(".caption-overlay__text");
    await expect(caption).toBeVisible();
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
    await page.locator(".caption-overlay").screenshot({ path: testInfo.outputPath(result.key + "-editable.png") });
    await page.getByRole("button", { name: "返回工程列表", exact: true }).click();
  }
  await testInfo.attach("caption-spacing-observations", {
    body: JSON.stringify({ native: results, editable: dom }, null, 2), contentType: "application/json",
  });
  const delta = (rows: number[][]) => rows[1].map((y, index) => y - rows[0][index]);
  for (const key of ["preview", "export"] as const) {
    const native = results.map(r => r[key]);
    expect(native.every(rows => rows.length === 2)).toBeTruthy();
    const [upper, bottom] = delta(native);
    expect(Math.abs(upper + 64)).toBeLessThanOrEqual(2);
    expect(Math.abs(bottom)).toBeLessThanOrEqual(2);
  }
  const [upper, bottom] = delta(dom);
  expect(Math.abs(upper - delta(results.map(r => r.preview))[0]), JSON.stringify({ native: results, editable: dom })).toBeLessThanOrEqual(5);
  expect(Math.abs(bottom)).toBeLessThanOrEqual(5);
});
