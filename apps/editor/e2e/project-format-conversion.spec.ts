import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Actual old-format fixtures and HTTP backend; no route mocks. The Python
// helpers used here are the same fixtures checked by storage migration tests.
function fixture(kind: "directory" | "package") {
  const root = mkdtempSync(join(tmpdir(), "cutvoke-browser-format-"));
  const script = [
    "import json,runpy,sys", "from pathlib import Path", "root=Path(sys.argv[1])",
    kind === "directory" ? [
      "helper=runpy.run_path('tests/storage/test_project_format_migration.py')",
      "source=root/'legacy';source.mkdir()", "helper['make_legacy'](source/'project.sqlite')",
      "(source/'project.cutvoke').write_text(json.dumps({'format':'cutvoke.project-directory','version':1,'database':'project.sqlite','projectId':'p','rootPath':'/old/location'}))",
    ].join("\n") : [
      "helper=runpy.run_path('tests/storage/test_project_package_conversion.py')",
      "source,_=helper['old_package'](root,media=True)",
    ].join("\n"), "print(source)",
  ].join("\n");
  const path = execFileSync("python", ["-c", script, root], { cwd: resolve("../.."), encoding: "utf8" }).trim();
  return { path, root };
}
function fingerprint(path: string): Record<string, string> {
  if (!statSync(path).isDirectory()) return { package: createHash("sha256").update(readFileSync(path)).digest("hex") };
  return Object.fromEntries(readdirSync(path).sort().map(name => [name,
    createHash("sha256").update(readFileSync(join(path, name))).digest("hex")]));
}
for (const kind of ["directory", "package"] as const) {
  test(`legacy ${kind}: Close leaves source and catalogue unchanged; explicit conversion opens a new copy`, async ({ page, request }) => {
    test.setTimeout(90_000);
    const { path } = fixture(kind);
    const original = fingerprint(path);
    const ids = async () => {
      const response = await request.get("/api/v1/projects");
      expect(response.ok()).toBeTruthy();
      return ((await response.json()).projects as { id: string }[]).map(p => p.id).sort();
    };
    const before = await ids();
    await page.goto("/");
    const pathBox = page.getByRole("textbox", { name: kind === "directory" ? "工程目录路径" : "资源包路径", exact: true });
    const open = page.getByRole("button", { name: kind === "directory" ? "打开工程目录" : "解包打开", exact: true });
    await pathBox.fill(path);
    await open.click();
    const dialog = page.getByRole("dialog", { name: "旧工程需要转换" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("原工程保留不变");
    await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeFocused();
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(await ids()).toEqual(before);
    expect(fingerprint(path)).toEqual(original);
    await expect(page.getByRole("heading", { name: "时间线", exact: true })).toHaveCount(0);

    await open.click();
    await expect(dialog).toBeVisible();
    const endpoint = kind === "directory" ? "/project-directories/convert" : "/packages/format/convert";
    const converted = page.waitForResponse(response => response.url().endsWith(endpoint) && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "转换副本并打开", exact: true }).click();
    const response = await converted;
    const result = await response.json();
    expect(response.ok(), JSON.stringify(result)).toBeTruthy();
    expect(result.projectId).not.toBe("p");
    await expect(page.getByRole("heading", { name: "时间线", exact: true })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(await ids()).toEqual([...before, result.projectId].sort());
    expect(fingerprint(path)).toEqual(original);
    const project = await request.get(`/api/v1/projects/${encodeURIComponent(result.projectId)}`);
    expect(project.ok()).toBeTruthy();
    expect((await project.json()).schemaVersion).toBe("2");
    await page.screenshot({ path: test.info().outputPath(`${kind}-converted.png`) });
  });
}


for (const legacy of [false, true]) {
  test(`package with a missing effect reports its ID (${legacy ? "converted copy" : "current"})`, async ({ page, request }) => {
    test.setTimeout(90_000);
    const root = mkdtempSync(join(tmpdir(), "cutvoke-browser-package-effect-"));
    const effectId = "cutvoke.transition.test-recipient-effect";
    const script = [
      "import runpy,sys", "from pathlib import Path",
      "helper=runpy.run_path('tests/storage/test_project_package_conversion.py')",
      "old,new=helper['old_package'](Path(sys.argv[1]),media=True,external_effect=sys.argv[2])",
      legacy ? "print(old)" : "print(new)",
    ].join("\n");
    const path = execFileSync("python", ["-c", script, root, effectId],
      { cwd: resolve("../.."), encoding: "utf8" }).trim();
    const before = fingerprint(path);
    await page.goto("/");
    await page.getByRole("textbox", { name: "资源包路径", exact: true }).fill(path);
    await page.getByRole("button", { name: "解包打开", exact: true }).click();
    const notice = page.locator(legacy ? ".package-import-notice" : ".home__pack-warnings");
    if (legacy) {
      const dialog = page.getByRole("dialog", { name: "旧工程需要转换" });
      await dialog.getByRole("button", { name: "转换副本并打开", exact: true }).click();
      await expect(page.getByRole("heading", { name: "时间线", exact: true })).toBeVisible();
      // Preview fallback status must not hide the package warning.
      await expect(page.locator(".statusbar__msg--warn")).toContainText("连续预览失败，已切换到单帧预览");
    }
    await expect(notice).toContainText("效果引用已保留");
    await expect(notice.locator("bdi")).toHaveText(effectId);
    const projects = async () => (await (await request.get("/api/v1/projects")).json()).projects;
    const projectsBefore = await projects();
    const other = await page.context().newPage();
    await other.goto("/");
    const language = other.getByTestId("language-select");
    await language.selectOption("ja");
    await expect(notice).toContainText("エフェクトへの参照は保持されています");
    await language.selectOption("ar");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(notice).toContainText("تم الاحتفاظ بمراجعها");
    await expect(notice.locator("bdi")).toHaveText(effectId);
    await expect(notice.locator("bdi")).toHaveAttribute("dir", "ltr");
    expect(await projects()).toEqual(projectsBefore);
    await language.selectOption("zh-CN");
    await expect(notice).toContainText("效果引用已保留");
    await other.close();
    if (legacy) {
      await page.getByRole("button", { name: "返回工程列表", exact: true }).click();
      await page.getByRole("textbox", { name: "新工程名称", exact: true }).fill(`No package warnings ${root.slice(-6)}`);
      await page.getByRole("button", { name: "创建工程", exact: true }).click();
      await expect(page.getByRole("heading", { name: "时间线", exact: true })).toBeVisible();
      await expect(notice).toHaveCount(0);
    }
    expect(fingerprint(path)).toEqual(before);
  });
}

test("untyped and unsupported package warnings stay verbatim in a non-Chinese UI", async ({ page }) => {
  const { path } = fixture("package");
  const oldMessage = "工程引用了未安装的效果（已保留，安装对应效果后重启 CutVoke）：cutvoke.transition.legacy";
  const otherMessage = "Missing media: /takes/001 فيلم.mp4";
  await page.route("**/api/v1/packages/open", route => route.fulfill({ json: {
    projectId: "legacy-engine-fixture",
    name: "Legacy engine fixture",
    importedAssets: 0,
    warnings: [oldMessage, otherMessage],
    warningDetails: [
      { code: "FUTURE_WARNING", warningIndex: 1, effectIds: ["must-not-replace"] },
      { code: "MISSING_INSTALLED_EFFECTS", warningIndex: 2, effectIds: ["must-not-replace"] },
    ],
  } }));
  await page.goto("/");
  await page.getByRole("textbox", { name: "资源包路径", exact: true }).fill(path);
  const open = page.getByRole("button", { name: "解包打开", exact: true });
  // Enter at the package-open boundary so the fixture is inspected as current.
  await page.route("**/api/v1/packages/format/inspect", route => route.fulfill({ json: { status: "current" } }));
  await open.click();
  const warnings = page.locator(".home__pack-warnings");
  await expect(warnings.locator(".cv-hint")).toHaveText([oldMessage, otherMessage]);
  await page.getByTestId("language-select").selectOption("ja");
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(warnings.locator(".cv-hint")).toHaveText([oldMessage, otherMessage]);
  await expect(warnings.locator("bdi")).toHaveCount(0);
});
