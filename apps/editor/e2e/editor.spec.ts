import { hasBuiltinSticker, projectOutputPath, sameMediaContent } from "./projectDirectoryHelpers";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getBuiltinPackVersion } from "./resourcePackHelpers";

type Project = {
  projectId: string;
  revision: string;
  sequence: {
    tracks: Array<{ id: string; clips: Array<{
      id: string;
      assetRef: {
        sourcePath: string;
        resourceRef?: {
          resourceId: string; packId: string; packVersion: string;
          resourceVersion: string; sha256: string;
        };
      };
      timelineStart: { num: string; den: string };
      timelineEnd: { num: string; den: string };
      volume?: { num: string; den: string };
      speed?: { num: string; den: string };
      speedCurve?: {
        sourceDuration: { num: string; den: string };
        points: Array<{ at: { num: string; den: string }; speed: { num: string; den: string } }>;
      } | null;
      attachedToClipId?: string | null;
      effects: Array<{
        effectId: string;
        params?: Record<string, unknown>;
        range?: { start: { num: string; den: string }; end: { num: string; den: string } };
      }>;
      keyframes?: Record<string, Array<{ id: string; time: { num: string; den: string }; value: number }>>;
    }> }>;
    captions: Array<{
      id: string;
      text: string;
      align?: string;
      animInStyle?: "fade" | "scale" | "typewriter" | "none";
      wordHighlightColor?: string;
      words?: Array<{ text: string; start: { num: string; den: string }; end: { num: string; den: string } }>;
    }>;
  };
};

const apiPath = (id: string) => `/api/v1/projects/${encodeURIComponent(id)}`;

const imageFixture = fileURLToPath(new URL("../../../src/cutvoke/assets/stickers/decor_sparkles.png", import.meta.url));
const bgmFixture = fileURLToPath(new URL("../../../src/cutvoke/assets/audio/tech_minimal.wav", import.meta.url));

const seconds = (time: { num: string; den: string }) => Number(time.num) / Number(time.den);

function pythonSortedJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.map(pythonSortedJson).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}: ${pythonSortedJson(item)}`).join(", ")}}`;
  }
  throw new Error(`Cannot serialize ASR signature field: ${typeof value}`);
}

function sourceSignatureForTest(clip: Project["sequence"]["tracks"][number]["clips"][number]): string {
  const completeClip = clip as typeof clip & {
    sourceStart: { num: string; den: string };
    speed: { num: string; den: string };
    speedCurve?: unknown;
  };
  const path = resolve(completeClip.assetRef.sourcePath);
  const stat = statSync(path, { bigint: true });
  const state = {
    clipId: completeClip.id,
    path,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    timelineStart: completeClip.timelineStart,
    timelineEnd: completeClip.timelineEnd,
    sourceStart: completeClip.sourceStart,
    speed: completeClip.speed,
    speedCurve: completeClip.speedCurve ?? null,
  };
  return createHash("sha256").update(pythonSortedJson(state), "utf8").digest("hex");
}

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

async function openEffectLibrary(page: Page): Promise<void> {
  await expect(page.locator(".resource-effect-library:visible")).toBeVisible();
}

async function clipOrder(request: APIRequestContext, id: string): Promise<string[]> {
  const project = await readProject(request, id);
  return [...project.sequence.tracks[0].clips]
    .sort((a, b) => Number(a.timelineStart.num) / Number(a.timelineStart.den)
      - Number(b.timelineStart.num) / Number(b.timelineStart.den))
    .map((clip) => clip.id);
}

test("title and action safe guides map to landscape, portrait, and square canvases", async ({ page, request }) => {
  const landscape = await createProject(request, 1920, 1080);
  await openProject(page, landscape.name);
  const landscapeToggle = page.getByRole("button", { name: "切换标题安全区" });
  await landscapeToggle.click();
  let guides = page.locator(".player__title-safe-area");
  await expect(guides).toHaveAttribute("viewBox", "0 0 1920 1080");
  await expect(guides.locator('[data-guide="title-safe"]')).toHaveAttribute("x", "192");
  await expect(guides.locator('[data-guide="action-safe"]')).toHaveAttribute("x", "96");
  await landscapeToggle.click();
  await expect(guides).toHaveCount(0);

  const portrait = await createProject(request, 1080, 1920);
  await openProject(page, portrait.name);
  const toggle = page.getByRole("button", { name: "切换标题安全区" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  guides = page.locator(".player__title-safe-area");
  await expect(guides).toHaveAttribute("viewBox", "0 0 1080 1920");
  await expect(guides.locator('[data-guide="title-safe"]')).toHaveAttribute("x", "108");
  await expect(guides.locator('[data-guide="title-safe"]')).toHaveAttribute("y", "192");
  await expect(guides.locator('[data-guide="title-safe"]')).toHaveAttribute("width", "864");
  await expect(guides.locator('[data-guide="title-safe"]')).toHaveAttribute("height", "1536");
  await expect(guides.locator('[data-guide="action-safe"]')).toHaveAttribute("x", "54");
  await expect(guides.locator('[data-guide="action-safe"]')).toHaveAttribute("y", "96");
  await expect(guides.locator('[data-guide="action-safe"]')).toHaveAttribute("width", "972");
  await expect(guides.locator('[data-guide="action-safe"]')).toHaveAttribute("height", "1728");
  await toggle.click();
  await expect(guides).toHaveCount(0);

  const square = await createProject(request, 1080, 1080);
  await openProject(page, square.name);
  await page.getByRole("button", { name: "切换标题安全区" }).click();
  guides = page.locator(".player__title-safe-area");
  await expect(guides).toHaveAttribute("viewBox", "0 0 1080 1080");
  await expect(guides.locator('[data-guide="title-safe"]')).toHaveAttribute("y", "108");
  await expect(guides.locator('[data-guide="action-safe"]')).toHaveAttribute("y", "54");
});

test("click selects without moving; keyboard and pointer reorder whole clips with undo", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  const green = page.locator(".clip-block").filter({ hasText: "green.mp4" });
  const originalRevision = (await readProject(request, id)).revision;
  await green.click();
  expect((await readProject(request, id)).revision).toBe(originalRevision);
  await green.focus();
  await green.press("Alt+ArrowLeft");
  await expect.poll(() => clipOrder(request, id)).toEqual(["color-1", "color-0", "color-2"]);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(() => clipOrder(request, id)).toEqual(["color-0", "color-1", "color-2"]);

  const blue = page.locator(".clip-block").filter({ hasText: "blue.mp4" });
  const red = page.locator(".clip-block").filter({ hasText: "red.mp4" });
  // The database observes undo before the browser finishes rendering it.
  // Wait for the real drag target to reach its restored timeline position.
  await expect(red).toHaveCSS("left", "0px");
  const source = await blue.boundingBox();
  const target = await red.boundingBox();
  expect(source && target).toBeTruthy();
  await page.mouse.move(source!.x + source!.width / 2, source!.y + source!.height / 2);
  await page.mouse.down();
  await page.mouse.move(target!.x + target!.width / 4, target!.y + target!.height / 2, { steps: 12 });
  await expect(page.locator(".clip-block--ghost")).toBeVisible();
  await expect(page.locator(".timeline-insert-caret")).toBeVisible();
  await page.mouse.up();
  await expect.poll(() => clipOrder(request, id)).toEqual(["color-2", "color-0", "color-1"]);
  expect((await readProject(request, id)).sequence.tracks[0].clips).toHaveLength(3);
});

test("agent edit lease keeps the browser read-only while showing agent edits, then restores editing", async ({ page, request }) => {
  const { id, name, sources } = await createProject(request);
  await openProject(page, name);

  const acquiredResponse = await request.post(`${apiPath(id)}/edit-lock`, {
    data: { owner: "e2e-agent", ttlSeconds: 60 },
  });
  expect(acquiredResponse.ok(), await acquiredResponse.text()).toBeTruthy();
  const acquired = await acquiredResponse.json() as { locked: boolean; lease: { leaseId: string } };
  expect(acquired.locked).toBe(true);
  const leaseId = acquired.lease.leaseId;
  let agentRevision = "";

  try {
    const lockStatus = page.getByRole("status").filter({ hasText: "Agent 正在编辑" });
    await expect(lockStatus).toBeVisible();

    const green = page.locator(".clip-block").filter({ hasText: "green.mp4" });
    const before = (await readProject(request, id)).revision;
    await green.focus();
    await green.press("Alt+ArrowLeft");
    expect((await readProject(request, id)).revision).toBe(before);

    const sourcePath = sources[0];
    const payload = {
      trackId: "v1", clipId: "agent-added-clip", sourcePath,
      timelineStart: { num: 15, den: 1 }, timelineEnd: { num: 20, den: 1 },
    };
    const dryRunResponse = await request.post(`${apiPath(id)}/commands`, {
      data: {
        type: "clip.insert", payload, expectedRevision: before, dryRun: true,
        actor: { kind: "agent", id: "e2e-agent" },
      },
    });
    expect(dryRunResponse.ok(), await dryRunResponse.text()).toBeTruthy();
    const dryRun = await dryRunResponse.json() as {
      valid: boolean;
      changedEntities: Array<{
        type: string; id: string; change: string; mode?: string;
        timelineRange?: {
          before: { start: { num: string; den: string }; end: { num: string; den: string } } | null;
          after: { start: { num: string; den: string }; end: { num: string; den: string } } | null;
        };
      }>;
      commandType: string;
    };
    expect(dryRun.valid).toBe(true);
    expect(dryRun.commandType).toBe("clip.insert");
    expect(dryRun.changedEntities).toContainEqual({
      type: "clip", id: "agent-added-clip", change: "created", mode: "append",
      timelineRange: {
        before: null,
        after: {
          start: { num: "15", den: "1" },
          end: { num: "20", den: "1" },
        },
      },
    });
    expect((await readProject(request, id)).revision).toBe(before);

    const commandResponse = await request.post(`${apiPath(id)}/commands`, {
      data: {
        type: "clip.insert", payload, expectedRevision: before,
        editLeaseId: leaseId, commandId: `e2e-agent-${Date.now()}`,
        actor: { kind: "agent", id: "e2e-agent" },
      },
    });
    expect(commandResponse.ok(), await commandResponse.text()).toBeTruthy();
    agentRevision = (await commandResponse.json() as { revision: string }).revision;

    const sourceName = sourcePath.split(/[\\/]/).pop()!;
    await expect(page.locator(".clip-block").filter({ hasText: sourceName })).toHaveCount(2);
    await expect(lockStatus).toBeVisible();
  } finally {
    const releasedResponse = await request.post(`${apiPath(id)}/edit-lock/release`, {
      data: { leaseId },
    });
    expect(releasedResponse.ok(), await releasedResponse.text()).toBeTruthy();
    expect((await releasedResponse.json() as { released: boolean }).released).toBe(true);
  }

  await expect(page.getByRole("status").filter({ hasText: "Agent 正在编辑" })).toHaveCount(0);
  const green = page.locator(".clip-block").filter({ hasText: "green.mp4" });
  await green.focus();
  await green.press("Alt+ArrowLeft");
  await expect.poll(async () => (await readProject(request, id)).revision).not.toBe(agentRevision);
});

test("resource covers never render the project while browsing; explicit previews retry and cancel", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  let previewRequests = 0;
  let failNextPreview = true;
  let delayNextPreview = false;
  let delayedPreviewStarted = false;
  let releaseDelayedPreview!: () => void;
  const delayedPreview = new Promise<void>(resolve => { releaseDelayedPreview = resolve; });
  const previewImage = readFileSync(imageFixture);
  const previewRoute = /\/resource-preview\?/;
  await page.route(previewRoute, async route => {
    previewRequests++;
    if (failNextPreview) {
      failNextPreview = false;
      await route.fulfill({ status: 500, json: { error: { message: "模拟预览失败" } } });
      return;
    }
    if (delayNextPreview) {
      delayNextPreview = false;
      delayedPreviewStarted = true;
      await delayedPreview;
      try { await route.fulfill({ status: 200, contentType: "image/png", body: previewImage }); }
      catch { /* The user cancelled the request. */ }
      return;
    }
    await route.fulfill({ status: 200, contentType: "image/png", body: previewImage });
  });
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve; });
  await page.route("**/api/v1/presets", async route => {
    await catalogGate;
    await route.continue().catch(() => {});
  });
  await openProject(page, name);
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 100));
  const tabs = page.getByRole("tablist", { name: "创作域" });
  await tabs.getByRole("tab", { name: "转场", exact: true }).click();
  await expect(page.locator(".resource-effect-card:visible").first()).toBeVisible();
  await openEffectLibrary(page);
  const cards = page.locator(".resource-effect-grid:visible .resource-card");
  const card = cards.first();
  try {
    // Deliberately remain on the card longer than both hover timers while
    // the catalog is unknown. This reproduces the slow-CI ordering exactly.
    await card.hover();
    await page.clock.runFor(1000);
    expect(previewRequests).toBe(0);
  } finally {
    releaseCatalog();
    await page.clock.resume();
  }
  await card.scrollIntoViewIfNeeded();
  await expect(card.locator(".resource-card__thumbnail img")).toBeVisible();
  await expect.poll(() => card.locator(".resource-card__thumbnail img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await cards.last().scrollIntoViewIfNeeded();
  await page.locator(".clip-block").filter({ hasText: "green.mp4" }).click();
  await apply(request, id, "caption.update", { captionId: "caption-one", text: "封面不应重绘" });
  await expect(page.getByRole("button", { name: /^字幕：封面不应重绘/ })).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  expect(previewRequests).toBe(0);
  await expect(page.getByText("封面生成中", { exact: false })).toHaveCount(0);
  await card.locator(".resource-card__style select").selectOption("");
  await card.locator(".resource-card__thumbnail").click();
  await expect(page.locator(".resource-preview__failure")).toContainText("模拟预览失败");
  expect(previewRequests).toBe(1);
  await page.getByRole("button", { name: "重试预览" }).click();
  await expect(page.locator(".resource-preview img")).toBeVisible();
  expect(previewRequests).toBe(2);
  delayNextPreview = true;
  await card.locator(".resource-card__style select").selectOption("");
  await card.locator(".resource-card__thumbnail").click();
  await expect.poll(() => delayedPreviewStarted).toBe(true);
  await page.getByRole("button", { name: "取消效果预览" }).click();
  await expect(page.locator(".resource-preview")).toHaveCount(0);
  releaseDelayedPreview();
  await page.unroute(previewRoute);
});

test("resource hover renders a fallback after the catalog confirms no bundled sample", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await page.route("**/api/v1/presets", route => route.fulfill({ json: { presets: [] } }));
  let requests = 0;
  await page.route(/\/resource-preview\?/, async route => {
    requests++;
    const url = new URL(route.request().url());
    expect(url.searchParams.get("effectId")).toBe("cutvoke.transition.blur");
    expect(url.searchParams.get("clipId")).toBe("color-1");
    await route.fulfill({ contentType: "image/png", body: readFileSync(imageFixture) });
  });
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "转场", exact: true }).click();
  const card = page.locator('.resource-card[data-effect-id="cutvoke.transition.blur"]');
  await expect(card).toBeVisible();
  const before = await readProject(request, id);
  await card.hover();
  await expect(card.locator(".resource-card__hover-frame")).toBeVisible();
  expect(requests).toBe(1);
  expect((await readProject(request, id)).sequence).toEqual(before.sequence);
});

test("resource catalog load failures show the cause and can be retried", async ({ page, request }) => {
  const { name } = await createProject(request);
  await openProject(page, name);

  let failNextRequest = true;
  await page.route("**/resources?*", async (route) => {
    if (failNextRequest) {
      failNextRequest = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: "模拟资源目录暂时不可用" } }),
      });
      return;
    }
    await route.continue();
  });

  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "特效" }).click();
  const failure = page.locator(".resource-preview__failure")
    .filter({ hasText: "效果清单加载失败" });
  await expect(failure).toContainText("模拟资源目录暂时不可用");
  await expect(failure.getByRole("button", { name: "重试资源库" })).toBeVisible();
  await expect(page.locator(".cv-empty:visible")).toHaveCount(0);

  await failure.getByRole("button", { name: "重试资源库" }).click();
  await openEffectLibrary(page);
  await expect(page.locator(".resource-effect-grid .resource-card").first())
    .toBeVisible();
  await expect(page.locator(".resource-preview__failure:visible")).toHaveCount(0);
  await expect(page.locator(".resource-library-help:visible"))
    .toContainText("悬停预览");
  const samplePreset = page.locator(".resource-effect-card").first();
  await expect(samplePreset.getByRole("button", { name: /^预览.*效果$/ })).toBeEnabled();
  await expect(samplePreset).toHaveAttribute("draggable", "true");
  await expect(samplePreset.locator(".resource-card__apply")).toHaveCount(0);
  await page.unroute("**/resources?*");
});

test("text title preset failures show an in-domain retry", async ({ page, request }) => {
  const { name } = await createProject(request);
  let releaseFailure!: () => void;
  const failureGate = new Promise<void>((resolve) => { releaseFailure = resolve; });
  let firstRequest = true;
  await page.route("**/api/v1/presets", async (route) => {
    if (firstRequest) {
      firstRequest = false;
      await failureGate;
      await route.fulfill({ status: 503, contentType: "application/json",
        body: JSON.stringify({ error: { message: "模拟文字预设目录暂时不可用" } }) });
      return;
    }
    await route.continue();
  });

  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "文字" }).click();
  const titleLibrary = page.locator(".title-library");
  await expect.poll(() => firstRequest).toBe(false);
  await expect(titleLibrary.getByRole("status").filter({ hasText: "正在读取文字预设" })).toBeVisible();
  await expect(titleLibrary.locator(".cv-empty")).toHaveCount(0);

  releaseFailure();
  const failure = titleLibrary.getByRole("alert");
  await expect(failure).toContainText("模拟文字预设目录暂时不可用");
  await failure.getByRole("button", { name: "重试文字预设" }).click();
  await expect(titleLibrary.locator(".title-library__card").first()).toBeVisible();
  await expect(titleLibrary.getByRole("alert")).toHaveCount(0);
  await page.unroute("**/api/v1/presets");
});

test("caption SRT import errors can be dismissed and retried", async ({ page, request }) => {
  const { name } = await createProject(request);
  let failFirstRequest = true;
  await page.route("**/api/v1/projects/*/captions/import", async (route) => {
    if (!failFirstRequest) return route.continue();
    failFirstRequest = false;
    await route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟字幕导入服务暂时不可用" } }) });
  });

  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "字幕" }).click();
  await expect(page.locator(".cv-caption-row__text").filter({ hasText: "原字幕" })).toBeVisible();
  const srtInput = page.locator(".cv-srt-row input[type=file]");
  const srtFile = {
    name: "opening.srt",
    mimeType: "application/x-subrip",
    buffer: Buffer.from("1\n00:00:00,000 --> 00:00:02,000\n开场字幕\n", "utf8"),
  };

  await srtInput.setInputFiles(srtFile);
  const errorDialog = page.getByRole("alertdialog", { name: "操作未完成" });
  await expect(errorDialog).toContainText("模拟字幕导入服务暂时不可用");
  await expect(page.locator(".cv-caption-row__text").filter({ hasText: "原字幕" })).toBeVisible();
  await errorDialog.getByRole("button", { name: "关闭" }).click();

  await srtInput.setInputFiles(srtFile);
  await expect(page.locator(".cv-caption-row__text").filter({ hasText: "开场字幕" })).toBeVisible();
  await expect(page.locator(".cv-caption-row__text").filter({ hasText: "原字幕" })).toBeVisible();
  await page.unroute("**/api/v1/projects/*/captions/import");
});

test("caption save and SRT export failures preserve state and can be retried", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  let failCaptionSave = true;
  let failSrtExport = true;
  await page.route("**/api/v1/projects/*/commands", async (route) => {
    const body = route.request().postDataJSON() as { type?: string };
    if (body.type === "caption.update" && failCaptionSave) {
      failCaptionSave = false;
      await route.fulfill({ status: 503, contentType: "application/json",
        body: JSON.stringify({ error: { message: "模拟字幕保存服务暂时不可用" } }) });
      return;
    }
    await route.continue();
  });
  await page.route("**/api/v1/projects/*/captions.srt", async (route) => {
    if (failSrtExport) {
      failSrtExport = false;
      await route.fulfill({ status: 503, contentType: "application/json",
        body: JSON.stringify({ error: { message: "模拟字幕导出服务暂时不可用" } }) });
      return;
    }
    await route.continue();
  });

  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "字幕" }).click();
  const originalCaption = page.locator(".cv-caption-row__text").filter({ hasText: "原字幕" });
  await expect(originalCaption).toBeVisible();
  await page.getByRole("button", { name: "选择字幕 caption-one" }).click();
  const captionText = page.getByRole("textbox", { name: "编辑字幕文字" });
  await captionText.fill("恢复后字幕");
  const saveError = page.getByRole("alertdialog", { name: "操作未完成" });
  await expect(saveError).toContainText("模拟字幕保存服务暂时不可用");
  await saveError.getByRole("button", { name: "关闭" }).click();
  await expect(captionText).toHaveValue("恢复后字幕");
  await page.locator(".player__edit-status").getByRole("button", { name: "重试", exact: true }).click();
  await expect.poll(async () => (await readProject(request, id)).sequence.captions[0].text).toBe("恢复后字幕");
  await expect(page.locator(".cv-caption-row__text").filter({ hasText: "恢复后字幕" })).toBeVisible();

  await page.getByRole("button", { name: "导出SRT" }).click();
  const exportError = page.getByRole("alertdialog", { name: "操作未完成" });
  await expect(exportError).toContainText("SRT 导出失败");
  await exportError.getByRole("button", { name: "关闭" }).click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出SRT" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(`${name}.srt`);
});

test("caption style and batch save failures can be retried", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "caption.add", {
    captionId: "caption-two", text: "第二条字幕",
    start: { num: 3, den: 1 }, end: { num: 5, den: 1 },
  });
  const failures = new Map([
    ["caption.update", "模拟字幕样式服务暂时不可用"],
    ["caption.patch", "模拟批量样式服务暂时不可用"],
  ]);
  await page.route("**/api/v1/projects/*/commands", async (route) => {
    const body = route.request().postDataJSON() as { type?: string };
    const message = body.type ? failures.get(body.type) : undefined;
    if (!message) return route.continue();
    failures.delete(body.type!);
    await route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { message } }) });
  });

  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "字幕" }).click();
  await page.getByRole("button", { name: "选择字幕 caption-one" }).click();
  await page.getByRole("button", { name: "右对齐" }).click();
  const styleError = page.getByRole("alertdialog", { name: "操作未完成" });
  await expect(styleError).toContainText("模拟字幕样式服务暂时不可用");
  await styleError.getByRole("button", { name: "关闭" }).click();
  await page.locator(".player__edit-status").getByRole("button", { name: "重试", exact: true }).click();
  await expect.poll(async () => (await readProject(request, id)).sequence.captions
    .find((caption) => caption.id === "caption-one")?.align).toBe("right");

  await page.getByRole("button", { name: "批量应用文字样式" }).click();
  const batchError = page.getByRole("alertdialog", { name: "操作未完成" });
  await expect(batchError).toContainText("模拟批量样式服务暂时不可用");
  await batchError.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "批量应用文字样式" }).click();
  await expect.poll(async () => (await readProject(request, id)).sequence.captions
    .find((caption) => caption.id === "caption-two")?.align).toBe("right");
});

test("built-in preset status failure leaves effects available and can be retried", async ({ page, request }) => {
  const { name } = await createProject(request);
  let failFirstRequest = true;
  await page.route("**/api/v1/presets", async (route) => {
    if (!failFirstRequest) return route.continue();
    failFirstRequest = false;
    await route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟预设审核服务暂时不可用" } }) });
  });

  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "特效" }).click();
  const presetFailure = page.getByRole("alert")
    .filter({ hasText: "内置预设审核状态读取失败" });
  await expect(presetFailure).toContainText("模拟预设审核服务暂时不可用");
  await expect(presetFailure.getByRole("button", { name: "重试内置预设" })).toBeVisible();
  await openEffectLibrary(page);
  await expect(page.locator(".resource-effect-grid .resource-card").first())
    .toBeVisible();
  await expect(page.locator(".resource-effect-card:visible select").first().locator("option")).toHaveCount(1);

  await presetFailure.getByRole("button", { name: "重试内置预设" }).click();
  await expect(page.locator(".resource-effect-card:visible").first()).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "内置预设审核状态读取失败" })).toHaveCount(0);
  await page.unroute("**/api/v1/presets");
});

test("media and sticker catalog failures expose a retry in their own domains", async ({ page, request }) => {
  const { name } = await createProject(request);
  let assetsAvailable = false;
  let stickersAvailable = false;
  await page.route(/\/api\/v1\/assets(?:\?.*)?$/, async (route) => {
    if (assetsAvailable) return route.continue();
    return route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟素材服务暂时不可用" } }),
    });
  });
  await page.route("**/api/v1/stickers", async (route) => {
    if (stickersAvailable) return route.continue();
    return route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟贴纸服务暂时不可用" } }),
    });
  });

  await openProject(page, name);
  const assetFailure = page.locator(".resource-preview__failure:visible")
    .filter({ hasText: "素材库读取失败" });
  await expect(assetFailure).toContainText("模拟素材服务暂时不可用");
  assetsAvailable = true;
  await assetFailure.getByRole("button", { name: "重试素材库" }).click();
  await expect(page.locator(".resource-preview__failure:visible")
    .filter({ hasText: "素材库读取失败" })).toHaveCount(0);

  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();
  const stickerFailure = page.locator(".resource-preview__failure:visible")
    .filter({ hasText: "贴纸库读取失败" });
  await expect(stickerFailure).toContainText("模拟贴纸服务暂时不可用");
  stickersAvailable = true;
  await stickerFailure.getByRole("button", { name: "重试贴纸库" }).click();
  await expect(page.locator(".sticker-card").first()).toBeVisible({ timeout: 15_000 });
  await page.unroute(/\/api\/v1\/assets(?:\?.*)?$/);
  await page.unroute("**/api/v1/stickers");
});

test("six resource services can fail together and recover independently across domains", async ({ page, request }) => {
  const { id, name, sources } = await createProject(request);
  let releaseAssetFailure!: () => void;
  let releaseStickerFailure!: () => void;
  let releaseEffectFailure!: () => void;
  let releasePackFailure!: () => void;
  let releaseRegistryFailure!: () => void;
  let releasePresetFailure!: () => void;
  const assetFailureGate = new Promise<void>((resolve) => { releaseAssetFailure = resolve; });
  const stickerFailureGate = new Promise<void>((resolve) => { releaseStickerFailure = resolve; });
  const effectFailureGate = new Promise<void>((resolve) => { releaseEffectFailure = resolve; });
  const packFailureGate = new Promise<void>((resolve) => { releasePackFailure = resolve; });
  const registryFailureGate = new Promise<void>((resolve) => { releaseRegistryFailure = resolve; });
  const presetFailureGate = new Promise<void>((resolve) => { releasePresetFailure = resolve; });
  let assetRequestsStarted = 0;
  let assetsAvailable = false;
  let stickersAvailable = false;
  let effectsAvailable = false;
  let packAvailable = false;
  let registryAvailable = false;
  let presetAvailable = false;

  await page.route(/\/api\/v1\/assets(?:\?.*)?$/, async (route) => {
    assetRequestsStarted += 1;
    await assetFailureGate;
    if (assetsAvailable) return route.continue();
    await route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟素材服务暂时不可用" } }) });
  });
  await page.route("**/api/v1/stickers", async (route) => {
    await stickerFailureGate;
    if (stickersAvailable) return route.continue();
    await route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟贴纸服务暂时不可用" } }) });
  });
  await page.route("**/api/v1/projects/*/resources?*", async (route) => {
    await effectFailureGate;
    if (effectsAvailable) return route.continue();
    await route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟效果目录暂时不可用" } }) });
  });
  await page.route("**/api/v1/resource-packs", async (route) => {
    await packFailureGate;
    if (packAvailable) return route.continue();
    await route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟资源包状态暂时不可用" } }) });
  });
  await page.route("**/api/v1/resource-packs/registries", async (route) => {
    await registryFailureGate;
    if (registryAvailable) return route.continue();
    await route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟在线目录读取暂时不可用" } }) });
  });
  await page.route("**/api/v1/presets", async (route) => {
    await presetFailureGate;
    if (presetAvailable) return route.continue();
    await route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { message: "模拟预设审核服务暂时不可用" } }) });
  });

  await openProject(page, name);
  await expect.poll(() => assetRequestsStarted).toBeGreaterThan(0);
  await expect(page.getByRole("status").filter({ hasText: "正在读取素材库" })).toBeVisible();
  await expect(page.locator(".media-empty .cv-empty")).toHaveCount(0);
  const pendingSource = (await readProject(request, id)).sequence.tracks[0].clips[0].assetRef.sourcePath;
  const projectMediaName = pendingSource.split(/[\\/]/).pop() || pendingSource;
  await expect(page.locator(".media-item").filter({ hasText: projectMediaName }).first()).toBeVisible();
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "特效" }).click();
  await expect(page.getByRole("region", { name: "效果库", exact: true })
    .locator(".cv-loading").last()).toBeVisible();
  releaseAssetFailure();
  releaseStickerFailure();
  releaseEffectFailure();
  releasePackFailure();
  releaseRegistryFailure();
  releasePresetFailure();
  const effectFailure = page.locator(".resource-preview__failure:visible")
    .filter({ hasText: "效果清单加载失败" });
  const presetFailure = page.getByRole("alert").filter({ hasText: "内置预设审核状态读取失败" });
  await expect(effectFailure).toContainText("模拟效果目录暂时不可用");
  await expect(effectFailure.getByRole("button", { name: "重试资源库" })).toBeVisible();
  await expect(presetFailure).toContainText("模拟预设审核服务暂时不可用");
  await expect(presetFailure.getByRole("button", { name: "重试内置预设" })).toBeVisible();
  const statusScreenshot = resolve(process.cwd(), "../../.artifacts/playwright/resource-recovery-states-20260926.png");
  mkdirSync(dirname(statusScreenshot), { recursive: true });
  await page.screenshot({ path: statusScreenshot });

  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "素材" }).click();
  const assetFailure = page.locator(".resource-preview__failure:visible")
    .filter({ hasText: "素材库读取失败" });
  await expect(assetFailure).toContainText("模拟素材服务暂时不可用");
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "音乐" }).click();
  await expect(page.locator(".resource-preview__failure:visible")
    .filter({ hasText: "素材库读取失败" })).toContainText("模拟素材服务暂时不可用");

  assetsAvailable = true;
  await assetFailure.getByRole("button", { name: "重试素材库" }).click();
  await expect(page.locator(".resource-preview__failure:visible")
    .filter({ hasText: "素材库读取失败" })).toHaveCount(0);

  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();
  const stickerFailure = page.locator(".resource-preview__failure:visible")
    .filter({ hasText: "贴纸库读取失败" });
  await expect(stickerFailure).toContainText("模拟贴纸服务暂时不可用");
  stickersAvailable = true;
  await stickerFailure.getByRole("button", { name: "重试贴纸库" }).click();
  await expect(page.locator(".sticker-card").first()).toBeVisible({ timeout: 15_000 });

  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "特效" }).click();
  await expect(effectFailure).toContainText("模拟效果目录暂时不可用");
  await expect(presetFailure).toContainText("模拟预设审核服务暂时不可用");
  effectsAvailable = true;
  await effectFailure.getByRole("button", { name: "重试资源库" }).click();
  await openEffectLibrary(page);
  await expect(page.locator(".resource-effect-grid .resource-card").first())
    .toBeVisible();

  presetAvailable = true;
  await presetFailure.getByRole("button", { name: "重试内置预设" }).click();
  await expect(page.locator(".resource-effect-card:visible").first()).toBeVisible();

  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "资源管理", exact: true }).click();
  const manager = page.locator(".resource-pack-manager:visible").first();
  const registry = manager.locator(".resource-registry");
  const packFailure = manager.getByRole("alert").filter({ hasText: "资源包状态读取失败" });
  const registryFailure = registry.getByRole("alert").filter({ hasText: "在线资源目录读取失败" });
  await expect(packFailure).toContainText("模拟资源包状态暂时不可用");
  await expect(registryFailure).toContainText("模拟在线目录读取暂时不可用");
  packAvailable = true;
  await packFailure.getByRole("button", { name: "重试资源包状态" }).click();

  await expect(manager.locator(".resource-pack-manager__list")).toContainText("内置资源");
  registryAvailable = true;
  await registryFailure.getByRole("button", { name: "重试资源目录" }).click();
  await expect(registry.getByText("尚未添加在线资源目录。")).toBeVisible();
  await expect(registry.getByRole("alert")).toHaveCount(0);
  await page.unroute(/\/api\/v1\/assets(?:\?.*)?$/);
  await page.unroute("**/api/v1/stickers");
  await page.unroute("**/api/v1/projects/*/resources?*");
  await page.unroute("**/api/v1/presets");
});

const isolatedResourceFailures = [
  { id: "assets", label: "素材", route: /\/api\/v1\/assets(?:\?.*)?$/, message: "模拟素材单域故障" },
  { id: "stickers", label: "贴纸", route: "**/api/v1/stickers", message: "模拟贴纸单域故障" },
  { id: "effects", label: "效果目录", route: "**/api/v1/projects/*/resources?*", message: "模拟效果目录单域故障" },
  { id: "packs", label: "资源包状态", route: "**/api/v1/resource-packs", message: "模拟资源包状态单域故障" },
  { id: "registries", label: "在线资源目录", route: "**/api/v1/resource-packs/registries", message: "模拟在线目录单域故障" },
  { id: "presets", label: "内置预设", route: "**/api/v1/presets", message: "模拟内置预设单域故障" },
] as const;

for (const target of isolatedResourceFailures) {
  test(`${target.label}接口单独失败时其他资源域可用并可独立恢复`, async ({ page, request }) => {
    const { id, name, sources } = await createProject(request);
    let targetAvailable = false;
    await page.route(target.route, async (route) => {
      if (targetAvailable) return route.continue();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: target.message } }),
      });
    });

    await openProject(page, name);
    const tabs = page.getByRole("tablist", { name: "创作域" });
    const assetTab = tabs.getByRole("tab", { name: "素材" });
    const stickerTab = tabs.getByRole("tab", { name: "贴纸" });
    const effectsTab = tabs.getByRole("tab", { name: "特效" });
    const projectMediaName = sources[0].split(/[\\/]/).pop() || sources[0];

    await assetTab.click();
    if (target.id === "assets") {
      const failure = page.locator(".resource-preview__failure:visible")
        .filter({ hasText: "素材库读取失败" });
      await expect(failure).toContainText(target.message);
    } else {
      await expect(page.locator(".media-item").filter({ hasText: projectMediaName }).first()).toBeVisible();
    }

    await stickerTab.click();
    if (target.id === "stickers") {
      const failure = page.locator(".resource-preview__failure:visible")
        .filter({ hasText: "贴纸库读取失败" });
      await expect(failure).toContainText(target.message);
    } else {
      await expect(page.locator(".sticker-card").first()).toBeVisible({ timeout: 15_000 });
    }

    await effectsTab.click();
    if (target.id === "effects") {
      const failure = page.locator(".resource-preview__failure:visible")
        .filter({ hasText: "效果清单加载失败" });
      await expect(failure).toContainText(target.message);
    } else {
      await openEffectLibrary(page);
      await expect(page.locator(".resource-effect-grid .resource-card").first())
        .toBeVisible();
    }
    const presetFailure = page.getByRole("alert").filter({ hasText: "内置预设审核状态读取失败" });
    if (target.id === "presets") {
      await expect(presetFailure).toContainText(target.message);
    } else {
  await expect(page.locator(".resource-effect-card:visible").first()).toBeVisible();
    }

    await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "资源管理", exact: true }).click();
  const manager = page.locator(".resource-pack-manager:visible").first();
      const registry = manager.locator(".resource-registry");
    const packFailure = manager.getByRole("alert").filter({ hasText: "资源包状态读取失败" });
    const registryFailure = registry.getByRole("alert").filter({ hasText: "在线资源目录读取失败" });
    if (target.id === "packs") {
      await expect(packFailure).toContainText(target.message);
    } else {
      await expect(manager.locator(".resource-pack-manager__list")).toContainText("内置资源");
    }
    if (target.id === "registries") {
      await expect(registryFailure).toContainText(target.message);
    } else {
      await expect(registry.getByText("尚未添加在线资源目录。")).toBeVisible();
    }

    if (target.id !== "packs" && target.id !== "registries") await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    targetAvailable = true;
    if (target.id === "assets") {
      await assetTab.click();
      const failure = page.locator(".resource-preview__failure:visible")
        .filter({ hasText: "素材库读取失败" });
      await failure.getByRole("button", { name: "重试素材库" }).click();
      await expect(failure).toHaveCount(0);
      await expect(page.locator(".media-item").filter({ hasText: projectMediaName }).first()).toBeVisible();
    } else if (target.id === "stickers") {
      await stickerTab.click();
      const failure = page.locator(".resource-preview__failure:visible")
        .filter({ hasText: "贴纸库读取失败" });
      await failure.getByRole("button", { name: "重试贴纸库" }).click();
      await expect(page.locator(".sticker-card").first()).toBeVisible({ timeout: 15_000 });
    } else if (target.id === "effects") {
      await effectsTab.click();
      const failure = page.locator(".resource-preview__failure:visible")
        .filter({ hasText: "效果清单加载失败" });
      await failure.getByRole("button", { name: "重试资源库" }).click();
      await openEffectLibrary(page);
      await expect(page.locator(".resource-effect-grid .resource-card").first())
        .toBeVisible();
    } else if (target.id === "packs") {
      await packFailure.getByRole("button", { name: "重试资源包状态" }).click();
      await expect(manager.locator(".resource-pack-manager__list")).toContainText("内置资源");
    } else if (target.id === "registries") {
      await registryFailure.getByRole("button", { name: "重试资源目录" }).click();
      await expect(registry.getByText("尚未添加在线资源目录。")).toBeVisible();
    } else {
      await presetFailure.getByRole("button", { name: "重试内置预设" }).click();
  await expect(page.locator(".resource-effect-card:visible").first()).toBeVisible();
    }

    await page.unroute(target.route);
  });
}

test("resource category keeps target, filters, search, and scroll across panel changes", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "green.mp4" }).click();

  const editorTabs = page.getByRole("tablist", { name: "工程编辑面板" });
  const creativeTabs = page.getByRole("tablist", { name: "创作域" });
  const inspectTab = editorTabs.getByRole("tab", { name: "片段属性" });
  const speedTab = editorTabs.getByRole("tab", { name: "变速" });
  await expect(inspectTab).toHaveAttribute("tabindex", "0");
  await inspectTab.focus();
  await inspectTab.press("ArrowRight");
  await expect(speedTab).toBeFocused();
  await expect(speedTab).toHaveAttribute("aria-selected", "true");
  await speedTab.press("End");
  const audioTab = editorTabs.getByRole("tab", { name: "音频分析" });
  await expect(audioTab).toBeFocused();
  await expect(audioTab).toHaveAttribute("aria-selected", "true");
  await audioTab.press("Home");
  await expect(inspectTab).toBeFocused();
  await expect(inspectTab).toHaveAttribute("aria-selected", "true");

  await creativeTabs.getByRole("tab", { name: "特效" }).click();

  await openEffectLibrary(page);
  const filterTab = page.getByRole("tablist", { name: "效果分类" })
    .getByRole("tab", { name: /画面特效/ });
  await expect(filterTab).toBeVisible();
  const categoryTabs = page.getByRole("tablist", { name: "效果分类" }).getByRole("tab");
  const allCategoryTab = categoryTabs.first();
  const lastCategoryTab = categoryTabs.last();
  await expect(allCategoryTab).toHaveAttribute("tabindex", "0");
  await allCategoryTab.focus();
  await allCategoryTab.press("End");
  await expect(lastCategoryTab).toBeFocused();
  await expect(lastCategoryTab).toHaveAttribute("aria-selected", "true");
  await lastCategoryTab.press("Home");
  await expect(allCategoryTab).toBeFocused();
  await expect(allCategoryTab).toHaveAttribute("aria-selected", "true");
  await filterTab.click();
  const search = page.getByRole("searchbox", { name: "搜索预设和效果" });
  await search.fill("cutvoke.fx");
  await openEffectLibrary(page);
  const cards = page.locator(".resource-effect-grid .resource-card");
  await expect(cards.first()).toBeVisible();
  const applyEffect = cards.first();
  await apply(request, id, "track.update", { trackId: "v1", locked: true });
  await expect(page.getByRole("button", { name: "解锁轨道 v1", exact: true })).toBeVisible();
  const lockedBefore = await readProject(request, id);
  await applyEffect.press("Enter");
  await expect(page.getByText("所选片段所在轨道已锁定，解锁后可应用效果", {exact:true})).toBeVisible();
  expect((await readProject(request, id)).revision).toBe(lockedBefore.revision);
  await expect(applyEffect).toHaveAttribute("draggable", "true");
  await apply(request, id, "track.update", { trackId: "v1", locked: false });
  await expect(page.getByRole("button", { name: "锁定轨道 v1", exact: true })).toBeVisible();
  await expect(applyEffect).toHaveAttribute("draggable", "true");

  const panel = page.locator(".zone-left__scroll");
  await panel.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const savedScroll = await panel.evaluate((element) => element.scrollTop);
  expect(savedScroll).toBeGreaterThan(0);
  const effectCount = async () => (await readProject(request, id)).sequence.tracks
    .find((track) => track.id === "v1")!.clips
    .find((clip) => clip.id === "color-1")!.effects.length;
  const before = await effectCount();

  await editorTabs.getByRole("tab", { name: "片段属性" }).click();
  await creativeTabs.getByRole("tab", { name: "特效" }).click();
  await expect(search).toHaveValue("cutvoke.fx");
  await expect(filterTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".resource-browser:visible")).toHaveAttribute("data-resource-family", "fx");
  await expect.poll(() => panel.evaluate((element, saved) =>
    Math.abs(element.scrollTop - Math.min(saved, element.scrollHeight - element.clientHeight)), savedScroll)).toBeLessThan(2);

  await cards.first().locator(".resource-card__style select").selectOption("");
  await applyEffect.focus();
  await applyEffect.press("Enter");
  await expect.poll(effectCount).toBe(before + 1);
  await expect(page.locator(".timeline-track__label--effects")).toHaveAttribute("aria-expanded", "true");
  await page.locator(".timeline-track__label--effects").click();
  await expect(page.locator(".timeline-track__label--effects")).toHaveAttribute("aria-expanded", "false");
});

test("eight creative domains share keyboard navigation and preserve the selected edit target", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  let finishAudit!: () => void;
  const auditGate = new Promise<void>((resolve) => { finishAudit = resolve; });
  const auditRequests = { packs: 0, presets: 0 };
  await page.route(/\/api\/v1\/(resource-packs|presets)$/, async (route) => {
    const key = route.request().url().endsWith("/presets") ? "presets" : "packs";
    auditRequests[key]++;
    await auditGate;
    await route.continue();
  });
  await page.route(/\/api\/v1\/assets(?:\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ assets: [] }),
  }));
  await openProject(page, name);
  await page.locator(".clip-block[data-clip-id='color-1']").click();

  const creativeTabs = page.getByRole("tablist", { name: "创作域" });
  const tabs = creativeTabs.getByRole("tab");
  await expect(tabs).toHaveCount(8);
  const inspectorTab = page.getByRole("tablist", { name: "工程编辑面板" }).getByRole("tab", { name: "片段属性" });
  await expect(inspectorTab).toHaveAttribute("aria-selected", "true");

  let current = creativeTabs.getByRole("tab", { name: "素材" });
  await current.focus();
  const domains = [
    { name: "音乐", verify: async () => {
      await expect(page.getByRole("searchbox", { name: "搜索音乐与音效" })).toBeVisible();
      await expect(page.getByText(/还没有导入音乐或音效/)).toBeVisible();
      await expect(page.getByRole("tablist", { name: "素材来源" })
        .getByRole("tab", { name: /我的素材/ })).toContainText("0");
    } },
    { name: "文字", verify: () => expect(page.getByRole("region", { name: "文字标题库" })).toBeVisible() },
    { name: "贴纸", verify: () => expect(page.getByRole("region", { name: "贴纸库" })).toBeVisible() },
    { name: "特效", verify: () => expect(page.getByRole("searchbox", { name: "搜索预设和效果" })).toBeVisible() },
    { name: "转场", verify: () => expect(page.getByRole("searchbox", { name: "搜索预设和效果" })).toBeVisible() },
    { name: "字幕", verify: () => expect(page.getByLabel("字幕文本")).toBeVisible() },
    { name: "滤镜", verify: () => expect(page.getByRole("searchbox", { name: "搜索预设和效果" })).toBeVisible() },
  ];
  for (const domain of domains) {
    await current.press("ArrowRight");
    current = creativeTabs.getByRole("tab", { name: domain.name });
    await expect(current).toBeFocused();
    await expect(current).toHaveAttribute("aria-selected", "true");
    await domain.verify();
    await expect(inspectorTab).toHaveAttribute("aria-selected", "true");
  }
  // Browsing does not load package administration; pending preset scans are shared.
  await expect.poll(() => auditRequests).toEqual({ packs: 0, presets: 1 });
  finishAudit();
  await expect(page.getByRole("region", { name: "效果库", exact: true })).toBeVisible();

  await current.press("Home");
  current = creativeTabs.getByRole("tab", { name: "素材" });
  await expect(current).toBeFocused();
  await current.press("End");
  current = creativeTabs.getByRole("tab", { name: "滤镜" });
  await expect(current).toBeFocused();
  await creativeTabs.getByRole("tab", { name: "特效" }).click();
  const effectSearch = page.getByRole("searchbox", { name: "搜索预设和效果" });
  await effectSearch.fill("cutvoke.fx");
  await openEffectLibrary(page);
  await expect(page.locator(".resource-effect-grid:visible .resource-card").first()).toBeVisible();
  const leftScroll = page.locator(".zone-left__scroll");
  // Effects and preset qualification load independently. Measure the saved
  // position after both initial loads: removing the preset loading row changes
  // the scroll range, so a transient bottom offset cannot be restored later.
  await expect(page.locator(".resource-browser:visible .cv-loading")).toHaveCount(0);
  await leftScroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const effectScroll = await leftScroll.evaluate((element) => element.scrollTop);
  expect(effectScroll).toBeGreaterThan(0);
  let finishRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => { finishRefresh = resolve; });
  let refreshRequests = 0;
  await page.route(/\/api\/v1\/projects\/[^/]+\/resources(?:\?.*)?$/, async (route) => {
    refreshRequests++;
    await refreshGate;
    const response = await route.fetch();
    const catalog = await response.json();
    const effect = catalog.effects.find((item: { effectId: string }) => item.effectId.startsWith("cutvoke.fx"));
    catalog.effects.push({ ...effect, effectId: "cutvoke.fx.refreshProof", name: "Fresh catalog proof" });
    await route.fulfill({ response, json: catalog });
  });
  await creativeTabs.getByRole("tab", { name: "转场" }).click();
  await creativeTabs.getByRole("tab", { name: "特效" }).click();
  await expect.poll(() => refreshRequests).toBeGreaterThan(0);
  await openEffectLibrary(page);
  await expect(page.locator(".resource-effect-grid:visible .resource-card").first()).toBeVisible();
  await expect(effectSearch).toHaveValue("cutvoke.fx");
  await expect.poll(() => leftScroll.evaluate((element) => element.scrollTop)).toBe(effectScroll);
  await expect(page.locator(".resource-browser:visible")).toHaveAttribute("data-resource-family", "fx");
  finishRefresh();
  await openEffectLibrary(page);
  await expect(page.locator(".resource-effect-grid:visible")
    .getByText("Fresh catalog proof", { exact: true })).toBeVisible();
  await page.unroute(/\/api\/v1\/projects\/[^/]+\/resources(?:\?.*)?$/);
  const pending: Array<{ release: () => void; done: Promise<void> }> = [];
  await page.route(/\/api\/v1\/projects\/[^/]+\/resources(?:\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const catalog = await response.json();
    const index = pending.length;
    const effect = catalog.effects.find((item: { effectId: string }) => item.effectId.startsWith("cutvoke.fx"));
    catalog.effects.push({ ...effect, effectId: `cutvoke.fx.generation${index}`, name: `Catalog generation ${index}` });
    let release!: () => void;
    let done!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const completed = new Promise<void>((resolve) => { done = resolve; });
    pending.push({ release, done: completed });
    await gate;
    await route.fulfill({ response, json: catalog });
    done();
  });
  await apply(request, id, "caption.update", { captionId: "caption-one", text: "refresh one" });
  await expect.poll(() => pending.length).toBe(1);
  await apply(request, id, "caption.update", { captionId: "caption-one", text: "refresh two" });
  await expect.poll(() => pending.length).toBe(2);
  pending[1].release();
  await openEffectLibrary(page);
  const grid = page.locator(".resource-effect-grid:visible");
  await expect(grid.getByText("Catalog generation 1", { exact: true })).toBeVisible();
  const olderResponse = page.waitForResponse((response) => new URL(response.url()).pathname === `${apiPath(id)}/resources`);
  pending[0].release();
  await pending[0].done;
  await (await olderResponse).finished();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await expect(grid.getByText("Catalog generation 0", { exact: true })).toHaveCount(0);
  await expect(grid.getByText("Catalog generation 1", { exact: true })).toBeVisible();
});

test("offline resource pack manager installs, activates, and rolls back a version", async ({ page, request }) => {
  const { name } = await createProject(request);
  const builtin = {
    packId: "cutvoke.builtin-resources", version: "1.9.0", manifestSha256: "a".repeat(64),
    resourceCount: 442, presetCount: 165, stickerCount: 277, fileCount: 2481,
    provenanceCoverage: { resourceCount: 442, licenseDeclaredCount: 442,
      sourceDeclaredCount: 64, completeCount: 64, incompleteCount: 378 },
    offlineAvailable: true, missingFiles: [], invalidFiles: [], builtin: true, active: true,
    signatureStatus: "bundled", publisherVerified: true, publisherId: "cutvoke.builtin",
    keyId: "", fingerprint: "",
  };
  const update = {
    ...builtin, packId: "cutvoke.builtin-resources", version: "1.8.1",
    manifestSha256: "b".repeat(64), builtin: false, active: false,
    signatureStatus: "unknown_publisher", publisherVerified: false,
    publisherId: "cutvoke.demo", keyId: "c".repeat(64), fingerprint: "c".repeat(64),
  };
  let trustedUpdate = update;
  let packStatus = { active: builtin, installed: [builtin], history: [], canRollback: false };
  await page.route("**/api/v1/resource-packs", (route) => route.fulfill({ json: packStatus }));
  await page.route("**/api/v1/resource-packs/install", async (route) => {
    packStatus = { ...packStatus, installed: [...packStatus.installed, update] };
    await route.fulfill({ status: 201, json: update });
  });
  await page.route("**/api/v1/resource-packs/activate", async (route) => {
    packStatus = {
      active: trustedUpdate,
      installed: packStatus.installed.map((item) => ({ ...item, active: item.version === trustedUpdate.version })),
      history: [{ packId: builtin.packId, version: builtin.version }],
      canRollback: true,
    };
    await route.fulfill({ json: packStatus });
  });
  await page.route("**/api/v1/resource-packs/trust", async (route) => {
    const body = route.request().postDataJSON();
    expect(body.publisherId).toBe("cutvoke.demo");
    expect(body.fingerprint).toBe("c".repeat(64));
    expect(body.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    const verified = { ...update, signatureStatus: "verified", publisherVerified: true };
    trustedUpdate = verified;
    packStatus = { ...packStatus, installed: packStatus.installed.map((item) =>
      item.packId === verified.packId && item.version === verified.version ? verified : item) };
    await route.fulfill({ json: packStatus });
  });
  await page.route("**/api/v1/resource-packs/rollback", async (route) => {
    packStatus = { active: builtin, installed: [builtin, trustedUpdate], history: [], canRollback: false };
    await route.fulfill({ json: packStatus });
  });

  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "特效" }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "资源管理", exact: true }).click();
  const manager = page.locator(".resource-pack-manager:visible").first();
  await expect(manager.getByText("离线资源包管理 · 当前 v1.9.0")).toBeVisible();
  await expect(manager.getByRole("list", { name: "已安装资源包版本" }))
    .toContainText("授权元数据：许可证 442/442 · 来源 64/442 · 字段待补 378");
  await manager.getByLabel("安装离线资源包 ZIP").setInputFiles({
    name: "cutvoke-1.8.1.zip", mimeType: "application/zip", buffer: Buffer.from("test zip"),
  });
  await expect(manager.getByRole("status").filter({ hasText: "已安装 v1.8.1" })).toBeVisible();
  const updatedPack = manager.locator("li").filter({ hasText: "v1.8.1" });
  await expect(updatedPack).toContainText("发布者未受信任 · cutvoke.demo");
  await updatedPack.getByRole("button", { name: "核对并信任" }).click();
  await updatedPack.getByLabel("可信渠道给出的 SHA-256 指纹").fill("c".repeat(64));
  await updatedPack.getByLabel("Ed25519 公钥 PEM 文件").setInputFiles({
    name: "cutvoke-demo.pub", mimeType: "application/x-pem-file",
    buffer: Buffer.from("-----BEGIN PUBLIC KEY-----\nZHVtbXk=\n-----END PUBLIC KEY-----\n"),
  });
  await updatedPack.getByRole("button", { name: "验证指纹并信任" }).click();
  await expect(updatedPack).toContainText("发布者已验证 · cutvoke.demo");
  await updatedPack.getByRole("button", { name: "启用" }).click();
  await expect(manager.getByRole("status").filter({ hasText: "刷新页面后加载" })).toBeVisible();
  await manager.getByRole("button", { name: "回滚上一版本" }).click();
  await expect(manager.getByRole("status").filter({ hasText: "已回滚资源包" })).toBeVisible();
  await expect(manager.getByRole("button", { name: "回滚上一版本" })).toBeDisabled();
});

test("offline resource pack manager reports a corrupt ZIP and remains usable", async ({ page, request }) => {
  const { name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "特效" }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "资源管理", exact: true }).click();
  const manager = page.locator(".resource-pack-manager:visible").first();
  await expect(manager.getByText(`离线资源包管理 · 当前 v${await getBuiltinPackVersion(request)}`)).toBeVisible();

  await manager.getByLabel("安装离线资源包 ZIP").setInputFiles({
    name: "broken-resources.zip", mimeType: "application/zip", buffer: Buffer.from("not a ZIP archive"),
  });
  const installError = manager.getByRole("alert").filter({ hasText: /zip/i });
  await expect(installError).toContainText(/zip/i);
  await expect(manager.getByRole("list", { name: "已安装资源包版本" }))
    .toContainText("内置资源");
  await expect(manager.getByLabel("安装离线资源包 ZIP")).toBeEnabled();
  await expect(manager.getByText(`离线资源包管理 · 当前 v${await getBuiltinPackVersion(request)}`)).toBeVisible();
});

test("signed resource registry can be added, trusted, downloaded, and removed", async ({ page, request }) => {
  const { name } = await createProject(request);
  const builtin = {
    packId: "cutvoke.builtin-resources", version: "1.9.0", manifestSha256: "a".repeat(64),
    resourceCount: 442, presetCount: 165, stickerCount: 277, fileCount: 2481,
    offlineAvailable: true, missingFiles: [], invalidFiles: [], builtin: true, active: true,
    signatureStatus: "bundled", publisherVerified: true, publisherId: "cutvoke.builtin",
    keyId: "", fingerprint: "",
  };
  const downloaded = {
    ...builtin, packId: "cutvoke.online-effects", version: "2.0.0",
    manifestSha256: "d".repeat(64), builtin: false, active: false,
    signatureStatus: "verified", publisherVerified: true,
    publisherId: "cutvoke.demo", keyId: "c".repeat(64), fingerprint: "c".repeat(64),
  };
  let packStatus = { active: builtin, installed: [builtin], history: [], canRollback: false };
  let registry = null;
  await page.route("**/api/v1/resource-packs", (route) => route.fulfill({ json: packStatus }));
  await page.route("**/api/v1/resource-packs/registries", (route) =>
    route.fulfill({ json: { registries: registry ? [registry] : [] } }));
  await page.route("**/api/v1/resource-packs/registries/add", async (route) => {
    const body = route.request().postDataJSON();
    registry = {
      url: body.url, registryId: "demo.registry", displayName: "Demo Resources",
      publisherId: "cutvoke.demo", keyId: "c".repeat(64), fingerprint: "c".repeat(64),
      signatureStatus: "unknown_publisher", publisherVerified: false,
      lastCheckedAt: "2026-09-25T00:00:00+00:00", lastError: "",
      packages: [{ packId: downloaded.packId, version: downloaded.version, name: "Demo Effects",
        url: "https://example.com/demo.zip", sha256: "e".repeat(64), sizeBytes: 1024 }],
    };
    await route.fulfill({ status: 201, json: registry });
  });
  await page.route("**/api/v1/resource-packs/registries/refresh", async (route) => {
    if (registry) registry = { ...registry, signatureStatus: "verified", publisherVerified: true };
    await route.fulfill({ json: { registries: registry ? [registry] : [] } });
  });
  await page.route("**/api/v1/resource-packs/registries/remove", async (route) => {
    registry = null;
    await route.fulfill({ json: { registries: [] } });
  });
  await page.route("**/api/v1/resource-packs/trust", async (route) => {
    const body = route.request().postDataJSON();
    expect(body.publisherId).toBe("cutvoke.demo");
    expect(body.fingerprint).toBe("c".repeat(64));
    expect(body.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    await route.fulfill({ json: packStatus });
  });
  await page.route("**/api/v1/resource-packs/registries/download", async (route) => {
    const body = route.request().postDataJSON();
    expect(body.url).toBe("https://example.com/resources.json");
    expect(body.packId).toBe(downloaded.packId);
    expect(body.version).toBe(downloaded.version);
    packStatus = { ...packStatus, installed: [...packStatus.installed.filter((item) =>
      item.packId !== downloaded.packId || item.version !== downloaded.version), downloaded] };
    await route.fulfill({ status: 201, json: {
      installed: downloaded, bytesReceived: 1024, registryId: "demo.registry",
      catalogPublisherId: "cutvoke.demo", catalogSignatureStatus: "verified",
    } });
  });

  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "特效" }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "资源管理", exact: true }).click();
  const manager = page.locator(".resource-pack-manager:visible").first();
  await manager.getByLabel("签名目录 HTTPS 地址").fill("https://example.com/resources.json");
  await manager.getByRole("button", { name: "添加", exact: true }).click();
  const source = manager.locator(".resource-registry__list > li");
  await expect(source).toContainText("Demo Resources");
  await expect(source).toContainText("目录发布者未受信任 · cutvoke.demo");
  await source.getByRole("button", { name: "核对并信任目录发布者" }).click();
  await source.getByLabel("可信渠道给出的 SHA-256 指纹").fill("c".repeat(64));
  await source.getByLabel("Ed25519 公钥 PEM 文件").setInputFiles({
    name: "cutvoke-demo.pub", mimeType: "application/x-pem-file",
    buffer: Buffer.from("-----BEGIN PUBLIC KEY-----\nZHVtbXk=\n-----END PUBLIC KEY-----\n"),
  });
  await source.getByRole("button", { name: "验证指纹并信任目录发布者" }).click();
  await expect(source).toContainText("目录签名已验证 · cutvoke.demo");
  await source.getByRole("button", { name: "下载并安装" }).click();
  await expect(manager.getByRole("status").filter({ hasText: "已下载并安装「cutvoke.online-effects」v2.0.0" })).toBeVisible();
  const installed = manager.getByRole("list", { name: "已安装资源包版本" }).locator("li")
    .filter({ hasText: "cutvoke.online-effects" });
  await expect(installed).toContainText("发布者已验证 · cutvoke.demo");
  await expect(installed.getByRole("button", { name: "启用" })).toBeEnabled();
  await expect(manager.getByRole("button", { name: "回滚上一版本" })).toBeDisabled();
  await source.getByRole("button", { name: "移除" }).click();
  await expect(manager.locator(".resource-registry")).toContainText("尚未添加在线资源目录");
  await expect(installed).toBeVisible();
});

test("music library classifies imported audio as background music or sound effect", async ({ page, request }) => {
  const { name } = await createProject(request);
  const importedAudio = {
    assetId: "audio-role-demo",
    path: "C:/cutvoke/media/field-recording.wav",
    name: "field-recording.wav",
    size: 128,
    kind: "audio",
    duration: 4.5,
    hasVideo: false,
    hasAudio: true,
    width: null,
    height: null,
    createdAt: "2026-09-25T00:00:00.000Z",
    available: true,
    builtin: false,
    audioRole: "unclassified",
  };
  const builtinAudio = {
    assetId: "builtin_audio_ambient_pad",
    path: "C:/cutvoke/assets/audio/ambient_pad.wav",
    name: "内置·环境氛围",
    size: 256,
    kind: "audio",
    duration: 12,
    hasVideo: false,
    hasAudio: true,
    width: null,
    height: null,
    createdAt: "2026-09-25T00:00:00.000Z",
    available: true,
    builtin: true,
    audioRole: "music",
  };
  let savedRole = "unclassified";
  let failNextAudition = true;
  const auditionFixture = readFileSync(bgmFixture);
  await page.route(/\/api\/v1\/assets(?:\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ assets: [
      { ...importedAudio, audioRole: savedRole }, builtinAudio,
    ] }),
  }));
  await page.route(/\/api\/v1\/assets\/audio-role-demo\/media(?:\?.*)?$/, async (route) => {
    if (failNextAudition) {
      failNextAudition = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: "模拟音频服务暂时不可用" } }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "audio/wav", body: auditionFixture });
  });
  await page.route(/\/api\/v1\/assets\/audio-role-demo(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    savedRole = route.request().postDataJSON().audioRole;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...importedAudio, audioRole: savedRole }),
    });
  });
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "音乐" }).click();
  await page.getByRole("group", { name: "使用状态过滤" }).getByRole("button", { name: /当前工程未用/ }).click();
  await page.getByRole("button", { name: "试听 field-recording.wav" }).click();
  const auditionError = page.getByRole("alert").filter({ hasText: "音频无法播放" });
  await expect(auditionError).toBeVisible();
  await auditionError.getByRole("button", { name: "重试试听" }).click();
  await expect(auditionError).toHaveCount(0);
  await expect.poll(async () => page.locator(".media-audition audio")
    .evaluate((audio) => (audio as HTMLAudioElement).readyState)).toBeGreaterThanOrEqual(1);

  const role = page.getByRole("combobox", { name: "音频用途 field-recording.wav" });
  await expect(role).toHaveValue("unclassified");
  await page.getByRole("group", { name: "音频用途过滤" }).getByRole("button", { name: "未分类" }).click();
  await expect(page.locator(".media-item")).toHaveCount(1);
  await page.getByRole("group", { name: "音频用途过滤" }).getByRole("button", { name: "全部用途" }).click();
  await role.selectOption("sound_effect");
  await expect(role).toHaveValue("sound_effect");
  expect(savedRole).toBe("sound_effect");
  await page.getByRole("group", { name: "音频用途过滤" }).getByRole("button", { name: "音效" }).click();
  await expect(page.locator(".media-item")).toHaveCount(1);

  await page.reload();
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "音乐" }).click();
  await page.getByRole("group", { name: "使用状态过滤" }).getByRole("button", { name: /当前工程未用/ }).click();
  await expect(page.getByRole("combobox", { name: "音频用途 field-recording.wav" }))
    .toHaveValue("sound_effect");
  const sourceTabs = page.getByRole("tablist", { name: "素材来源" });
  await sourceTabs.getByRole("tab", { name: /内置资源/ }).click();
  await page.getByRole("group", { name: "音频用途过滤" }).getByRole("button", { name: "背景音乐" }).click();
  const builtinCard = page.locator(".media-item").filter({ hasText: "内置·环境氛围" });
  await expect(builtinCard).toHaveCount(1);
  await expect(builtinCard).toContainText("来源 CutVoke 合成 · MIT");
  await expect(page.getByRole("combobox", { name: "音频用途 内置·环境氛围" })).toBeDisabled();
  await sourceTabs.getByRole("tab", { name: /我的素材/ }).click();
  await page.getByRole("group", { name: "音频用途过滤" }).getByRole("button", { name: "背景音乐" }).click();
  await expect(page.locator(".media-item")).toHaveCount(0);
  await expect(page.getByText("没有匹配的音乐或音效。试试调整搜索词或使用状态筛选。"))
    .toBeVisible();
});

test("preset motion sample explains preview failure and retries the bundled video", async ({ page, request }) => {
  const { name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "特效" }).click();
  const previewButton = page.locator(".resource-card__thumbnail").first();
  await expect(previewButton).toBeVisible();
  await expect.poll(() => page.locator(".resource-effect-card:visible select").first().locator("option").count()).toBeGreaterThan(1);
  const previewRoute = "**/api/v1/presets/*/preview";
  await page.route(previewRoute, (route) => route.abort());
  await previewButton.click();

  const dialog = page.getByRole("dialog", { name: /动态样片/ });
  await expect(dialog.locator(".resource-sample-dialog__head small"))
    .toContainText("src/cutvoke/catalogs/builtin_presets.json");
  await expect(dialog.getByRole("alert")).toContainText("动态样片加载失败");
  const retry = dialog.getByRole("button", { name: "重试动态样片" });
  await expect(retry).toBeVisible();
  await page.unroute(previewRoute);
  await retry.click();
  await expect(dialog.getByRole("button", { name: "重试动态样片" })).toHaveCount(0);
  await expect.poll(async () => dialog.locator("video").evaluate((video) =>
    (video as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
  await dialog.getByRole("button", { name: "关闭动态样片" }).click();
});

test("botanical sticker atlas category previews and inserts a saved overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  const creativeTabs = page.getByRole("tablist", { name: "创作域" });
  const mediaTab = creativeTabs.getByRole("tab", { name: "素材" });
  const musicTab = creativeTabs.getByRole("tab", { name: "音乐" });
  await mediaTab.focus();
  await mediaTab.press("ArrowRight");
  await expect(musicTab).toBeFocused();
  await expect(musicTab).toHaveAttribute("aria-selected", "true");
  await mediaTab.click();

  const sourceTabs = page.getByRole("tablist", { name: "素材来源" });
  const mineTab = sourceTabs.getByRole("tab", { name: /我的素材/ });
  const builtinTab = sourceTabs.getByRole("tab", { name: /内置资源/ });
  await expect(sourceTabs.getByRole("tab")).toHaveCount(2);
  await expect(mineTab).toHaveAttribute("tabindex", "0");
  await mineTab.focus();
  await mineTab.press("ArrowRight");
  await expect(builtinTab).toBeFocused();
  await expect(builtinTab).toHaveAttribute("aria-selected", "true");
  await creativeTabs.getByRole("tab", { name: "贴纸" }).click();

  const category = page.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("花草");
  await expect(page.getByText("16 / 612")).toBeVisible();
  const card = page.locator(".sticker-card").filter({ hasText: "樱花枝" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const stickerScreenshot = resolve(process.cwd(), "../../.artifacts/playwright/botanical-sticker-library-20260924.png");
  mkdirSync(dirname(stickerScreenshot), { recursive: true });
  await page.screenshot({ path: stickerScreenshot, fullPage: false });
  const preview = card.locator("video");
  await expect(preview).toBeVisible();
  await expect(card.locator(".sticker-thumbnail img")).toBeVisible();
  await card.locator(".sticker-thumbnail").hover();
  await expect.poll(() => preview.evaluate((element) => (element as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.1);

  await card.getByRole("button", { name: "添加贴纸 樱花枝" }).click();
  await expect(page.getByText("已添加贴纸「樱花枝」到独立叠加轨")).toBeVisible();
  const hasSticker = async () => (await readProject(request, id)).sequence.tracks
    .flatMap((track) => track.clips)
    .some((clip) => hasBuiltinSticker(clip, "botanical_cherry_blossom.png"));
  await expect.poll(hasSticker).toBe(true);

  await page.reload();
  await openProject(page, name);
  expect(await hasSticker()).toBe(true);
});

test("travel-vlog sticker atlas previews and inserts a saved overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const category = page.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("旅行手帐");
  await expect(page.getByText("16 / 612")).toBeVisible();
  const card = page.locator(".sticker-card").filter({ hasText: "旅行路线地图" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const preview = card.locator("video");
  await expect(preview).toBeVisible();
  await expect(card.locator(".sticker-thumbnail img")).toBeVisible();
  await card.locator(".sticker-thumbnail").hover();
  await expect.poll(() => preview.evaluate((element) => (element as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.1);

  await card.getByRole("button", { name: "添加贴纸 旅行路线地图" }).click();
  await expect(page.getByText("已添加贴纸「旅行路线地图」到独立叠加轨")).toBeVisible();
  const hasSticker = async () => (await readProject(request, id)).sequence.tracks
    .some((track) => track.role === "sticker" && track.clips
      .some((clip) => hasBuiltinSticker(clip, "travel_map_route.png")));
  await expect.poll(hasSticker).toBe(true);

  await page.reload();
  await openProject(page, name);
  expect(await hasSticker()).toBe(true);
});

test("food-and-drink sticker category previews and inserts a saved overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const category = page.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("美食饮品");
  await expect(page.getByText("16 / 612")).toBeVisible();
  const card = page.locator(".sticker-card").filter({ hasText: "草莓奶油蛋糕" });
  await expect(card).toHaveCount(1);
  const preview = card.locator("video");
  await expect(preview).toBeVisible();
  await expect(card.locator(".sticker-thumbnail img")).toBeVisible();
  await card.locator(".sticker-thumbnail").hover();
  await expect.poll(() => preview.evaluate((element) => (element as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.1);

  await card.getByRole("button", { name: "添加贴纸 草莓奶油蛋糕" }).click();
  await expect(page.getByText("已添加贴纸「草莓奶油蛋糕」到独立叠加轨")).toBeVisible();
  const hasSticker = async () => (await readProject(request, id)).sequence.tracks
    .some((track) => track.role === "sticker" && track.clips
      .some((clip) => hasBuiltinSticker(clip, "food_strawberry_cake.png")));
  await expect.poll(hasSticker).toBe(true);

  await page.reload();
  await openProject(page, name);
  expect(await hasSticker()).toBe(true);
  const stickerClip = (await readProject(request, id)).sequence.tracks
    .find((track) => track.role === "sticker")?.clips
    .find((clip) => hasBuiltinSticker(clip, "food_strawberry_cake.png"));
  expect(stickerClip).toBeTruthy();
  await apply(request, id, "effect.remove", {
    clipId: stickerClip!.id, effectId: "cutvoke.transform",
  });
  await page.reload();
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "草莓奶油蛋糕" }).click();
  const stickerTransform = page.getByRole("region", { name: "贴纸变换" });
  await stickerTransform.getByRole("spinbutton", { name: "缩放倍率" }).fill("0.42");
  await expect.poll(async () => {
    const updated = (await readProject(request, id)).sequence.tracks
      .find((track) => track.role === "sticker")?.clips
      .find((clip) => clip.id === stickerClip!.id);
    return updated?.effects.find((effect) => effect.effectId === "cutvoke.transform")?.params?.scale;
  }).toBe(0.42);
});

test("manga-motion atlas offers the expanded preset set and inserts a full-frame sticker", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("漫画动感");
  await expect(page.getByText("33 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "黑白放射冲击线" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("manga-motion-atlas-v2-20260926.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 黑白放射冲击线" }).click();
  await expect(page.getByText("已添加贴纸「黑白放射冲击线」到独立叠加轨")).toBeVisible();
  const project = await readProject(request, id);
  const stickerClip = project.sequence.tracks.flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "manga_v2_bw_speed_burst.png"));
  expect(stickerClip).toBeTruthy();
  expect(stickerClip?.assetRef.resourceRef).toMatchObject({
    resourceId: "cutvoke.sticker.manga_v2_bw_speed_burst",
    packId: "cutvoke.builtin-resources",
    packVersion: await getBuiltinPackVersion(request),
    resourceVersion: "1.0.0",
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(stickerClip?.effects.find((effect) => effect.effectId === "cutvoke.transform")
    ?.params?.scale).toBe(0.92);
});

test("pixel-game effect atlas previews, exposes provenance, and inserts at the default scale", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("特效贴图");
  await expect(page.getByText("95 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "冰蓝像素护盾" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("pixel-game-effect-atlas-20260926.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 冰蓝像素护盾" }).click();
  await expect(page.getByText("已添加贴纸「冰蓝像素护盾」到独立叠加轨")).toBeVisible();
  const project = await readProject(request, id);
  const stickerClip = project.sequence.tracks.flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "fxoverlay_pixel_shield.png"));
  expect(stickerClip).toBeTruthy();
  expect(stickerClip?.assetRef.resourceRef).toMatchObject({
    resourceId: "cutvoke.sticker.fxoverlay_pixel_shield",
    packId: "cutvoke.builtin-resources",
    packVersion: await getBuiltinPackVersion(request),
    resourceVersion: "1.0.0",
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(stickerClip?.effects.find((effect) => effect.effectId === "cutvoke.transform")
    ?.params?.scale).toBe(0.92);
});

test("glass/liquid refraction atlas previews, exposes provenance, and inserts as a saved overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("特效贴图");
  await expect(page.getByText("95 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "青碧水纹焦散" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("glass-liquid-refraction-atlas-20260927.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 青碧水纹焦散" }).click();
  await expect(page.getByText("已添加贴纸「青碧水纹焦散」到独立叠加轨")).toBeVisible();
  const project = await readProject(request, id);
  const stickerClip = project.sequence.tracks.flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "fxoverlay_refraction_caustics_turquoise.png"));
  expect(stickerClip).toBeTruthy();
  expect(stickerClip?.assetRef.resourceRef).toMatchObject({
    resourceId: "cutvoke.sticker.fxoverlay_refraction_caustics_turquoise",
    packId: "cutvoke.builtin-resources",
    packVersion: await getBuiltinPackVersion(request),
    resourceVersion: "1.0.0",
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(stickerClip?.effects.find((effect) => effect.effectId === "cutvoke.transform")
    ?.params?.scale).toBe(0.92);
});

test("music-rhythm sticker atlas previews, exposes provenance, and inserts as an overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("音乐节奏");
  await expect(page.getByText("16 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "彩虹频谱光环" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("music-rhythm-overlay-atlas-20260926.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 彩虹频谱光环" }).click();
  await expect(page.getByText("已添加贴纸「彩虹频谱光环」到独立叠加轨")).toBeVisible();
  const project = await readProject(request, id);
  const stickerClip = project.sequence.tracks.flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "audiofx_spectrum_halo_rainbow.png"));
  expect(stickerClip).toBeTruthy();
  expect(stickerClip?.assetRef.resourceRef).toMatchObject({
    resourceId: "cutvoke.sticker.audiofx_spectrum_halo_rainbow",
    packId: "cutvoke.builtin-resources",
    packVersion: await getBuiltinPackVersion(request),
    resourceVersion: "1.0.0",
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(stickerClip?.effects.find((effect) => effect.effectId === "cutvoke.transform")
    ?.params?.scale).toBe(0.92);
});

test("weather-atmosphere atlas previews, exposes provenance, and inserts as an overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("特效贴图");
  await expect(page.getByText("95 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "密集雨幕" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("weather-atmosphere-overlay-atlas-20260926.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 密集雨幕" }).click();
  await expect(page.getByText("已添加贴纸「密集雨幕」到独立叠加轨")).toBeVisible();
  const project = await readProject(request, id);
  const stickerClip = project.sequence.tracks.flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "weatherfx_heavy_rain.png"));
  expect(stickerClip).toBeTruthy();
  expect(stickerClip?.assetRef.resourceRef).toMatchObject({
    resourceId: "cutvoke.sticker.weatherfx_heavy_rain",
    packId: "cutvoke.builtin-resources",
    packVersion: await getBuiltinPackVersion(request),
    resourceVersion: "1.0.0",
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(stickerClip?.effects.find((effect) => effect.effectId === "cutvoke.transform")
    ?.params?.scale).toBe(1.1);
});

test("East Asian ink atlas previews, exposes provenance, and inserts as an overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("特效贴图");
  await expect(page.getByText("95 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "朱红飞白笔势" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("east-asian-ink-motion-overlay-atlas-20260926.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 朱红飞白笔势" }).click();
  await expect(page.getByText("已添加贴纸「朱红飞白笔势」到独立叠加轨")).toBeVisible();
  const project = await readProject(request, id);
  const stickerClip = project.sequence.tracks.flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "inkfx_vermilion_slash.png"));
  expect(stickerClip).toBeTruthy();
  expect(stickerClip?.assetRef.resourceRef).toMatchObject({
    resourceId: "cutvoke.sticker.inkfx_vermilion_slash",
    packId: "cutvoke.builtin-resources",
    packVersion: await getBuiltinPackVersion(request),
    resourceVersion: "1.0.0",
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(stickerClip?.effects.find((effect) => effect.effectId === "cutvoke.transform")
    ?.params?.scale).toBe(1.1);
});

test("cinematic optical atlas previews, exposes provenance, and inserts as an overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("镜头光效");
  await expect(page.getByText("32 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "玫瑰色镜头光斑" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("cinematic-optical-overlay-atlas-20260926.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 玫瑰色镜头光斑" }).click();
  await expect(page.getByText("已添加贴纸「玫瑰色镜头光斑」到独立叠加轨")).toBeVisible();
  const project = await readProject(request, id);
  const stickerClip = project.sequence.tracks.flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "cinematic_optical_flare_rose.png"));
  expect(stickerClip).toBeTruthy();
  expect(stickerClip?.assetRef.resourceRef).toMatchObject({
    resourceId: "cutvoke.sticker.cinematic_optical_flare_rose",
    packId: "cutvoke.builtin-resources",
    packVersion: await getBuiltinPackVersion(request),
    resourceVersion: "1.0.0",
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});

for (const delayUndoSnapshot of [false, true]) test(`main-track auto-fit is independent from magnetism and leaves BGM independent${delayUndoSnapshot ? " with delayed undo snapshot and move commit" : ""}`, async ({ page, request }, testInfo) => {
  const { id, name, sources } = await createProject(request);
  for (let index = 3; index < 6; index += 1) {
    await apply(request, id, "clip.insert", {
      trackId: "v1", clipId: `color-${index}`, sourcePath: sources[index % sources.length],
      timelineStart: { num: index * 5, den: 1 },
      timelineEnd: { num: (index + 1) * 5, den: 1 },
    });
  }
  await apply(request, id, "track.add", { trackId: "a1", kind: "audio" });
  await apply(request, id, "clip.insert", {
    trackId: "a1", clipId: "bgm", sourcePath: bgmFixture,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 5, den: 1 },
  });
  await openProject(page, name);
  await page.getByRole("button", { name: "磁吸开关" }).click();
  const fitToggle = page.getByRole("button", { name: "主轨自动贴合开关" });
  await expect(fitToggle).toHaveAttribute("aria-pressed", "true");
  const mainLane = page.locator(".timeline-track__lane[data-track-id='v1']");
  const redClip = mainLane.locator('.clip-block[data-clip-id="color-0"]');
  const movedClipIds: string[] = [];
  page.on("request", outgoing => {
    if (outgoing.method() !== "POST" || outgoing.url().split("?")[0] !== new URL(apiPath(id) + "/commands", outgoing.url()).href) return;
    const command = outgoing.postDataJSON();
    if (command?.type === "clip.move") movedClipIds.push(command.payload.clipId);
  });

  const dragFirstClipToEnd = async (beforeCommit?: () => Promise<void>) => {
    // A backend revision does not prove that the undo snapshot is rendered.
    // Resolve the intended identity after its actual UI position is restored.
    await expect(redClip).toHaveAttribute("aria-label", /开始于 0\.000 秒/);
    await expect(mainLane.locator(".clip-block").first()).toHaveAttribute("data-clip-id", "color-0");
    const clipBox = await redClip.boundingBox();
    const laneBox = await mainLane.boundingBox();
    expect(clipBox && laneBox).toBeTruthy();
    const pixelsPerSecond = clipBox!.width / 5;
    const sourceX = clipBox!.x + clipBox!.width / 2;
    const destinationX = sourceX + 30 * pixelsPerSecond;
    const y = laneBox!.y + laneBox!.height / 2;
    await page.mouse.move(sourceX, y);
    await page.mouse.down();
    await page.mouse.move(destinationX, y, { steps: 12 });
    await expect(page.locator(".clip-block--ghost")).toBeVisible();
    if (await fitToggle.getAttribute("aria-pressed") === "true") {
      await expect(page.locator(".drag-time-tip")).toContainText("主轨贴合");
    }
    const committed = page.waitForResponse(response => {
      const outgoing = response.request();
      if (outgoing.method() !== "POST" || !response.url().split("?")[0].endsWith(apiPath(id) + "/commands")) return false;
      const command = outgoing.postDataJSON();
      return command?.type === "clip.move" && command.payload.clipId === "color-0";
    }, { timeout: 10_000 });
    await page.mouse.up();
    await beforeCommit?.();
    const response = await committed;
    expect(response.status()).toBe(200);
    const acknowledgement = await response.json();
    expect(acknowledgement.commandId).toBe(response.request().postDataJSON().commandId);
    const saved = await readProject(request, id);
    expect(saved.revision).toBe(acknowledgement.revision);
    const moved = saved.sequence.tracks.find(track => track.id === "v1")!.clips.find(clip => clip.id === "color-0")!;
    const renderedStart = seconds(moved.timelineStart).toFixed(3).replace(".", "\\.");
    await expect(redClip).toHaveAttribute("aria-label", new RegExp(`开始于 ${renderedStart} 秒`));
  };

  await dragFirstClipToEnd();
  const fitted = await readProject(request, id);
  const fittedMain = fitted.sequence.tracks.find((track) => track.id === "v1")!.clips;
  expect(seconds(fittedMain.find((clip) => clip.id === "color-0")!.timelineStart)).toBe(25);
  expect(seconds(fittedMain.find((clip) => clip.id === "color-1")!.timelineStart)).toBe(0);
  expect(seconds(fittedMain.find((clip) => clip.id === "color-2")!.timelineStart)).toBe(5);
  expect(seconds(fittedMain.find((clip) => clip.id === "color-5")!.timelineStart)).toBe(20);
  expect(seconds(fitted.sequence.tracks.find((track) => track.id === "a1")!.clips[0].timelineStart)).toBe(0);
  await expect(redClip).toHaveAttribute("aria-label", /开始于 25\.000 秒/);
  await expect(mainLane.locator(".clip-block").first()).toHaveAttribute("data-clip-id", "color-1");

  // The old sorted-times predicate is already true before undo, despite the
  // wrong first identity. Preserve that counterexample in the controlled case.
  expect(fittedMain.map(clip => seconds(clip.timelineStart)).sort((a, b) => a - b)).toEqual([0, 5, 10, 15, 20, 25]);
  let releaseUndoSnapshot!: () => void;
  const undoSnapshotGate = new Promise<void>(resolve => { releaseUndoSnapshot = resolve; });
  let holdUndoSnapshot = delayUndoSnapshot, heldUndoSnapshots = 0;
  if (delayUndoSnapshot) await page.route(`**/projects/${id}/sync?*`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    if (holdUndoSnapshot && snapshot.revision === String(BigInt(fitted.revision) + 1n) && !snapshot.unchanged) {
      heldUndoSnapshots += 1;
      await undoSnapshotGate;
    }
    await route.fulfill({ response });
  });
  try {
    await page.getByRole("button", { name: "撤销" }).click();
    await expect.poll(async () => {
      const project = await readProject(request, id);
      return project.sequence.tracks.find((track) => track.id === "v1")!.clips
        .map(clip => [clip.id, seconds(clip.timelineStart)] as const)
        .sort((a, b) => a[0].localeCompare(b[0]));
    }).toEqual(Array.from({ length: 6 }, (_, index) => [`color-${index}`, index * 5]));
    if (delayUndoSnapshot) {
      await expect.poll(() => heldUndoSnapshots).toBeGreaterThan(0);
      await expect(redClip).toHaveAttribute("aria-label", /开始于 25\.000 秒/);
      await expect(mainLane.locator(".clip-block").first()).toHaveAttribute("data-clip-id", "color-1");
      expect(movedClipIds).toEqual(["color-0"]);
      await testInfo.attach("undo-readiness-counterexample", { contentType: "application/json", body: JSON.stringify({
        backendRestored: true, uiSnapshotHeld: true, staleFirstClip: "color-1", intendedClip: "color-0",
        sortedTimesBeforeUndo: [0, 5, 10, 15, 20, 25],
      }) });
    }
  } finally { holdUndoSnapshot = false; releaseUndoSnapshot(); }
  await expect(redClip).toHaveAttribute("aria-label", /开始于 0\.000 秒/);
  await expect(mainLane.locator('.clip-block[data-clip-id="color-1"]')).toHaveAttribute("aria-label", /开始于 5\.000 秒/);
  await fitToggle.click();
  await expect(fitToggle).toHaveAttribute("aria-pressed", "false");
  let releaseMove!: () => void;
  const moveGate = new Promise<void>(resolve => { releaseMove = resolve; });
  let heldMove = false;
  if (delayUndoSnapshot) await page.route(`**/projects/${id}/commands`, async route => {
    const command = route.request().postDataJSON();
    if (command?.type === "clip.move" && command.payload.clipId === "color-0") {
      heldMove = true;
      await moveGate;
    }
    await route.continue();
  });
  try {
    await dragFirstClipToEnd(delayUndoSnapshot ? async () => {
      await expect.poll(() => heldMove).toBe(true);
      const pending = await readProject(request, id);
      expect(seconds(pending.sequence.tracks.find(track => track.id === "v1")!.clips
        .find(clip => clip.id === "color-0")!.timelineStart)).toBe(0);
      await expect(redClip).toHaveAttribute("aria-label", /开始于 0\.000 秒/);
      await testInfo.attach("pointer-release-before-commit", { contentType: "application/json", body: JSON.stringify({
        pointerReleased: true, commandSubmissionHeld: true, backendStart: 0, intendedStart: 30,
      }) });
      releaseMove();
    } : undefined);
  } finally { releaseMove(); }
  const gapped = await readProject(request, id);
  const gappedMain = gapped.sequence.tracks.find((track) => track.id === "v1")!.clips;
  expect(seconds(gappedMain.find((clip) => clip.id === "color-0")!.timelineStart)).toBeCloseTo(30, 0);
  expect(seconds(gappedMain.find((clip) => clip.id === "color-1")!.timelineStart)).toBe(5);
  expect(seconds(gappedMain.find((clip) => clip.id === "color-2")!.timelineStart)).toBe(10);
  expect(seconds(gappedMain.find((clip) => clip.id === "color-5")!.timelineStart)).toBe(25);
  expect(seconds(gapped.sequence.tracks.find((track) => track.id === "a1")!.clips[0].timelineStart)).toBe(0);
  expect(movedClipIds).toEqual(["color-0", "color-0"]);
  await page.reload();
  const reopened = await readProject(request, id);
  expect(seconds(reopened.sequence.tracks.find((track) => track.id === "v1")!.clips
    .find((clip) => clip.id === "color-0")!.timelineStart)).toBeCloseTo(30, 0);
});

test("six-clip high-density timeline locates a seam and trims to an exact frame", async ({ page, request }) => {
  const fixture = await readProject(request, "e2e-fixture");
  const sources = fixture.sequence.tracks[0].clips.map((clip) => clip.assetRef.sourcePath);
  const id = `timeline-density-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const name = `高密度时间线 ${id}`;
  const created = await request.post("/api/v1/projects", {
    data: { projectId: id, name, width: 160, height: 90, fps: 15 },
  });
  expect(created.status()).toBe(201);
  await apply(request, id, "track.add", { trackId: "v1", kind: "video" });
  await apply(request, id, "track.add", { trackId: "music", kind: "audio" });
  for (let index = 0; index < 6; index += 1) {
    await apply(request, id, "clip.insert", {
      trackId: "v1", clipId: `shot-${index + 1}`, sourcePath: sources[index % sources.length],
      timelineStart: { num: index * 2, den: 1 },
      timelineEnd: { num: index * 2 + 2, den: 1 },
    });
  }
  await apply(request, id, "clip.insert", {
    trackId: "music", clipId: "bgm", sourcePath: bgmFixture,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 12, den: 1 },
  });
  await apply(request, id, "caption.add", {
    captionId: "caption-third-shot", text: "第三段字幕",
    start: { num: 4, den: 1 }, end: { num: 6, den: 1 },
  });
  await apply(request, id, "effect.add", {
    clipId: "shot-3", effectId: "cutvoke.fx.vibrance", params: { intensity: 0.25 },
  });
  await page.setViewportSize({ width: 760, height: 900 });
  await openProject(page, name);

  const mainLane = page.locator(".timeline-track__lane[data-track-id='v1']");
  const musicLane = page.locator(".timeline-track__lane[data-track-id='music']");
  const captionLane = page.getByTestId("caption-timeline-track");
  const caption = page.getByTestId("caption-timeline-clip");
  await expect(mainLane.locator(".clip-block")).toHaveCount(6);
  await expect(musicLane.locator(".clip-block")).toHaveCount(1);
  const collapsedEffects = page.locator(".timeline-track--effects-collapsed");
  await expect(collapsedEffects).toHaveCount(1);
  expect((await collapsedEffects.boundingBox())!.height).toBe(16);
  await expect(collapsedEffects.locator(".effect-overview__line")).toHaveCount(1);
  await expect(page.getByTestId("effect-segment")).toHaveCount(0);
  const beforeDisclosure = await readProject(request, id);
  const disclosure = collapsedEffects.locator(".timeline-track__label--effects");
  await disclosure.focus();
  await disclosure.press("Enter");
  await expect(page.locator(".timeline-track__label--effects")).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("effect-segment")).toBeVisible();
  await page.locator(".timeline-track__label--effects").press("Space");
  await expect(collapsedEffects).toHaveCount(1);
  await collapsedEffects.locator(".effect-overview").click({ position: { x: 90, y: 7 } });
  await expect(page.getByTestId("effect-segment")).toBeVisible();
  expect(await readProject(request, id)).toEqual(beforeDisclosure);
  await expect(captionLane).toBeVisible();
  await expect(caption).toContainText("第三段字幕");
  await caption.click();
  await expect(caption).toHaveAttribute("aria-pressed", "true");
  const ruler = page.getByRole("slider", { name: "时间线播放头" });
  // A pointer selects its actual position inside a caption; keyboard selection
  // from outside the interval locates its first frame.
  await expect(ruler).toHaveAttribute("aria-valuenow", "5");
  await ruler.focus();
  await ruler.press("Home");
  await caption.focus();
  await caption.press("Enter");
  await expect(ruler).toHaveAttribute("aria-valuenow", "4");

  const startedAt = Date.now();
  await page.getByRole("button", { name: "在 6.00 秒的片段接缝添加转场" }).click();
  await expect(ruler).toHaveAttribute("aria-valuenow", "6");
  const thirdClip = mainLane.locator(".clip-block").nth(2);
  await thirdClip.click();
  const zoomIn = page.locator(".timeline__zoom button[aria-label='放大']");
  for (let level = 0; level < 7 && await zoomIn.isEnabled(); level += 1) {
    await zoomIn.click();
  }
  const trimHandle = thirdClip.locator(".clip-block__drag--r");
  const handleBox = await trimHandle.boundingBox();
  expect(handleBox).toBeTruthy();
  const centerY = handleBox!.y + handleBox!.height / 2;
  const centerX = handleBox!.x + handleBox!.width / 2;
  await page.mouse.move(centerX, centerY);
  await page.mouse.down();
  // Project frame 88 at 15fps is 5.8667s, two frames before the 6s seam.
  await page.mouse.move(centerX - (2 / 15) * 320, centerY, { steps: 8 });
  const trimReadout = page.getByTestId("clip-trim-readout");
  await expect(trimReadout).toHaveAttribute("data-edge-frame", "88");
  await expect(trimReadout).toHaveAttribute("data-duration-frames", "28");
  await expect(trimReadout).toContainText("0:05.867");
  await page.mouse.up();

  const shotEnd = async () => {
    const project = await readProject(request, id);
    return project.sequence.tracks.find((track) => track.id === "v1")!
      .clips.find((clip) => clip.id === "shot-3")!.timelineEnd;
  };
  await expect.poll(shotEnd).toEqual({ num: "88", den: "15" });
  await expect(thirdClip).toHaveAttribute("aria-label", /1\.9 秒/);
  expect(Date.now() - startedAt).toBeLessThan(10_000);

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(shotEnd).toEqual({ num: "6", den: "1" });
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(shotEnd).toEqual({ num: "88", den: "15" });

  const zoomOut = page.locator(".timeline__zoom button[aria-label='缩小']");
  for (let level = 0; level < 4 && await zoomOut.isEnabled(); level += 1) {
    await zoomOut.click();
  }
  await thirdClip.click();
  const lowZoomBox = await thirdClip.boundingBox();
  expect(lowZoomBox).toBeTruthy();
  const lowZoomHandle = thirdClip.locator(".clip-block__drag--r");
  const lowHandleBox = await lowZoomHandle.boundingBox();
  expect(lowHandleBox).toBeTruthy();
  const lowStartX = lowHandleBox!.x + lowHandleBox!.width / 2;
  const lowCenterY = lowHandleBox!.y + lowHandleBox!.height / 2;
  const lowZoomPixelsPerSecond = lowZoomBox!.width / 2;
  const fourFramesAtLowZoom = (4 / 15) * lowZoomPixelsPerSecond;
  expect(fourFramesAtLowZoom).toBeGreaterThanOrEqual(4);
  await page.mouse.move(lowStartX, lowCenterY);
  await page.mouse.down();
  await page.mouse.move(lowStartX - fourFramesAtLowZoom, lowCenterY, { steps: 4 });
  await expect(trimReadout).toHaveAttribute("data-edge-frame", "84");
  await expect(trimReadout).toHaveAttribute("data-duration-frames", "24");
  await page.mouse.up();
  await expect.poll(async () => seconds(await shotEnd())).toBeCloseTo(84 / 15, 6);


  // Scrubbing near an edge must not fight automatic playhead following.
  while (await page.locator(".timeline__zoom-val").textContent() !== "80px/s") {
    const value = Number((await page.locator(".timeline__zoom-val").textContent())!.split("px")[0]);
    await page.locator(`.timeline__zoom button[aria-label='${value < 80 ? "放大" : "缩小"}']`).click();
  }
  await ruler.focus();
  await page.keyboard.press("Home");
  // At this narrow viewport the creative panel is an overlay drawer. Close it
  // before dragging the playhead beneath it, as a pointer user must do.
  await page.getByRole("button", { name: "隐藏素材面板", exact: true }).click();
  const scroller = page.locator(".timeline__scroller");
  await scroller.evaluate((element) => { element.scrollLeft = 0; });
  const head = (await page.locator(".timeline-playhead__drag").boundingBox())!;
  const scrollBox = (await scroller.boundingBox())!;
  const beforeScrub = await readProject(request, id);
  await page.mouse.move(head.x + head.width / 2, head.y + 8);
  await page.mouse.down();
  await page.mouse.move(scrollBox.x + scrollBox.width - 18, head.y + 8, { steps: 8 });
  await page.waitForTimeout(200);
  const firstScroll = await scroller.evaluate((element) => element.scrollLeft);
  expect(firstScroll).toBeGreaterThan(0);
  expect(firstScroll).toBeLessThan(90);
  expect(Number(await ruler.getAttribute("aria-valuenow"))).toBeLessThan(11);
  await page.waitForTimeout(200);
  const secondScroll = await scroller.evaluate((element) => element.scrollLeft);
  expect(secondScroll).toBeGreaterThan(firstScroll);
  expect(secondScroll - firstScroll).toBeLessThan(90);
  await page.mouse.up();
  const released = await scroller.evaluate((element) => element.scrollLeft);
  await page.waitForTimeout(150);
  expect(await scroller.evaluate((element) => element.scrollLeft)).toBe(released);
  expect(await readProject(request, id)).toEqual(beforeScrub);
  expect(await mainLane.locator("..").locator(".timeline-track__label").evaluate((label) => {
    const rect = label.getBoundingClientRect();
    return !!document.elementFromPoint(rect.right - 12, rect.y + rect.height / 2)?.closest(".timeline-track__label");
  })).toBe(true);
});

test("dropping library media over a clip inserts at its boundary without splitting it", async ({ page, request }) => {
  const { id, name, sources } = await createProject(request);
  await openProject(page, name);
  const lane = page.locator(".timeline-track__lane[data-track-id='v1']");
  const green = page.locator(".clip-block").filter({ hasText: "green.mp4" });
  const box = await green.boundingBox();
  expect(box).toBeTruthy();
  const dragData = await page.evaluateHandle((sourcePath) => {
    const transfer = new DataTransfer();
    transfer.setData("text/cutvoke-media", JSON.stringify({ sourcePath, kind: "video" }));
    return transfer;
  }, sources[0]);
  const atX = box!.x + box!.width * 0.75;
  const atY = box!.y + box!.height / 2;
  await lane.dispatchEvent("dragover", { dataTransfer: dragData, clientX: atX, clientY: atY });
  await expect(page.locator(".timeline-track__insert-target")).toBeVisible();
  await lane.dispatchEvent("drop", { dataTransfer: dragData, clientX: atX, clientY: atY });
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks[0].clips.length).toBe(4);
  const project = await readProject(request, id);
  const clips = project.sequence.tracks[0].clips;
  const greenAfter = clips.find((clip) => clip.id === "color-1")!;
  const blueAfter = clips.find((clip) => clip.id === "color-2")!;
  expect(greenAfter.timelineStart).toEqual({ num: "5", den: "1" });
  expect(greenAfter.timelineEnd).toEqual({ num: "10", den: "1" });
  expect(blueAfter.timelineStart).toEqual({ num: "15", den: "1" });
});

test("first ready window opens editing while continuous preparation keeps running", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  let firstReady = false;
  let polls = 0;
  let cancels = 0;
  const job = () => ({ jobId: "progressive-opening", state: "running", phase: "rendering",
    completedWindows: firstReady ? 1 : 0, totalWindows: 4, progress: firstReady ? 25 : 0,
    cached: false, currentWindow: firstReady ? 2 : 1, windowStart: firstReady ? 2 : 0,
    windowEnd: firstReady ? 4 : 2, elapsedSeconds: 1 });
  await page.route(`**/projects/${id}/preview-jobs`, route => route.fulfill({
    contentType: "application/json", body: JSON.stringify(job()),
  }));
  await page.route("**/preview-jobs/progressive-opening", route => {
    polls += 1;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(job()) });
  });
  await page.route("**/preview-jobs/progressive-opening/cancel", route => {
    cancels += 1;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(job()) });
  });
  await page.goto("/");
  await page.getByRole("button", { name: `打开工程 ${name}` }).click();
  await expect(page.locator(".project-loading")).toBeVisible();
  firstReady = true;
  await expect(page.getByRole("heading", { name: "时间线" })).toBeVisible();
  await expect(page.locator(".project-loading")).toBeHidden();
  const before = polls;
  await expect.poll(() => polls).toBeGreaterThan(before + 1);
  expect(cancels).toBe(0);
  const video = page.locator("video.player__video");
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
  const ruler = page.getByRole("slider", { name: "时间线播放头" });
  const bounds = await ruler.boundingBox();
  await page.mouse.click(bounds!.x + 6.5 * 40, bounds!.y + bounds!.height / 2);
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeCloseTo(.5, 0);
  expect(cancels).toBe(0);
});

test("first composed frame opens editing before any playback window finishes", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  let polls = 0;
  let completedFrames=0;
  let windowRequests=0;
  await page.route(`**/projects/${id}/preview-frame?*`,async route => {
    const response=await route.fetch();
    completedFrames+=1;
    await route.fulfill({response});
  });
  await page.route(`**/projects/${id}/preview-window?*`,async route => {
    // The paused player must show its frame before a video encode can occupy
    // the render slot. Reuse of an existing video remains independently cached.
    expect(completedFrames).toBeGreaterThanOrEqual(2);
    windowRequests+=1;
    await route.continue();
  });
  const job = { jobId: "frame-first-opening", state: "running", phase: "rendering",
    completedWindows: 0, totalWindows: 4, progress: 0, cached: false,
    currentWindow: 1, windowStart: 0, windowEnd: 2, elapsedSeconds: 1 };
  await page.route(`**/projects/${id}/preview-jobs`, route => route.fulfill({
    contentType: "application/json", body: JSON.stringify(job),
  }));
  await page.route("**/preview-jobs/frame-first-opening", route => {
    polls += 1;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(job) });
  });
  await page.route("**/preview-jobs/frame-first-opening/cancel", route => route.fulfill({
    contentType: "application/json", body: JSON.stringify(job),
  }));
  await page.goto("/");
  await page.getByRole("button", { name: `打开工程 ${name}` }).click();
  await expect(page.getByRole("heading", { name: "时间线" })).toBeVisible();
  await expect(page.locator(".project-loading")).toBeHidden();
  const before=polls;
  await expect.poll(() => polls).toBeGreaterThan(before+1);
  await expect.poll(() => windowRequests).toBeGreaterThan(0);
});

test("uncached ruler dragging updates a composed frame before pointer release", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  const frames: Array<{ time: number; size: string | null }> = [];
  await page.route(`**/projects/${id}/preview-frame?*`, async route => {
    const url = new URL(route.request().url());
    frames.push({ time: Number(url.searchParams.get("t")), size: url.searchParams.get("size") });
    await new Promise(resolve => setTimeout(resolve, 120));
    await route.fulfill({ contentType: "image/png", body: readFileSync(imageFixture) });
  });
  const job = { jobId: "drag-frames", state: "running", phase: "rendering", completedWindows: 0,
    totalWindows: 4, progress: 0, cached: false, currentWindow: 1, windowStart: 0, windowEnd: 2 };
  await page.route(`**/projects/${id}/preview-jobs`, route => route.fulfill({ json: job }));
  await page.route("**/preview-jobs/drag-frames", route => route.fulfill({ json: job }));
  await page.route("**/preview-jobs/drag-frames/cancel", route => route.fulfill({ json: job }));
  await page.goto("/");
  await page.getByRole("button", { name: `打开工程 ${name}` }).click();
  await expect(page.locator(".project-loading")).toBeHidden();
  const ruler = page.locator(".timeline-ruler");
  await expect(ruler).toBeVisible();
  const geometry = await ruler.evaluate(element => {
    const box = element.getBoundingClientRect();
    const ticks = Array.from(element.querySelectorAll<HTMLElement>(".timeline-ruler__tick"))
      .filter(t => t.querySelector(".timeline-ruler__label")).slice(0, 2);
    return { x: box.x, y: box.y + box.height / 2,
      scale: parseFloat(ticks[1].style.left) - parseFloat(ticks[0].style.left) };
  });
  // Tick labels are two seconds apart at the default zoom.
  await page.mouse.move(geometry.x + geometry.scale * 2.25, geometry.y);
  await page.mouse.down();
  try {
    await expect.poll(() => frames.filter(f => f.size === "960x540" && f.time > 4).length).toBeGreaterThan(0);
    await expect(page.locator(".player__poster")).toBeVisible();
    const before = frames.length;
    await page.mouse.move(geometry.x + geometry.scale * 2.75, geometry.y);
    await expect.poll(() => frames.length).toBeGreaterThan(before);
    await expect.poll(() => frames.at(-1)?.time || 0).toBeGreaterThan(5);
    await expect.poll(async () => Number(await page.locator(".player__poster").getAttribute("data-preview-time"))).toBeGreaterThan(5);
  } finally { await page.mouse.up(); }
  await expect.poll(() => frames.filter(f => f.size === "1920x1080" && f.time > 5).length).toBeGreaterThan(0);
});

test("effect numeric edits request a fresh composed preview after commit", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  const clipId = (await readProject(request, id)).sequence.tracks[0].clips[0].id;
  await apply(request, id, "effect.add", { clipId, effectId: "cutvoke.fx.glow", params: { intensity: 0.25 } });
  let frames = 0;
  page.on("request", r => { if (r.url().includes(`/projects/${id}/preview-frame?`)) frames += 1; });
  await openProject(page, name);
  await page.locator(`[data-clip-id="${clipId}"]`).first().click();
  const effect = page.locator('details.inspector__effect-params[data-effect-id="cutvoke.fx.glow"]');
  await expect(effect).toBeVisible();
  if (!await effect.evaluate(e => (e as HTMLDetailsElement).open)) await effect.locator("summary").click();
  const before = frames;
  const intensity = effect.locator('input[type="number"]').first();
  await intensity.fill("0.65");
  await intensity.press("Tab");
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks.flatMap(t => t.clips)
    .find(c => c.id === clipId)?.effects.find(e => e.effectId === "cutvoke.fx.glow")?.params?.intensity).toBe(0.65);
  await expect.poll(() => frames).toBeGreaterThan(before);
});

test("buffering keeps the video position and size fixed", async ({ page, request }) => {
  // Exercise the server-video fallback: a healthy native source compositor
  // deliberately hides video buffering because it can still present pixels.
  await page.route("**/source-media?*", route => route.abort());
  const { name } = await createProject(request);
  await openProject(page, name);
  const video = page.locator("video.player__video");
  await expect.poll(() => video.evaluate((element) =>
    (element as HTMLVideoElement).readyState)).toBeGreaterThan(1);
  const before = await video.boundingBox();
  expect(before).toBeTruthy();
  // Exercise the real waiting/canplay handlers even on a fully cached window.
  await page.getByRole("button", { name: "播放", exact: true }).click();
  // Native playing/canplay can otherwise arrive after the synthetic waiting
  // event and immediately clear it. Wait for the play promise to settle first.
  await video.evaluate((element) => (element as HTMLVideoElement).play());
  await video.dispatchEvent("waiting");
  await expect(page.getByText("播放缓冲中…", { exact: true })).toBeVisible();
  const waiting = await video.boundingBox();
  await video.dispatchEvent("canplay");
  await expect(page.getByText("播放缓冲中…", { exact: true })).toBeHidden();
  const after = await video.boundingBox();
  for (const bounds of [waiting, after]) {
    expect(bounds).toBeTruthy();
    for (const key of ["x", "y", "width", "height"] as const) {
      expect(Math.abs(bounds![key] - before![key])).toBeLessThan(.1);
    }
  }
});

test("prepared playback follows the ruler, stops at the end, and survives an Agent subtitle edit", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  const ruler = page.getByRole("slider", { name: "时间线播放头" });
  const bounds = await ruler.boundingBox();
  expect(bounds).toBeTruthy();
  const video = page.locator("video.player__video");
  await page.mouse.click(bounds!.x + 7.6 * 40, bounds!.y + bounds!.height / 2);
  // This scenario verifies prepared playback. A healthy source/audio clock
  // can finish the short remainder while the continuous decoder is loading.
  await expect(video).toHaveAttribute("src", /preview-jobs\/[^/]+\/media/);
  await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).readyState)).toBeGreaterThan(1);
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeGreaterThan(8.25);
  await expect(video).toHaveAttribute("src", /preview-jobs\/[^/]+\/media/);
  await page.getByRole("button", { name: "暂停", exact: true }).click();
  await page.mouse.click(bounds!.x + 9 * 40, bounds!.y + bounds!.height / 2);
  await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeCloseTo(9, 0);
  await expect(video).toHaveAttribute("src", /preview-jobs\/[^/]+\/media/);
  await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).readyState)).toBeGreaterThan(1);
  const color = await video.evaluate((element) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1; canvas.height = 1;
    const context = canvas.getContext("2d")!;
    context.drawImage(element as HTMLVideoElement, 80, 45, 1, 1, 0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data];
  });
  expect(color[1]).toBeGreaterThan(color[0] * 1.4);
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await page.mouse.click(bounds!.x + 10 * 40, bounds!.y + bounds!.height / 2);
  await page.waitForTimeout(350);
  expect(Number(await ruler.getAttribute("aria-valuenow"))).toBeGreaterThan(9.8);
  expect(await video.evaluate((element) => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(9.8);
  await page.getByRole("button", { name: "暂停", exact: true }).click();

  const before = await video.getAttribute("src");
  await video.evaluate((element) => { (window as Window & { oldVideo?: Element }).oldVideo = element; });
  const lock = await request.post(`${apiPath(id)}/edit-lock`, {
    data: { owner: "subtitle-agent", ttlSeconds: 30 },
  });
  expect(lock.ok()).toBeTruthy();
  const leaseId = (await lock.json()).lease.leaseId as string;
  const current = await readProject(request, id);
  const patch = await request.post(`${apiPath(id)}/commands`, {
    data: {
      type: "caption.patch", expectedRevision: current.revision,
      editLeaseId: leaseId, actor: { kind: "agent", id: "subtitle-agent" },
      payload: { updates: [{ captionId: "caption-one", text: "AI 已修正" }] },
    },
  });
  expect(patch.ok(), await patch.text()).toBeTruthy();
  await expect(page.getByText("Agent 正在编辑", { exact: true })).toBeVisible();
  await expect.poll(async () => video.evaluate((element) => element ===
    (window as Window & { oldVideo?: Element }).oldVideo)).toBe(true);
  expect(await video.getAttribute("src")).toBe(before);
  await page.keyboard.press("Control+z");
  expect((await readProject(request, id)).revision).toBe((await patch.json()).revision);
  const release = await request.post(`${apiPath(id)}/edit-lock/release`, { data: { leaseId } });
  expect(release.ok()).toBeTruthy();
  await expect(page.getByText("Agent 正在编辑", { exact: true })).toBeHidden();

  await ruler.focus();
  await ruler.press("End");
  await expect(ruler).toHaveAttribute("aria-valuenow", "15");
  await page.getByRole("button", { name: "停止" }).click();
  // Use the ruler's frame-aware navigation rather than cached pixel bounds:
  // layout/scroll changes after Stop must not turn the near-end seek into a no-op.
  await ruler.press("End");
  for (let frame = 0; frame < 3; frame++) await ruler.press("ArrowLeft");
  await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeCloseTo(14.8, 4);
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await expect(page.getByRole("button", { name: "播放", exact: true })).toBeVisible({ timeout: 8_000 });
  await expect(ruler).toHaveAttribute("aria-valuenow", "15");

  await page.reload();
  // Reload starts on Home; await the async project list instead of making a
  // one-shot isVisible decision before its response has arrived.
  await page.getByRole("button", { name: `打开工程 ${name}`, exact: true }).click();
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "字幕" }).click();
  await expect(page.getByRole("button", { name: "选择字幕 caption-one" }))
    .toContainText("AI 已修正");
});

test("player explains missing media and lets the user retry a failed preview", async ({ page, request }) => {
  let frameRequests = 0;
  // Exercise the supported fallback used when a server has no preparation API.
  await page.route("**/projects/*/preview-jobs", route => route.fulfill({ status: 404,
    contentType: "application/json", body: JSON.stringify({ error: { code: "NOT_FOUND" } }) }));
  await page.route(/preview-window/, async (route) => route.fulfill({
    status: 422,
    contentType: "application/json",
    body: JSON.stringify({ error: {
      code: "PREVIEW_FAILED",
      message: "source file missing for clip green: C:\\lost\\green.mp4",
    } }),
  }));
  await page.route(/preview-frame/, async (route) => {
    frameRequests += 1;
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ error: {
        code: "PREVIEW_FAILED",
        message: "source file missing for clip green: C:\\lost\\green.mp4",
      } }),
    });
  });

  const { name } = await createProject(request);
  await openProject(page, name);
  const error = page.getByRole("alert");
  await expect(error).toContainText("素材文件不存在");
  await expect(error).toContainText("C:\\lost\\green.mp4");

  const requestsBeforeRetry = frameRequests;
  await page.getByRole("button", { name: "重试预览" }).click();
  await expect.poll(() => frameRequests).toBeGreaterThan(requestsBeforeRetry);
});

test("relinking a missing source restores the current preview window", async ({ page, request }) => {
  const assetName = `e2e-relink-${Date.now()}.png`;
  const id = `relink-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const name = `回归 ${id}`;
  const created = await request.post("/api/v1/projects", {
    data: { projectId: id, name, width: 160, height: 90, fps: 15 },
  });
  expect(created.status()).toBe(201);
  const upload = await request.post(`/api/v1/assets?name=${encodeURIComponent(assetName)}&projectId=${encodeURIComponent(id)}`, {
    headers: { "Content-Type": "application/octet-stream" },
    data: readFileSync(imageFixture),
  });
  expect(upload.ok(), await upload.text()).toBeTruthy();
  const asset = await upload.json() as { assetId: string; path: string };
  await apply(request, id, "track.add", { trackId: "v1", kind: "video" });
  await apply(request, id, "clip.insert", {
    trackId: "v1", clipId: "relinked-image", sourcePath: asset.path,
    assetId: asset.assetId, timelineStart: { num: 0, den: 1 },
    timelineEnd: { num: 4, den: 1 },
  });
  const createdProject = await readProject(request, id);
  expect(createdProject.sequence.tracks.map((track) => ({
    id: track.id,
    kind: track.kind,
    clipIds: track.clips.map((clip) => clip.id),
  }))).toEqual([{ id: "v1", kind: "video", clipIds: ["relinked-image"] }]);
  unlinkSync(asset.path);

  try {
    await openProject(page, name, true);
    const previewError = page.locator(".player__preview-error");
    await expect(previewError).toContainText("素材文件不存在");

    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("button", { name: `重新链接 ${assetName}` }).click(),
    ]);
    await chooser.setFiles(imageFixture);
    await expect(page.getByRole("contentinfo")).toContainText("已重新链接 decor_sparkles.png");

    const video = page.locator("video.player__video");
    await expect(video).toHaveAttribute("data-preview-source", /restore=1/);
    await expect.poll(() => video.evaluate((element) =>
      (element as HTMLVideoElement).readyState)).toBeGreaterThan(1);
    await expect(previewError).toHaveCount(0);
    expect(statSync(asset.path).isFile()).toBe(true);
    expect(readFileSync(asset.path)).toEqual(readFileSync(imageFixture));
    const listed = await request.get(`/api/v1/assets?projectId=${encodeURIComponent(id)}`);
    const assets = (await listed.json()).assets as Array<{ assetId: string; available: boolean }>;
    expect(assets.find((item) => item.assetId === asset.assetId)?.available).toBe(true);
  } finally {
    try {
      statSync(asset.path);
    } catch {
      await request.post(
        `/api/v1/assets/${encodeURIComponent(asset.assetId)}/relink?name=${encodeURIComponent(assetName)}&projectId=${encodeURIComponent(id)}`,
        { headers: { "Content-Type": "application/octet-stream" }, data: readFileSync(imageFixture) },
      );
    }
  }
});

test("subtitle word highlighting composes with typewriter entrance and survives reload", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "caption.update", {
    captionId: "caption-one",
    text: "第一句 第二句",
    words: [
      { text: "第一句", start: { num: "1", den: "1" }, end: { num: "2", den: "1" } },
      { text: "第二句", start: { num: "2", den: "1" }, end: { num: "3", den: "1" } },
    ],
    wordHighlightColor: "#ff0000",
  });
  await openProject(page, name);
  const captionTab = page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "字幕" });
  await captionTab.click();
  await page.getByRole("button", { name: "选择字幕 caption-one" }).click();

  const highlight = page.getByRole("button", { name: "逐词高亮" });
  await expect(highlight).toBeEnabled();
  await expect(highlight).toHaveAttribute("aria-pressed", "true");
  await page.getByLabel("字幕入场出场动画").selectOption("typewriter-mid");
  await expect.poll(async () => {
    const caption = (await readProject(request, id)).sequence.captions[0];
    return [caption.animInStyle, caption.wordHighlightColor];
  }).toEqual(["typewriter", "#FF0000"]);
  await page.getByLabel("字幕循环动画").selectOption("pulse");
  await expect.poll(async () => (await readProject(request, id)).sequence.captions[0].animLoopStyle)
    .toBe("pulse");
  await page.getByLabel("字幕循环周期").selectOption("500");
  await expect.poll(async () => (await readProject(request, id)).sequence.captions[0].animLoopMs)
    .toBe(500);
  await expect(highlight).toBeEnabled();
  await expect(highlight).toHaveAttribute("aria-pressed", "true");
  const overlayText = page.locator(".caption-overlay__text").first();
  await expect(overlayText).toHaveText("第");
  await expect(overlayText.locator("span").first()).toHaveCSS("color", "rgb(255, 0, 0)");

  await page.reload();
  await openProject(page, name);
  await captionTab.click();
  await page.getByRole("button", { name: "选择字幕 caption-one" }).click();
  await expect(page.getByLabel("字幕入场出场动画")).toHaveValue("typewriter-mid");
  await expect(page.getByLabel("字幕循环动画")).toHaveValue("pulse");
  await expect(page.getByLabel("字幕循环周期")).toHaveValue("500");
  await expect(page.getByRole("button", { name: "逐词高亮" })).toBeEnabled();
  await expect(page.getByText(/可与逐字入场同时使用/)).toBeVisible();
});

test("effects and transitions are timeline objects that can be selected, deleted and undone", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "effect.add", {
    clipId: "color-1", effectId: "cutvoke.fx.vibrance", params: { intensity: 0.35 },
  });
  await apply(request, id, "effect.setTransition", {
    clipId: "color-2", effectId: "cutvoke.transition.crossfade", params: { duration: 0.5 },
  });
  await openProject(page, name);
  await page.locator(".timeline-track__label--effects").click();
  const effect = page.getByRole("button", { name: /自然增色.*位于/ });
  await expect(effect).toBeVisible();
  await page.getByRole("tablist", { name: "工程编辑面板" }).getByRole("tab", { name: "变速" }).click();
  await effect.click();
  await expect(page.getByRole("tablist", { name: "工程编辑面板" }).getByRole("tab", { name: "片段属性" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('details.inspector__effect-params[data-effect-id="cutvoke.fx.vibrance"]')).toHaveAttribute("open", "");
  await expect(effect).toHaveAttribute("aria-pressed", "true");
  await page.locator(".timeline-track--effects").getByRole("button", { name: /删除效果 自然增色/ }).click();
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks[0].clips[1].effects.length).toBe(0);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect(effect).toBeVisible();

  const transition = page.getByRole("button", { name: /转场，位于/ });
  await expect(transition).toBeVisible();
  await transition.click();
  await expect(transition).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: /删除转场/ }).click();
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks[0].clips[2].effects.length).toBe(0);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect(transition).toBeVisible();
  await page.reload();
  await openProject(page, name);
  await expect(page.getByRole("button", { name: /转场，位于/ })).toBeVisible();
  await page.locator(".timeline-track__label--effects").click();
  await expect(page.getByRole("button", { name: /自然增色.*位于/ })).toBeVisible();
});

test("seam hotspot selects the incoming clip for transition preview, apply, replace, and undo", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);

  await page.getByRole("button", { name: "在 5.00 秒的片段接缝添加转场" }).click();
  await expect(page.getByRole("tablist", { name: "工程编辑面板" }).getByRole("tab", { name: "转场参数" }))
    .toHaveAttribute("aria-selected", "true");
  const target = page.getByLabel("后一段片段（转场挂此段）");
  await expect(target).toHaveValue("color-1");
  await expect(page.getByText("转场将连接此前一段与当前片段")).toBeVisible();

  await page.getByRole("button", { name: "到左侧选择转场", exact: true }).click();
  await openEffectLibrary(page);
  const options = page.locator(".resource-effect-library:visible .resource-card");
  const catalog = await (await request.get("/api/v1/effects?category=transition&lang=zh-CN")).json();
  expect(catalog.effects.length).toBeGreaterThan(1);
  await expect(options).toHaveCount(catalog.effects.length);

  const transitionOfIncoming = async () => (await readProject(request, id)).sequence.tracks
    .find((track) => track.id === "v1")!.clips.find((clip) => clip.id === "color-1")!.effects
    .find((effect) => effect.effectId.startsWith("cutvoke.transition."));
  await options.first().press("Enter");
  await expect.poll(async () => (await transitionOfIncoming())?.effectId)
    .toMatch(/^cutvoke\.transition\./);
  const firstId = (await transitionOfIncoming())!.effectId;
  const transitionBadge = page.locator(".zone-right .cv-badge--info");
  const transitionName = (effectId: string) => catalog.effects
    .find((effect: { effectId: string }) => effect.effectId === effectId)!.name as string;
  await expect(transitionBadge).toHaveText(transitionName(firstId));
  await page.getByRole("button", { name: "预览当前转场" }).click();
  await expect(page.locator('.resource-preview img[alt="当前转场与时长在两段片段之间的真实预览帧"]'))
    .toBeVisible({ timeout: 20_000 });

  await options.nth(1).press("Enter");
  await expect.poll(async () => (await transitionOfIncoming())?.effectId)
    .not.toBe(firstId);
  const replacementId = (await transitionOfIncoming())!.effectId;
  await expect(transitionBadge).toHaveText(transitionName(replacementId));

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => (await transitionOfIncoming())?.effectId).toBe(firstId);
  await expect(transitionBadge).toHaveText(transitionName(firstId));
  const undone = await readProject(request, id);
  let releaseRedo!: () => void;
  const redoGate = new Promise<void>(resolve => { releaseRedo = resolve; });
  let heldRedoSnapshots = 0;
  await page.route(`**/projects/${id}/sync?*`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    if (!snapshot.unchanged && snapshot.revision === String(BigInt(undone.revision) + 1n)) {
      heldRedoSnapshots++;
      await redoGate;
    }
    await route.fulfill({ response });
  });
  try {
    await page.getByRole("button", { name: "重做" }).click();
    await expect.poll(async () => (await transitionOfIncoming())?.effectId).toBe(replacementId);
    await expect.poll(() => heldRedoSnapshots).toBeGreaterThan(0);
    await expect(transitionBadge).toHaveText(transitionName(firstId));
    await test.info().attach("redo-before-rendered-transition", { contentType: "application/json",
      body: JSON.stringify({ backendEffect: replacementId, displayedEffect: firstId, snapshotHeld: true }) });
    releaseRedo();
    await expect(transitionBadge).toHaveText(transitionName(replacementId));
  } finally {
    releaseRedo();
    await page.unrouteAll({ behavior: "wait" });
  }

  await page.locator(".zone-right .cv-btn--danger").click();
  await expect.poll(transitionOfIncoming).toBeUndefined();
});

test("visual effects move and resize independently with undo and redo", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "effect.add", {
    clipId: "color-1", effectId: "cutvoke.fx.grayscale",
  });
  await apply(request, id, "effect.add", {
    clipId: "color-1", effectId: "cutvoke.fx.vibrance", params: { intensity: 0.35 },
  });
  await openProject(page, name);

  const range = async () => {
    const clip = (await readProject(request, id)).sequence.tracks[0].clips.find((item) => item.id === "color-1")!;
    const effect = clip.effects.find((item) => item.effectId === "cutvoke.fx.grayscale")!;
    return effect.range ? [seconds(effect.range.start), seconds(effect.range.end)] : undefined;
  };
  await page.locator(".timeline-track__label--effects").click();
  const segment = page.locator('[data-testid="effect-segment"][data-effect-id="cutvoke.fx.grayscale"]');
  await expect(segment).toBeVisible();
  const otherEffect = page.locator('[data-testid="effect-segment"][data-effect-id="cutvoke.fx.vibrance"]');
  const firstBounds = (await segment.boundingBox())!;
  const secondBounds = (await otherEffect.boundingBox())!;
  expect(secondBounds.y).toBeGreaterThanOrEqual(firstBounds.y + firstBounds.height);
  await segment.hover();
  const endHandle = segment.locator(".effect-segment__resize--end");
  const endBox = await endHandle.boundingBox();
  expect(endBox).toBeTruthy();
  await page.mouse.move(endBox!.x + endBox!.width / 2, endBox!.y + endBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(endBox!.x + endBox!.width / 2 - 80, endBox!.y + endBox!.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(range).toEqual([0, 3]);
  // The command may commit before React replaces the temporary range geometry.
  await expect(segment).toHaveCSS("width", "120px");

  const segmentBox = await segment.boundingBox();
  expect(segmentBox).toBeTruthy();
  await page.mouse.move(segmentBox!.x + segmentBox!.width / 2, segmentBox!.y + segmentBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(segmentBox!.x + segmentBox!.width / 2 + 40, segmentBox!.y + segmentBox!.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(range).toEqual([1, 4]);

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(range).toEqual([0, 3]);
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(range).toEqual([1, 4]);

  await page.reload();
  await openProject(page, name);
  await expect.poll(range).toEqual([1, 4]);
});

test("crop effect ranges can be edited, undone and restored after reload", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "effect.add", {
    clipId: "color-1", effectId: "cutvoke.fx.crop",
    params: { x: 0.25, y: 0, w: 0.75, h: 1 },
  });
  await openProject(page, name);

  const range = async () => {
    const clip = (await readProject(request, id)).sequence.tracks[0].clips.find((item) => item.id === "color-1")!;
    const effect = clip.effects.find((item) => item.effectId === "cutvoke.fx.crop")!;
    return effect.range ? [seconds(effect.range.start), seconds(effect.range.end)] : undefined;
  };
  await page.locator(".timeline-track__label--effects").click();
  const segment = page.locator('[data-testid="effect-segment"][data-effect-id="cutvoke.fx.crop"]');
  await expect(segment).toBeVisible();
  await segment.hover();
  const endHandle = segment.locator(".effect-segment__resize--end");
  const endBox = await endHandle.boundingBox();
  expect(endBox).toBeTruthy();
  await page.mouse.move(endBox!.x + endBox!.width / 2, endBox!.y + endBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(endBox!.x + endBox!.width / 2 - 80, endBox!.y + endBox!.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(range).toEqual([0, 3]);
  // The command may commit before React replaces the temporary range geometry.
  await expect(segment).toHaveCSS("width", "120px");

  const segmentBox = await segment.boundingBox();
  expect(segmentBox).toBeTruthy();
  await page.mouse.move(segmentBox!.x + segmentBox!.width / 2, segmentBox!.y + segmentBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(segmentBox!.x + segmentBox!.width / 2 + 40, segmentBox!.y + segmentBox!.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(range).toEqual([1, 4]);

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(range).toEqual([0, 3]);
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(range).toEqual([1, 4]);

  await page.reload();
  await openProject(page, name);
  await expect.poll(range).toEqual([1, 4]);
});

test("video transforms stay in sync between canvas and inspector while audio hides visual tools", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "clip.keyframe", {
    clipId: "color-0", param: "opacity", time: { num: 1, den: 2 }, value: 0.25,
  });
  await apply(request, id, "clip.keyframe", {
    clipId: "color-0", param: "opacity", time: { num: 7, den: 2 }, value: 1,
  });
  await apply(request, id, "track.add", { trackId: "audio-r06", kind: "audio" });
  await apply(request, id, "clip.insert", {
    trackId: "audio-r06", clipId: "audio-r06-clip", sourcePath: bgmFixture,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 5, den: 1 },
  });
  await openProject(page, name);

  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();
  await expect(page.getByRole("region", { name: "画面变换" })).toBeVisible();
  const keyframeStatus = page.locator('[aria-label="画面变换关键帧状态"]');
  await expect(keyframeStatus).toContainText("不透明度 2 个");
  await expect(page.getByRole("spinbutton", { name: "不透明度" })).toHaveValue("0.25");
  await keyframeStatus.getByRole("button", { name: "编辑不透明度关键帧" }).click();
  const keyframeEditor = page.locator("#clip-opacity-keyframes");
  await expect(keyframeEditor).toBeInViewport();
  await expect(keyframeEditor).toContainText("不透明度关键帧");
  await page.getByRole("spinbutton", { name: "水平位置 X" }).fill("12");
  const readTransform = async () => {
    const clip = (await readProject(request, id)).sequence.tracks[0].clips.find((item) => item.id === "color-0")!;
    return clip.effects.find((item) => item.effectId === "cutvoke.transform")?.params as {
      position: { x: number; y: number }; scale: number; rotation: number;
    } | undefined;
  };
  await expect.poll(async () => (await readTransform())?.position.x).toBe(12);
  const transformKeyframeCount = async () => (await readProject(request, id)).sequence.tracks[0].clips
    .find((clip) => clip.id === "color-0")?.keyframes?.x?.length ?? 0;
  await page.getByRole("button", { name: "记录水平位置 X关键帧" }).click();
  await expect.poll(transformKeyframeCount).toBe(1);
  await expect(keyframeStatus).toContainText("X 1 个");
  await page.getByRole("button", { name: "删除水平位置 X关键帧 t=0.00s" }).click();
  await expect.poll(transformKeyframeCount).toBe(0);
  // The server may persist a move before its response reaches the UI. Start
  // the following resize from the optimistic geometry while that ack is late.
  let delayedMoveAck = false;
  let releaseMoveAck!: () => void;
  const moveAckGate = new Promise<void>(resolve => { releaseMoveAck = resolve; });
  await page.route(`**/api/v1/projects/${id}/commands`, async route => {
    const command = route.request().postDataJSON();
    if (!delayedMoveAck && command.type === "effect.update" && Number(command.payload?.params?.position?.x) > 12) {
      delayedMoveAck = true;
      const response = await route.fetch();
      await moveAckGate;
      await route.fulfill({ response });
    } else await route.continue();
  });
  const moveHandle = page.getByRole("button", { name: "拖动画面位置" });
  const outlineBox = await moveHandle.boundingBox();
  expect(outlineBox).toBeTruthy();
  await page.mouse.move(outlineBox!.x + outlineBox!.width / 2, outlineBox!.y + outlineBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(outlineBox!.x + outlineBox!.width / 2 + 28, outlineBox!.y + outlineBox!.height / 2 + 8, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await readTransform())?.position.x || 0).toBeGreaterThan(12);
  const movedX = (await readTransform())!.position.x;
  await expect(page.getByRole("spinbutton", { name: "水平位置 X" })).toHaveValue(String(movedX));

  const scaleHandle = page.getByRole("button", { name: "调整画面大小" });
  await expect(scaleHandle).toBeVisible();
  const handleBox = await scaleHandle.boundingBox();
  expect(handleBox).toBeTruthy();
  await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox!.x + handleBox!.width / 2 - 20, handleBox!.y + handleBox!.height / 2 - 15, { steps: 2 });
  const moveResponse = page.waitForResponse(response => {
    if (!response.url().endsWith(`/projects/${id}/commands`) || response.request().method() !== "POST") return false;
    const command = response.request().postDataJSON();
    return command.type === "effect.update" && Number(command.payload?.params?.position?.x) === movedX;
  });
  expect(delayedMoveAck).toBe(true);
  releaseMoveAck();
  await (await moveResponse).finished();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.mouse.move(handleBox!.x + handleBox!.width / 2 - 60, handleBox!.y + handleBox!.height / 2 - 45, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await readTransform())?.scale || 1).toBeGreaterThan(1.1);
  await expect.poll(async () => Number(await page.getByRole("spinbutton", { name: "缩放" }).inputValue()))
    .toBeGreaterThan(1.1);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => (await readTransform())?.scale).toBe(1);
  await expect.poll(async () => Number(await page.getByRole("spinbutton", { name: "缩放" }).inputValue())).toBe(1);
  expect((await readTransform())?.position.x).toBe(movedX);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => (await readTransform())?.position.x).toBe(12);

  const rotateHandle = page.getByRole("button", { name: "旋转画面" });
  const rotateBox = await rotateHandle.boundingBox();
  expect(rotateBox).toBeTruthy();
  await page.mouse.move(rotateBox!.x + rotateBox!.width / 2, rotateBox!.y + rotateBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(rotateBox!.x + rotateBox!.width / 2 + 30, rotateBox!.y + rotateBox!.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => Math.abs((await readTransform())?.rotation || 0)).toBeGreaterThan(5);
  await expect.poll(async () => Math.abs(Number(await page.getByRole("spinbutton", { name: "旋转" }).inputValue())))
    .toBeGreaterThan(5);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => (await readTransform())?.rotation).toBe(0);

  await page.locator(".clip-block").filter({ hasText: "tech_minimal.wav" }).click();
  await expect(page.getByRole("slider", { name: "片段音量" })).toBeVisible();
  await expect(page.getByRole("region", { name: "画面变换" })).toHaveCount(0);
  await expect(page.getByText("视频动画", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "调色", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "叠化", exact: true })).toHaveCount(0);
  await expect(page.getByText("音频特效", { exact: true })).toBeVisible();
  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();
  await expect(page.getByRole("spinbutton", { name: "水平位置 X" })).toHaveValue("12");
  await expect(page.getByRole("spinbutton", { name: "缩放" })).toHaveValue("1");
  await expect(page.getByRole("spinbutton", { name: "旋转" })).toHaveValue("0");
  await page.locator(".clip-block").filter({ hasText: "green.mp4" }).click();
  const transform = page.getByRole("region", { name: "画面变换" });
  await expect(transform.getByRole("button", { name: "记录水平位置 X关键帧" })).toBeEnabled();
});

test("video audio controls explain unavailable source audio and allow probe retry", async ({ page, request }) => {
  const { name } = await createProject(request);
  let probeAttempts = 0;
  let allowProbeSuccess = false;
  await page.route("**/api/v1/probe**", async (route) => {
    probeAttempts += 1;
    if (!allowProbeSuccess) {
      await route.fulfill({
        status: 422,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: "模拟检查失败" } }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        duration: 4, width: 1280, height: 720, has_video: true, has_audio: false, format: "mp4",
      }),
    });
  });
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();

  const audio = page.locator(".inspector__audio");
  await expect(audio.getByRole("status")).toContainText("无法检查素材原声");
  await expect(audio.getByRole("button", { name: "重试检查" })).toBeEnabled();
  allowProbeSuccess = true;
  await audio.getByRole("button", { name: "重试检查" }).click();

  await expect(audio.getByRole("status")).toContainText("素材不含原声");
  await expect(audio.getByRole("slider", { name: "片段音量" })).toBeDisabled();
  await expect(audio.getByRole("spinbutton", { name: "淡入时长" })).toBeDisabled();
  await expect(audio.getByRole("spinbutton", { name: "淡出时长" })).toBeDisabled();
  await expect(audio.getByRole("button", { name: "分离原声" })).toBeDisabled();
  expect(probeAttempts).toBeGreaterThanOrEqual(2);
});

test("title edits preview immediately, save without applying, and share canvas selection", async ({ page, request }) => {
  const started = Date.now();
  const mark = (phase: string) => console.info(`[title-live-edit] ${phase}: ${Date.now() - started}ms`);
  mark("fixture");
  const { id, name } = await createProject(request, 1920, 1080);
  await apply(request, id, "clip.insert", {
    trackId: "live-title-track", createTrackKind: "text", clipId: "live-title",
    text: { content: "追逐夜色", fontSize: 100, bold: true, x: .4, y: .7, animIn: 0, animOut: 0 },
    timelineStart: { num: 4, den: 1 }, timelineEnd: { num: 8, den: 1 },
  });
  mark("open project");
  await openProject(page, name);
  mark("timeline title selection");
  const block = page.locator('[data-clip-id="live-title"]');
  const bounds = await block.boundingBox();
  expect(bounds).not.toBeNull();
  // Current playhead is 0: clicking 1.5 seconds into a later title must seek there.
  await block.click({ position: { x: bounds!.width * .375, y: bounds!.height / 2 } });
  await expect.poll(async () => Number((await page.locator(".player-controls__time").innerText()).match(/0:(\d+\.\d+)/)![1])).toBeGreaterThan(5.35);
  await expect.poll(async () => Number((await page.locator(".player-controls__time").innerText()).match(/0:(\d+\.\d+)/)![1])).toBeLessThan(5.65);
  const layer = page.locator('[data-title-clip-id="live-title"]');
  await expect(layer).toHaveAttribute("data-selected", "true");
  await expect(layer.locator(".player__title-selection")).toHaveCount(1);
  mark("canvas title selection");
  await page.locator('[data-clip-id="color-1"]').click();
  await expect(layer).toHaveAttribute("data-selected", "false");
  await layer.click();
  await expect(block).toHaveAttribute("aria-pressed", "true");
  const title = page.getByRole("region", { name: "文字标题属性" });
  const input = title.getByRole("textbox", { name: "编辑标题内容" });
  let titleSaves = 0, held = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/projects/${id}/commands`, async route => {
    const command = route.request().postDataJSON();
    if (command.type === "effect.update" && command.payload.effectId === "cutvoke.text") {
      titleSaves++;
      if (!held) { held = true; await gate; }
    }
    await route.continue();
  });
  try {
    mark("hold first autosave");
    await input.fill("追逐梦想");
    await expect(layer.locator("text").last()).toHaveText("追逐梦想");
    await expect.poll(() => titleSaves).toBe(1);
    expect((await readProject(request, id)).sequence.tracks.flatMap(t => t.clips)
      .find(c => c.id === "live-title")!.effects[0].params!.content).toBe("追逐夜色");
    mark("newer draft while first save is held");
    // A newer draft must survive the older command response.
    await input.fill("追逐梦想，一路向前");
    await expect(layer.locator("text").last()).toHaveText("追逐梦想，一路向前");
  } finally { release(); }
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks.flatMap(t => t.clips)
    .find(c => c.id === "live-title")!.effects[0].params!.content).toBe("追逐梦想，一路向前");
  await expect(input).toHaveValue("追逐梦想，一路向前");
  await expect(title.getByText("已自动保存", { exact: true })).toBeVisible();
  const source = await page.locator("video").first().getAttribute("data-preview-source");
  mark("undo pending draft");
  await input.fill("马上撤销");
  await expect(layer.locator("text").last()).toHaveText("马上撤销");
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(input).toHaveValue("追逐梦想，一路向前");
  await expect(layer.locator("text").last()).toHaveText("追逐梦想，一路向前");
  expect(await page.locator("video").first().getAttribute("data-preview-source")).toBe(source);
  mark("IME composition");
  const savesBeforeComposition = titleSaves;
  await input.dispatchEvent("compositionstart");
  await input.fill("中文输入中的文字");
  await expect(layer.locator("text").last()).toHaveText("中文输入中的文字");
  await page.waitForTimeout(450);
  expect(titleSaves).toBe(savesBeforeComposition);
  await input.dispatchEvent("compositionend");
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks.flatMap(t => t.clips)
    .find(c => c.id === "live-title")!.effects[0].params!.content).toBe("中文输入中的文字");
  mark("restore saved draft");
  await input.fill("追逐梦想，一路向前");
  await expect(title.getByText("已自动保存", { exact: true })).toBeVisible();
  mark("capture editor");
  await page.screenshot({ path: "../../.artifacts/title-live-edit.png" });
  mark("capture canvas");
  await page.locator(".player__canvas-frame").screenshot({ path: "../../.artifacts/title-live-canvas.png" });
  mark("render reference frame");
  const frame = await request.get(`${apiPath(id)}/preview-frame?t=5.466667&size=1920x1080`);
  expect(frame.ok()).toBeTruthy();
  writeFileSync("../../.artifacts/title-render-reference.png", await frame.body());
  mark("complete");
});

test("title inspector explains why invalid title settings cannot be applied", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "clip.insert", {
    trackId: "title-track-r06", createTrackKind: "text", clipId: "title-clip-r06",
    text: { content: "R06 标题" },
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 3, den: 1 },
  });
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "R06 标题" }).click();

  const title = page.getByRole("region", { name: "文字标题属性" });
  await expect(title).toBeVisible();
  await title.getByRole("spinbutton", { name: "标题字号" }).fill("7");
  await expect(title.getByRole("button", { name: "立即保存" })).toBeDisabled();
  await expect(title.getByRole("status").filter({ hasText: "字号需在 8–200 范围内" })).toBeVisible();
});

test("keyframed transform bounds follow the playhead and canvas drag records both position axes in one undo", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "effect.add", { clipId: "color-0", effectId: "cutvoke.transform" });
  await apply(request, id, "effect.update", {
    clipId: "color-0", effectId: "cutvoke.transform",
    params: { position: { x: 0, y: 0 }, scale: 1, rotation: 0, opacity: 1 },
  });
  await apply(request, id, "clip.keyframe", {
    clipId: "color-0", action: "batch", keyframes: [
      { param: "x", time: { num: 0, den: 1 }, value: 0 },
      { param: "x", time: { num: 2, den: 1 }, value: 100 },
      { param: "y", time: { num: 0, den: 1 }, value: 0 },
      { param: "y", time: { num: 2, den: 1 }, value: 20 },
    ],
  });
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();

  const center = page.getByRole("button", { name: "拖动画面位置" });
  await expect(center).toHaveAttribute("cx", "80");
  const ruler = page.getByRole("slider", { name: "时间线播放头" });
  await ruler.focus();
  await ruler.press("PageUp");
  for (let frame = 0; frame < 5; frame += 1) await ruler.press("ArrowRight");
  await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeCloseTo(1, 4);
  await expect(page.getByRole("spinbutton", { name: "水平位置 X" })).toHaveValue("50");
  await expect(page.getByRole("spinbutton", { name: "垂直位置 Y" })).toHaveValue("10");
  await expect(center).toHaveAttribute("cx", "130");
  await expect(center).toHaveAttribute("cy", "55");

  const bounds = await center.boundingBox();
  expect(bounds).toBeTruthy();
  await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds!.x + bounds!.width / 2 + 12, bounds!.y + bounds!.height / 2 + 7, { steps: 5 });
  await page.mouse.up();

  const keyframesAtOne = async (param: "x" | "y") => {
    const clip = (await readProject(request, id)).sequence.tracks[0].clips.find((item) => item.id === "color-0")!;
    return clip.keyframes?.[param]?.find((keyframe) => Math.abs(seconds(keyframe.time) - 1) < 0.02);
  };
  await expect.poll(async () => keyframesAtOne("x")).toBeTruthy();
  await expect.poll(async () => keyframesAtOne("y")).toBeTruthy();
  expect((await keyframesAtOne("x"))?.value).toBeGreaterThan(50);
  expect((await keyframesAtOne("y"))?.value).toBeGreaterThan(10);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks[0].clips
    .find((item) => item.id === "color-0")?.keyframes?.x?.length).toBe(2);
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks[0].clips
    .find((item) => item.id === "color-0")?.keyframes?.y?.length).toBe(2);
  await expect(center).toHaveAttribute("cx", "130");
  await expect(center).toHaveAttribute("cy", "55");
});

test("opacity animation asks how to handle manual keyframes and undo restores both", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "clip.keyframe", {
    clipId: "color-0", param: "opacity", time: { num: 0, den: 1 }, value: 0.2,
  });
  await apply(request, id, "clip.keyframe", {
    clipId: "color-0", param: "opacity", time: { num: 2, den: 1 }, value: 1,
  });
  expect((await readProject(request, id)).sequence.tracks[0].clips
    .find((clip) => clip.id === "color-0")?.keyframes?.opacity).toHaveLength(2);
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();

  const entrance = page.getByLabel("入场动画");
  await entrance.selectOption("cutvoke.anim.rotateIn");
  const conflict = page.getByRole("alertdialog", { name: "动画与关键帧冲突选择" });
  await expect(conflict).toBeVisible();
  await conflict.getByRole("button", { name: "保留关键帧并叠加" }).click();
  const clipState = async () => {
    const project = await readProject(request, id);
    return project.sequence.tracks[0].clips.find((clip) => clip.id === "color-0")!;
  };
  await expect.poll(async () => {
    const clip = await clipState();
    return [clip.keyframes?.opacity?.length || 0,
      clip.effects.some((effect) => effect.effectId === "cutvoke.anim.rotateIn")];
  }).toEqual([2, true]);

  const exit = page.getByLabel("出场动画");
  await exit.selectOption("cutvoke.anim.fadeOut");
  await expect(conflict).toBeVisible();
  await conflict.getByRole("button", { name: "移除关键帧后应用" }).click();
  await expect.poll(async () => {
    const clip = await clipState();
    return [clip.keyframes?.opacity?.length || 0,
      clip.effects.some((effect) => effect.effectId === "cutvoke.anim.fadeOut")];
  }).toEqual([0, true]);

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => (await clipState()).keyframes?.opacity?.length).toBe(2);
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(async () => (await clipState()).keyframes?.opacity?.length || 0).toBe(0);
});

test("image and video animation slots stay separate and each application has one undo step", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "clip.insert", {
    trackId: "v1", clipId: "still-image", sourcePath: imageFixture,
    timelineStart: { num: 15, den: 1 }, timelineEnd: { num: 20, den: 1 },
  });
  await openProject(page, name);

  const imageClip = page.locator(".clip-block").filter({ hasText: "decor_sparkles.png" });
  await imageClip.click();
  await expect(page.getByText("图片动画", { exact: true })).toBeVisible();
  await expect(page.getByLabel("组合动画")).toHaveCount(0);
  const imageEntrance = page.getByLabel("入场动画");
  const entranceId = await imageEntrance.locator("option").nth(1).getAttribute("value");
  expect(entranceId).toBeTruthy();
  await imageEntrance.selectOption(entranceId!);
  await expect.poll(async () => {
    const project = await readProject(request, id);
    return project.sequence.tracks[0].clips.find((clip) => clip.id === "still-image")
      ?.effects.some((effect) => effect.effectId === entranceId);
  }).toBe(true);

  const videoClip = page.locator(".clip-block").filter({ hasText: "green.mp4" });
  await videoClip.click();
  await expect(page.getByText("视频动画", { exact: true })).toBeVisible();
  const combo = page.getByLabel("组合动画");
  await expect(combo).toBeVisible();
  const comboId = await combo.locator("option").nth(1).getAttribute("value");
  expect(comboId).toBeTruthy();
  await combo.selectOption(comboId!);
  await expect.poll(async () => {
    const project = await readProject(request, id);
    return project.sequence.tracks[0].clips.find((clip) => clip.id === "color-1")
      ?.effects.some((effect) => effect.effectId === comboId);
  }).toBe(true);

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => {
    const project = await readProject(request, id);
    const still = project.sequence.tracks[0].clips.find((clip) => clip.id === "still-image")!;
    const video = project.sequence.tracks[0].clips.find((clip) => clip.id === "color-1")!;
    return [still.effects.some((effect) => effect.effectId === entranceId),
      video.effects.some((effect) => effect.effectId === comboId)];
  }).toEqual([true, false]);

  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(async () => {
    const project = await readProject(request, id);
    return project.sequence.tracks[0].clips.find((clip) => clip.id === "color-1")
      ?.effects.some((effect) => effect.effectId === comboId);
  }).toBe(true);
});

test("Web speed change on six clips leaves later shots and independent BGM in place", async ({ page, request }) => {
  const fixture = await readProject(request, "e2e-fixture");
  const sources = fixture.sequence.tracks[0].clips.map((clip) => clip.assetRef.sourcePath);
  const id = `speed-web-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const name = `变速 Web 验收 ${id}`;
  const created = await request.post("/api/v1/projects", {
    data: { projectId: id, name, width: 160, height: 90, fps: 15 },
  });
  expect(created.status()).toBe(201);
  await apply(request, id, "track.add", { trackId: "v1", kind: "video" });
  await apply(request, id, "track.add", { trackId: "music", kind: "audio" });
  for (let index = 0; index < 6; index++) {
    await apply(request, id, "clip.insert", {
      trackId: "v1", clipId: `shot-${index + 1}`, sourcePath: sources[index % sources.length],
      timelineStart: { num: index * 2, den: 1 },
      timelineEnd: { num: index * 2 + 2, den: 1 },
    });
  }
  await apply(request, id, "clip.insert", {
    trackId: "music", clipId: "bgm", sourcePath: bgmFixture,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 12, den: 1 },
  });
  await openProject(page, name);

  await page.locator(".clip-block").first().click();
  await page.getByRole("tab", { name: "变速" }).click();
  const exactSpeed = page.getByLabel("精确倍速");
  await exactSpeed.fill("1.4");
  await expect(page.locator("#speed-preview-hint"))
    .toContainText("其他片段与独立音轨不会自动移动");
  await page.getByRole("button", { name: "应用变速设置" }).click();

  const timeline = () => readProject(request, id).then((project) => ({
    video: project.sequence.tracks.find((track) => track.id === "v1")!,
    music: project.sequence.tracks.find((track) => track.id === "music")!,
  }));
  await expect.poll(async () => {
    const { video, music } = await timeline();
    return [seconds(video.clips[0].timelineEnd), seconds(video.clips[1].timelineStart),
      seconds(music.clips[0].timelineStart), seconds(music.clips[0].timelineEnd)];
  }).toEqual([10 / 7, 2, 0, 12]);

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => {
    const { video, music } = await timeline();
    return [seconds(video.clips[0].timelineEnd), seconds(video.clips[1].timelineStart),
      seconds(music.clips[0].timelineStart), seconds(music.clips[0].timelineEnd)];
  }).toEqual([2, 2, 0, 12]);
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(async () => seconds((await timeline()).video.clips[0].timelineEnd)).toBeCloseTo(10 / 7, 5);

  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导出成片" });
  await expect(dialog).toBeVisible();
  const outputPath = await projectOutputPath(request, id, `${id}.mp4`);
  await dialog.getByLabel("输出文件路径").fill(outputPath);
  await dialog.getByLabel("画质").selectOption("low");
  await dialog.getByRole("button", { name: "开始导出" }).click();
  await expect(dialog.getByText("导出完成", { exact: false })).toBeVisible({ timeout: 45_000 });
  await expect(dialog.locator(".inspector__row").filter({ hasText: "时长" })).toContainText("12.00 秒");
  await expect(dialog.locator(".inspector__row").filter({ hasText: "含音频" })).toContainText("是");

  await page.reload();
  await openProject(page, name);
  const reopened = await readProject(request, id);
  const reopenedVideo = reopened.sequence.tracks.find((track) => track.id === "v1")!;
  const reopenedMusic = reopened.sequence.tracks.find((track) => track.id === "music")!;
  expect(seconds(reopenedVideo.clips[0].speed!)).toBeCloseTo(1.4, 5);
  expect(seconds(reopenedVideo.clips[0].timelineEnd)).toBeCloseTo(10 / 7, 5);
  expect(seconds(reopenedVideo.clips[1].timelineStart)).toBe(2);
  expect([seconds(reopenedMusic.clips[0].timelineStart), seconds(reopenedMusic.clips[0].timelineEnd)])
    .toEqual([0, 12]);
});

test("speed curve can be edited, undone, reopened, and exported from the Web editor", async ({ page, request }) => {
  test.setTimeout(90_000);
  const fixture = await readProject(request, "e2e-fixture");
  const sourcePath = fixture.sequence.tracks[0].clips[0].assetRef.sourcePath;
  const id = `speed-curve-web-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const name = `曲线变速 Web 验收 ${id}`;
  const created = await request.post("/api/v1/projects", {
    data: { projectId: id, name, width: 160, height: 90, fps: 15 },
  });
  expect(created.status()).toBe(201);
  await apply(request, id, "track.add", { trackId: "v1", kind: "video" });
  await apply(request, id, "clip.insert", {
    trackId: "v1", clipId: "curve-clip", sourcePath,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 2, den: 1 },
  });
  await openProject(page, name);
  await page.locator(".clip-block").first().click();
  await page.getByRole("tab", { name: "变速" }).click();
  await page.getByRole("tab", { name: "曲线变速" }).click();
  await page.getByRole("button", { name: "慢快慢", exact: true }).click();
  await expect(page.getByRole("button", { name: "应用速度曲线" })).toBeEnabled();
  await expect(page.getByRole("tabpanel", { name: "曲线变速" }))
    .toContainText("时长变化");
  await page.getByRole("button", { name: "应用速度曲线" }).click();

  const curveState = async () => {
    const project = await readProject(request, id);
    const clip = project.sequence.tracks.find((track) => track.id === "v1")!.clips[0];
    return {
      end: seconds(clip.timelineEnd),
      sourceDuration: clip.speedCurve ? seconds(clip.speedCurve.sourceDuration) : null,
      speeds: clip.speedCurve?.points.map((point) => seconds(point.speed)) ?? null,
    };
  };
  await expect.poll(curveState).toEqual({
    end: expect.any(Number), sourceDuration: 2, speeds: [0.5, 1, 2, 1, 0.5],
  });
  const applied = await curveState();
  expect(applied.end).toBeGreaterThan(2);
  expect(applied.end).toBeLessThan(5);

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(curveState).toEqual({ end: 2, sourceDuration: null, speeds: null });
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(curveState).toEqual(applied);

  const outputPath = await projectOutputPath(request, id, `${id}.mp4`);
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导出成片" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("输出文件路径").fill(outputPath);
  await dialog.getByLabel("画质").selectOption("low");
  await dialog.getByRole("button", { name: "开始导出" }).click();
  await expect(dialog.getByText("导出完成", { exact: false })).toBeVisible({ timeout: 60_000 });
  const jobsResponse = await request.get(`${apiPath(id)}/exports`);
  expect(jobsResponse.ok()).toBeTruthy();
  const jobs = (await jobsResponse.json()).jobs as Array<{
    outPath: string; status: string; result: { duration: number } | null;
  }>;
  const completed = jobs.find((job) => job.outPath === outputPath);
  expect(completed?.status).toBe("succeeded");
  expect(Math.abs((completed?.result?.duration ?? 0) - applied.end))
    .toBeLessThanOrEqual(1 / 15 + 0.002);

  await page.reload();
  await openProject(page, name);
  await page.locator(".clip-block").first().click();
  await page.getByRole("tab", { name: "变速" }).click();
  await expect(page.getByRole("tab", { name: "曲线变速" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("节点 1 倍率")).toHaveValue("0.5");
  await expect.poll(curveState).toEqual(applied);
  unlinkSync(outputPath);
});

test("attached overlays follow video moves, Alt keeps them in place, and unlinking persists", async ({ page, request }, testInfo) => {
  const fixture = await readProject(request, "e2e-fixture");
  const sourcePath = fixture.sequence.tracks[0].clips[0].assetRef.sourcePath;
  const id = `attached-move-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const name = `关联移动 Web 验收 ${id}`;
  const created = await request.post("/api/v1/projects", {
    data: { projectId: id, name, width: 160, height: 90, fps: 15 },
  });
  expect(created.status()).toBe(201);
  await apply(request, id, "track.add", { trackId: "v1", kind: "video" });
  await apply(request, id, "clip.insert", {
    trackId: "v1", clipId: "parent-video", sourcePath,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 2, den: 1 },
  });
  await apply(request, id, "clip.insert", {
    trackId: "overlay", createTrackKind: "video", createTrackRole: "sticker", role: "sticker",
    clipId: "attached-sticker", sourcePath: imageFixture,
    timelineStart: { num: 1, den: 2 }, timelineEnd: { num: 3, den: 2 },
  });
  await openProject(page, name);
  const overlay = page.locator('.timeline-track__lane[data-track-id="overlay"] .clip-block');
  await overlay.click();
  await page.getByLabel("跟随视频片段").selectOption("parent-video");
  const readPositions = async () => {
    const project = await readProject(request, id);
    const clips = project.sequence.tracks.flatMap((track) => track.clips);
    const video = clips.find((clip) => clip.id === "parent-video")!;
    const sticker = clips.find((clip) => clip.id === "attached-sticker")!;
    return {
      video: seconds(video.timelineStart),
      sticker: seconds(sticker.timelineStart),
      attachedTo: sticker.attachedToClipId ?? null,
    };
  };
  await expect.poll(readPositions).toEqual({ video: 0, sticker: 0.5, attachedTo: "parent-video" });

  const videoBlock = page.locator('.timeline-track__lane[data-track-id="v1"] .clip-block');
  const moveBy = async (fractionOfClip: number, holdAlt = false) => {
    const scale = Number((await page.locator(".timeline__zoom-val").textContent())!.split("px")[0]);
    await expect(videoBlock).toHaveCSS("left", `${(await readPositions()).video * scale}px`);
    const box = await videoBlock.boundingBox();
    expect(box).not.toBeNull();
    // Grab near the leading edge so the exact-distance drop stays inside the
    // viewport. The center of a zoomed clip crosses the auto-scroll zone.
    const startX = box!.x + Math.min(24, box!.width / 4);
    const startY = box!.y + box!.height / 2;
    if (holdAlt) await page.keyboard.down("Alt");
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + box!.width * fractionOfClip, startY, { steps: 8 });
    await page.mouse.up();
    if (holdAlt) await page.keyboard.up("Alt");
  };

  // Observe only this synthetic scenario's status categories; never collect
  // arbitrary status text (which can contain paths) or change product timing.
  await page.evaluate(() => {
    const node = document.querySelector(".statusbar__msg");
    if (!node) throw new Error("Status bar missing before attachment move");
    const events: { at: number; status: string }[] = [];
    const started = performance.now();
    const capture = () => {
      const text = node.textContent || "";
      const status = text === "已移动片段，1 个关联片段同步移动" ? "attached-move-success"
        : text === "就绪" ? "ready"
        : text === "连续预览失败，已切换到单帧预览" ? "preview-fallback"
        : "other";
      if (events.length < 80) events.push({ at: performance.now() - started, status });
    };
    const observer = new MutationObserver(capture);
    observer.observe(node, { childList: true, characterData: true, subtree: true });
    capture();
    (window as any).__attachmentStatusDiagnostics = { events, observer };
  });
  // A two-second clip shifted by half its width moves exactly one second.
  try {
    await moveBy(0.5);
    await expect.poll(readPositions).toEqual({ video: 1, sticker: 1.5, attachedTo: "parent-video" });
    await expect(page.getByText("已移动片段，1 个关联片段同步移动")).toBeVisible();
  } finally {
    const events = await page.evaluate(() => {
      const record = (window as any).__attachmentStatusDiagnostics;
      record?.observer.disconnect();
      delete (window as any).__attachmentStatusDiagnostics;
      return record?.events || [];
    }).catch(() => []);
    try {
      await testInfo.attach("attachment-status-ordering", {
        body: JSON.stringify(events), contentType: "application/json",
      });
    } catch { /* Diagnostic attachment must not replace the original assertion. */ }
  }
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(readPositions).toEqual({ video: 0, sticker: 0.5, attachedTo: "parent-video" });
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(readPositions).toEqual({ video: 1, sticker: 1.5, attachedTo: "parent-video" });

  // Move by 0.8 seconds while holding Alt; attachment remains at its own time.
  await moveBy(0.4, true);
  await expect.poll(readPositions).toEqual({ video: 1.8, sticker: 1.5, attachedTo: "parent-video" });
  await overlay.click();
  await page.getByLabel("跟随视频片段").selectOption("");
  await expect.poll(readPositions).toEqual({ video: 1.8, sticker: 1.5, attachedTo: null });
  await page.reload();
  await openProject(page, name);
  await expect.poll(readPositions).toEqual({ video: 1.8, sticker: 1.5, attachedTo: null });
});

test("stale background preparation reconciles without replacing successful edit feedback", async ({ page, request }) => {
  for (const transport of ["submission", "poll", "poll-before-ack"] as const) {
    const { id, name } = await createProject(request);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const submitted: string[] = [];
    let conflict = 0;
    let renderFailure: "failed" | "cancelled" | null = null;
    let releaseCommand!: () => void, committed!: () => void;
    const commandGate = new Promise<void>(resolve => { releaseCommand = resolve; });
    const stored = new Promise<void>(resolve => { committed = resolve; });
    if (transport === "poll-before-ack") await page.route(`**/projects/${id}/commands`, async route => {
      if (route.request().postDataJSON().type !== "caption.remove") return route.continue();
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      committed(); await commandGate; await route.fulfill({ response });
    });
    const jobId = `reconciled-${id}`;
    const running = { jobId, state: "running", phase: "rendering", completedWindows: 0,
      totalWindows: 1, progress: 0, cached: false };
    await page.route(`**/projects/${id}/preview-jobs`, async route => {
      submitted.push(route.request().postDataJSON().revision);
      if (submitted.length === 1 && transport === "submission") {
        await gate;
        const response = await route.fetch();
        conflict = response.status();
        await route.fulfill({ response }).catch(() => {});
      } else await route.fulfill({ status: 202, json: running });
    });
    await page.route(`**/preview-jobs/${jobId}`, async route => {
      if (transport !== "submission" && submitted.length === 1) {
        await gate;
        return route.fulfill({ json: { ...running, state: "cancelled",
          error: "preview superseded by a newer edit" } });
      }
      return route.fulfill({ json: {
        ...running, state: renderFailure || "running",
        ...(renderFailure ? { error: renderFailure === "failed"
          ? "current preview decoder failure" : "current preview cancellation" } : {}),
      } });
    });
    await page.route(`**/preview-jobs/${jobId}/cancel`, route => route.fulfill({ json: { ...running, state: "cancelled" } }));
    try {
      await openProject(page, name);
      await expect.poll(() => submitted.length).toBe(1);
      await page.locator("#creative-domain-caption").click();
      await page.getByRole("button", { name: "删除字幕 caption-one", exact: true }).click();
      const feedback = page.locator(".statusbar__msg");
      if (transport === "poll-before-ack") await stored;
      else await expect(feedback).toHaveText("已删除字幕");
      const latest = await readProject(request, id);
      expect(latest.revision).not.toBe(submitted[0]);
      expect(latest.sequence.captions).toHaveLength(0);
      // Caption edits do not change the base-video content key, so the old
      // worker remains live. Deliver either the real submission conflict or
      // cancellation of its previously accepted, now obsolete job.
      release();
      if (transport === "submission") await expect.poll(() => conflict).toBe(409);
      await expect.poll(() => submitted).toEqual([submitted[0], latest.revision]);
      // The old job must reconcile while the command ACK is still withheld.
      // No client snapshot/revision has been delivered by that command yet.
      releaseCommand();
      await expect(feedback).toHaveText("已删除字幕");
      await expect(page.getByText("工程已更新，请重新加载", { exact: true })).toHaveCount(0);
      expect(await readProject(request, id)).toEqual(latest);
      renderFailure = transport === "submission" ? "failed" : "cancelled";
      await expect(feedback).toHaveText(transport === "submission"
        ? "current preview decoder failure" : "current preview cancellation");
    } finally { release(); releaseCommand(); }
  }
});

test("timeline range export is queued and reports the selected duration", async ({ page, request }) => {
  test.setTimeout(90_000);
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导出成片" });
  await expect(dialog).toBeVisible();
  const outputPath = await projectOutputPath(request, id, `${id}-range.mp4`);
  await dialog.getByLabel("输出文件路径").fill(outputPath);
  const encodingHint = "GPU 与 CPU 的画质档并不等价。速度、体积和画质因素材而异；视频码率是目标值，不是文件大小上限。";
  await expect(dialog.getByText(encodingHint, { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("画质")).toHaveAccessibleDescription(encodingHint);
  await expect(dialog.getByLabel("视频码率（kbps）")).toHaveAccessibleDescription(encodingHint);
  const originalViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 700 });
  await expect(dialog.locator(".export-dialog__encoding-hint")).toBeVisible();
  expect(await dialog.locator(".export-dialog__encoding-hint").evaluate(node =>
    node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.setViewportSize(originalViewport);
  await dialog.getByLabel("画质").selectOption("medium");
  await dialog.getByLabel("视频码率（kbps）").fill("1800");
  await dialog.getByLabel("音频码率（kbps）").fill("128");
  await dialog.getByLabel("仅导出时间范围").check();
  await dialog.getByLabel("导出开始时间").fill("0.8");
  await dialog.getByLabel("导出结束时间").fill("2.2");
  await dialog.getByRole("button", { name: "关闭导出" }).click();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await expect(dialog.getByLabel("画质")).toHaveValue("medium");
  await expect(dialog.getByLabel("视频码率（kbps）")).toHaveValue("1800");
  await expect(dialog.getByLabel("音频码率（kbps）")).toHaveValue("128");
  await expect(dialog.getByLabel("导出开始时间")).toHaveValue("0.8");
  await expect(dialog.getByLabel("导出结束时间")).toHaveValue("2.2");
  await dialog.screenshot({ path: "../../.artifacts/editor-shortboard-fixes-20261023/export-controls.png" });
  await dialog.getByRole("button", { name: "开始导出" }).click();
  await expect(dialog.getByText("导出完成", { exact: false }))
    .toBeVisible({ timeout: 75_000 });
  await expect(dialog.locator(".inspector__row").filter({ hasText: "时长" }))
    .toContainText("1.40 秒");
  expect(statSync(outputPath).size).toBeGreaterThan(0);
  const jobsResponse = await request.get(`${apiPath(id)}/exports`);
  expect(jobsResponse.ok()).toBeTruthy();
  const jobs = (await jobsResponse.json()).jobs as Array<{
    outPath: string; status: string; result: { duration: number } | null;
    request: { videoBitrateKbps: number; audioBitrateKbps: number; range: { start: number; end: number } };
  }>;
  const completed = jobs.find((job) => job.outPath === outputPath);
  expect(completed?.status).toBe("succeeded");
  await expect(dialog.getByText("H.264 · x264 (CPU)", { exact: true })).toBeVisible();
  await expect(dialog.getByText("硬件编码未完成，已改用 CPU 编码。", { exact: true })).toHaveCount(0);
  expect(completed?.result?.duration).toBeCloseTo(1.4, 1);
  expect(completed?.request).toMatchObject({ videoBitrateKbps: 1800, audioBitrateKbps: 128, range: { start: .8, end: 2.2 } });
  await dialog.getByRole("button", { name: "关闭导出" }).click();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await expect(dialog.getByText("导出完成", { exact: false })).toBeVisible();
  await expect(dialog.getByLabel("输出文件路径")).toHaveValue(outputPath);
  unlinkSync(outputPath);
});

test("ranged MP4 downloads its own synchronized SRT from a successful export", async ({ page, request }) => {
  test.setTimeout(90_000);
  const { id, name } = await createProject(request);
  await apply(request, id, "caption.update", { captionId: "caption-one", text: "中文 · café" });
  await openProject(page, name);
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导出成片" });
  const include = dialog.getByRole("checkbox", { name: "附带与成片对齐的 SRT" });
  const download = dialog.getByRole("button", { name: "下载与成片对齐的 SRT" });
  const outputPath = await projectOutputPath(request, id, `${id}-synchronized.mp4`);
  await dialog.getByLabel("输出文件路径").fill(outputPath);
  await expect(include).toBeDisabled();
  await expect(download).toHaveCount(0);
  await dialog.getByLabel("仅导出时间范围").check();
  await dialog.getByLabel("导出开始时间").fill("0.8");
  await dialog.getByLabel("导出结束时间").fill("2.2");
  await expect(include).toBeEnabled();
  await expect(include).not.toBeChecked();
  await include.check();
  try {
    await dialog.getByRole("button", { name: "开始导出" }).click();
    await expect(download).toBeVisible({ timeout: 75_000 });
    expect(statSync(outputPath).size).toBeGreaterThan(0);
    const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
    expect(file.suggestedFilename()).toBe(`${id}-synchronized.srt`);
    expect(readFileSync((await file.path())!, "utf8")).toBe("1\n00:00:00,200 --> 00:00:01,400\n中文 · café\n");
    const unchangedGlobal = await request.get(`${apiPath(id)}/captions.srt`);
    expect(await unchangedGlobal.text()).toContain("00:00:01,000 --> 00:00:03,000");
  } finally {
    try { unlinkSync(outputPath); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
});

test("export result reports the actual encoder and only an explicit hardware retry", async ({ page, request }) => {
  test.setTimeout(90_000);
  const { id, name } = await createProject(request);
  await openProject(page, name);
  const outputPath = await projectOutputPath(request, id, `${id}-encoding.mp4`);
  const base = { output_path: outputPath, duration: 1, width: 160, height: 90, has_audio: true };
  const cases = [
    { encoder: "h264_nvenc", fallback: false, label: "H.264 · NVIDIA NVENC (GPU)" },
    { encoder: "libx264", fallback: false, label: "H.264 · x264 (CPU)" },
    { encoder: "libx264", fallback: true, label: "H.264 · x264 (CPU)" },
    { encoder: "prores_ks", fallback: false, label: "ProRes (prores_ks)" },
    { encoder: "ffv1", fallback: false, label: "FFV1" },
    { encoder: "h264_qsv", fallback: false, label: "h264_qsv" },
    // A receipt persisted by an older engine may omit both fields.
    { encoder: undefined, fallback: undefined, label: undefined },
  ];
  let index = 0;
  await page.route(`**/projects/${id}/exports`, route => {
    const item = cases[index];
    const result = { ...base, videoEncoder: item.encoder, encoderFallback: item.fallback };
    const job = { jobId: `encoder-${id}-${index}`, projectId: id, revision: "0", quality: "medium",
      outPath: outputPath, status: "succeeded", result, error: null, createdAt: Date.now()/1000 };
    return route.fulfill({ json: { jobs: [job] } });
  });
  for (index = 0; index < cases.length; index++) {
    const item = cases[index];
    await page.getByRole("button", { name: "导出", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "导出成片" });
    await expect(dialog.getByText("导出完成", { exact: false })).toBeVisible();
    const row = dialog.locator(".inspector__row").filter({ hasText: "视频编码器" });
    if (item.label) await expect(row.getByText(item.label, { exact: true })).toBeVisible();
    else await expect(row).toHaveCount(0);
    await expect(dialog.getByText("硬件编码未完成，已改用 CPU 编码。", { exact: true }))
      .toHaveCount(item.fallback ? 1 : 0);
    await dialog.getByRole("button", { name: "关闭导出" }).click();
  }
  index = 2;
  await page.getByTestId("language-select").selectOption("en");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const englishDialog = page.getByRole("dialog", { name: "Export video" });
  await expect(englishDialog.locator(".inspector__row").filter({ hasText: "Video encoder" })
    .getByText("H.264 · x264 (CPU)", { exact: true })).toBeVisible();
  await expect(englishDialog.getByText("Hardware encoding could not complete. CPU encoding was used instead.",
    { exact: true })).toBeVisible();
});

test("transparent export UI writes a real ProRes MOV and restores its options", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导出成片" });
  const outputPath = await projectOutputPath(request, id, `${id}-alpha.mov`);
  await dialog.getByLabel("输出文件路径").fill(outputPath.replace(/\.mov$/, ".mp4"));
  await dialog.getByLabel("透明背景（ProRes 4444）").check();
  await expect(dialog.getByLabel("输出文件路径")).toHaveValue(outputPath);
  await expect(dialog.getByLabel("视频码率（kbps）")).not.toBeVisible();
  await expect(dialog.locator(".export-dialog__encoding-hint")).toHaveCount(0);
  await expect(dialog.getByLabel("画质")).not.toHaveAttribute("aria-describedby");
  await dialog.getByLabel("仅导出时间范围").check();
  await dialog.getByLabel("导出开始时间").fill("0");
  await dialog.getByLabel("导出结束时间").fill("1");
  await dialog.getByRole("button", { name: "开始导出" }).click();
  await expect(dialog.getByText("导出完成", { exact: false })).toBeVisible({ timeout: 45_000 });
  const jobs = (await (await request.get(`${apiPath(id)}/exports`)).json()).jobs;
  const job = jobs.find((item: { outPath: string }) => item.outPath === outputPath);
  expect(job.status).toBe("succeeded");
  expect(job.request.transparent).toBe(true);
  expect(job.result.videoEncoder).toBe("prores_ks");
  await expect(dialog.getByText("ProRes (prores_ks)", { exact: true })).toBeVisible();
  await expect(dialog.getByText("硬件编码未完成，已改用 CPU 编码。", { exact: true })).toHaveCount(0);
  expect(job.result.has_alpha).toBe(true);
  await dialog.getByRole("button", { name: "关闭导出" }).click();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await expect(dialog.getByLabel("透明背景（ProRes 4444）")).toBeChecked();
  await expect(dialog.getByLabel("输出文件路径")).toHaveValue(outputPath);
  unlinkSync(outputPath);
});

test("export stage progress is measured and cancellation is distinct from failure", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  const job = { jobId: `cancel-${id}`, projectId: id, revision: "0", quality: "medium",
    outPath: "cancel.mp4", status: "queued", result: null, error: null,
    request: { videoBitrateKbps: 1800, audioBitrateKbps: 128, range: { start: 1, end: 3 } },
    progress: { phase: "encoding", fraction: .4, processedSeconds: .8, totalSeconds: 2, etaSeconds: null as number | null, updatedAt: Date.now()/1000 },
    createdAt: Date.now()/1000 - 10 };
  await page.route(`**/projects/${id}/exports`, route => route.fulfill({ json: { jobs: [job] } }));
  await page.route(`**/jobs/${job.jobId}/cancel`, route => {
    job.status = "cancelled";
    return route.fulfill({ json: { jobId: job.jobId, status: job.status, cancelled: true } });
  });
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导出成片" });
  await expect(dialog.getByText("等待队列", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("progressbar")).not.toBeVisible();
  job.status = "running";
  await expect(dialog.getByRole("progressbar", { name: "当前阶段进度" })).toHaveAttribute("value", "0.4");
  await expect(dialog.getByText(/当前阶段 40%/)).toBeVisible();
  await expect(dialog.getByText(/预计剩余/)).toHaveCount(0);
  job.progress.etaSeconds = 9;
  job.progress.updatedAt = Date.now()/1000;
  await expect(dialog.getByText(/预计剩余/)).toBeVisible();
  await expect(dialog.getByText(/当前阶段 40%/)).toBeVisible();
  job.progress.updatedAt = Date.now()/1000 - 10;
  await expect(dialog.getByText(/预计剩余/)).toHaveCount(0);
  await expect(dialog.getByRole("progressbar", { name: "当前阶段进度" })).toHaveAttribute("value", "0.4");
  await dialog.screenshot({ path: "../../.artifacts/editor-shortboard-fixes-20261023/export-progress.png" });
  await expect(dialog.getByLabel("画质")).toHaveValue("medium");
  await expect(dialog.getByLabel("视频码率（kbps）")).toHaveValue("1800");
  await dialog.getByRole("button", { name: "取消导出", exact: true }).click();
  await expect(dialog.getByText("导出已取消", { exact: true })).toBeVisible();
  await expect(page.getByRole("alertdialog", { name: "操作未完成" })).not.toBeVisible();
  await dialog.getByRole("button", { name: "关闭导出" }).click();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await expect(dialog.getByText("导出已取消", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("仅导出时间范围")).toBeChecked();
  await expect(dialog.getByLabel("导出开始时间")).toHaveValue("1");
  await expect(dialog.getByLabel("导出结束时间")).toHaveValue("3");
});

test("long export stays running beyond three minutes and recovers after closing the panel", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  const job = { jobId: "long-export", projectId: id, revision: "0", quality: "high",
    outPath: await projectOutputPath(request, id, "long-export.mp4"), status: "running", result: null, error: null, createdAt: Date.now() / 1000 - 190 };
  let offline = false;
  await page.route(`**/projects/${id}/exports`, async route => {
    if (offline) return route.abort();
    await route.fulfill({ json: { jobs: [job] } });
  });
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导出成片" });
  await expect(dialog.getByText("导出进行中", { exact: false })).toBeVisible();
  await expect(dialog.getByText(/已用时 3:/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "开始导出" })).toBeDisabled();
  offline = true;
  await expect(dialog.getByText("正在重新连接导出任务…")).toBeVisible();
  offline = false;
  await dialog.getByRole("button", { name: "后台导出" }).click();
  await expect(dialog).not.toBeVisible();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await expect(dialog.getByText("导出进行中", { exact: false })).toBeVisible();
  await expect(dialog.getByLabel("输出文件路径")).toHaveValue(job.outPath);
  job.status = "failed";
  const error = page.getByRole("alertdialog", { name: "操作未完成" });
  await expect(error).toBeVisible();
  await error.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(error).not.toBeVisible();
  await expect(dialog).toBeVisible();
});

test("slow-motion interpolation can be enabled, undone, redone, and reopened", async ({ page, request }) => {
  const fixture = await readProject(request, "e2e-fixture");
  const realFootagePath = process.env.CUTVOKE_E2E_REAL_FOOTAGE_PATH?.trim();
  if (realFootagePath) test.setTimeout(180_000);
  const source = realFootagePath || fixture.sequence.tracks[0].clips[0].assetRef.sourcePath;
  const width = realFootagePath ? 1920 : 160;
  const height = realFootagePath ? 1080 : 90;
  const id = `slow-motion-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const name = `慢动作补帧验收 ${id}`;
  const created = await request.post("/api/v1/projects", {
    data: { projectId: id, name, width, height, fps: 15 },
  });
  expect(created.status()).toBe(201);
  await apply(request, id, "track.add", { trackId: "v1", kind: "video" });
  await apply(request, id, "clip.insert", {
    trackId: "v1", clipId: "slow-clip", sourcePath: source,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 2, den: 1 },
  });
  await openProject(page, name);
  await page.locator(".clip-block").first().click();
  await page.getByRole("tab", { name: "变速" }).click();
  await page.getByLabel("精确倍速").fill("0.5");
  await page.getByRole("button", { name: "应用变速设置" }).click();

  const interpolation = page.getByLabel("慢动作补帧模式");
  await expect(interpolation).toBeEnabled();
  await interpolation.selectOption("motion");
  const readMode = async () => (await readProject(request, id))
    .sequence.tracks[0].clips[0].frameInterpolation ?? "none";
  await expect.poll(readMode).toBe("motion");

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(readMode).toBe("none");
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(readMode).toBe("motion");
  await page.reload();
  await openProject(page, name);
  await page.locator(".clip-block").first().click();
  await page.getByRole("tab", { name: "变速" }).click();
  await expect(page.getByLabel("慢动作补帧模式")).toHaveValue("motion");
  if (realFootagePath) {
    const outputPath = await projectOutputPath(request, id, `${id}-real-slow-motion.mp4`);
    await page.getByRole("button", { name: "导出", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "导出成片" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("输出文件路径").fill(outputPath);
    await dialog.getByLabel("画质").selectOption("low");
    await dialog.getByRole("button", { name: "开始导出" }).click();
    await expect(dialog.getByText("导出完成", { exact: false })).toBeVisible({ timeout: 120_000 });
    await expect(dialog.locator(".inspector__row").filter({ hasText: "时长" })).toContainText("4.00 秒");
    await dialog.getByRole("button", { name: "关闭导出" }).click();
  }
  await page.getByLabel("精确倍速").fill("1");
  await page.getByRole("button", { name: "应用变速设置" }).click();
  await expect.poll(readMode).toBe("none");
  await expect(page.getByLabel("慢动作补帧模式")).toBeDisabled();
});

test("built-in composition backgrounds can be dragged onto an empty timeline", async ({ page, request }) => {
  const id = `background-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const name = `构图背景验收 ${id}`;
  const created = await request.post("/api/v1/projects", {
    data: { projectId: id, name, width: 160, height: 90, fps: 15 },
  });
  expect(created.status()).toBe(201);

  const listed = await request.get("/api/v1/assets");
  expect(listed.ok()).toBeTruthy();
  const assets = (await listed.json()).assets as Array<{ assetId: string; path: string; name: string }>;
  const whiteBackground = assets.find((asset) => asset.assetId === "builtin_background_bg_solid_white");
  expect(whiteBackground?.name).toContain("纯白背景");

  await openProject(page, name);
  await page.getByRole("tab", { name: /内置资源/ }).click();
  const backgroundCard = page.locator(".media-item").filter({ hasText: "纯白背景" });
  await expect(backgroundCard).toBeVisible();
  await backgroundCard.dragTo(page.locator(".timeline__empty-area"));

  await expect.poll(async () => (await readProject(request, id)).sequence.tracks.length).toBe(1);
  const project = await readProject(request, id);
  expect(project.sequence.tracks[0].clips).toHaveLength(1);
  expect(project.sequence.tracks[0].clips[0].assetRef.assetId).toBe(whiteBackground!.assetId);
  expect(sameMediaContent(project.sequence.tracks[0].clips[0].assetRef.sourcePath, whiteBackground!.path)).toBe(true);
});

test("crop canvas handles edit, undo, redo, and persist after reopening", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "effect.add", {
    clipId: "color-0", effectId: "cutvoke.fx.crop",
    params: { x: 0, y: 0, w: 1, h: 1 },
  });
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();

  const overlay = page.locator('svg[aria-label="画布裁切控件"]');
  await expect(overlay).toBeVisible();
  const cropParams = async () => {
    const project = await readProject(request, id);
    return project.sequence.tracks[0].clips.find((clip) => clip.id === "color-0")!
      .effects.find((effect) => effect.effectId === "cutvoke.fx.crop")!.params!;
  };
  const expectCrop = async (expected: { x: number; y: number; w: number; h: number }) => {
    await expect.poll(async () => {
      const actual = await cropParams();
      return (["x", "y", "w", "h"] as const).every((key) =>
        typeof actual[key] === "number" && Math.abs((actual[key] as number) - expected[key]) <= 0.0021);
    }).toBe(true);
  };
  const expectCropCanvas = async (expected: { x: number; y: number; w: number; h: number }) => {
    await expect.poll(async () => {
      const actual = await overlay.locator(".player__crop-outline").evaluate((element) => {
        const rect = element as SVGRectElement;
        const viewBox = rect.ownerSVGElement!.viewBox.baseVal;
        return {
          x: Number(rect.getAttribute("x")),
          y: Number(rect.getAttribute("y")),
          w: Number(rect.getAttribute("width")),
          h: Number(rect.getAttribute("height")),
          viewWidth: viewBox.width,
          viewHeight: viewBox.height,
        };
      });
      return (["x", "y", "w", "h"] as const).every((key) =>
        Math.abs(actual[key] / (key === "x" || key === "w" ? actual.viewWidth : actual.viewHeight) - expected[key]) <= 0.0021);
    }).toBe(true);
  };
  const before = await cropParams();
  expect(before).toMatchObject({ x: 0, y: 0, w: 1, h: 1 });

  const southEast = page.getByRole("button", { name: "调整裁切右下角" });
  const handle = await southEast.boundingBox();
  const canvas = await overlay.boundingBox();
  expect(handle && canvas).toBeTruthy();
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle!.x + handle!.width / 2 - canvas!.width * 0.2,
    handle!.y + handle!.height / 2 - canvas!.height * 0.2, { steps: 8 });
  await page.mouse.up();
  await expectCrop({ x: 0, y: 0, w: 0.8, h: 0.8 });
  // The backend command can commit before the player rerenders its SVG. Wait for
  // the visible geometry before using that geometry as the next drag target.
  await expectCropCanvas({ x: 0, y: 0, w: 0.8, h: 0.8 });

  const outline = page.getByRole("button", { name: "移动裁切区域" });
  const outlineBox = await outline.boundingBox();
  expect(outlineBox).toBeTruthy();
  const moveBy = await overlay.evaluate((element) => {
    const svg = element as SVGSVGElement;
    const matrix = svg.getScreenCTM()!;
    const viewBox = svg.viewBox.baseVal;
    return { x: matrix.a * viewBox.width * 0.05, y: matrix.d * viewBox.height * 0.05 };
  });
  await page.mouse.move(outlineBox!.x + outlineBox!.width / 2,
    outlineBox!.y + outlineBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(outlineBox!.x + outlineBox!.width / 2 + moveBy.x,
    outlineBox!.y + outlineBox!.height / 2 + moveBy.y, { steps: 5 });
  await page.mouse.up();
  await expectCrop({ x: 0.05, y: 0.05, w: 0.8, h: 0.8 });

  await page.getByRole("button", { name: "调整裁切右下角" }).focus();
  await page.getByRole("button", { name: "调整裁切右下角" }).press("ArrowRight");
  await expectCrop({ x: 0.05, y: 0.05, w: 0.81, h: 0.8 });

  await page.getByRole("button", { name: "撤销" }).click();
  await expectCrop({ x: 0.05, y: 0.05, w: 0.8, h: 0.8 });
  await page.getByRole("button", { name: "重做" }).click();
  await expectCrop({ x: 0.05, y: 0.05, w: 0.81, h: 0.8 });

  await page.reload();
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();
  await expect(page.locator('svg[aria-label="画布裁切控件"]')).toBeVisible();
  await expectCrop({ x: 0.05, y: 0.05, w: 0.81, h: 0.8 });
});

test("text and freehand masks edit on canvas and persist through undo and reopening", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "track.add", { trackId: "v2", kind: "video" });
  await apply(request, id, "clip.insert", {
    trackId: "v2", clipId: "mask-overlay", sourcePath: imageFixture,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 5, den: 1 },
  });
  await apply(request, id, "effect.add", {
    clipId: "mask-overlay", effectId: "cutvoke.fx.mask",
    params: { shape: "text", x: 0.1, y: 0.15, content: "OPENCUT", fontSize: 0.2,
      feather: 0, invert: false },
  });
  await openProject(page, name);
  const overlay = page.locator('svg[aria-label="画布蒙版控件"]');
  await page.locator(".clip-block").filter({ hasText: "decor_sparkles.png" }).click();
  await expect(overlay).toBeVisible();

  const maskParams = async () => (await readProject(request, id)).sequence.tracks
    .find((track) => track.id === "v2")!.clips[0].effects
    .find((effect) => effect.effectId === "cutvoke.fx.mask")!.params!;
  await expect(page.getByLabel("蒙版文字")).toHaveValue("OPENCUT");
  const textOutline = page.getByRole("button", { name: "移动文字蒙版" });
  await textOutline.focus();
  await textOutline.press("ArrowRight");
  await expect.poll(async () => Number((await maskParams()).x)).toBeCloseTo(0.11, 3);
  await expect(overlay).toHaveAttribute("data-source-revision", (await readProject(request, id)).revision);

  const framePattern = `**/projects/${id}/preview-frame?*`;
  await page.route(framePattern, route => route.fulfill({ status: 503, json: {
    error: { message: "钢笔蒙版至少需要 3 个路径点；请在画布按住拖动绘制" },
  } }));
  const decoder = page.locator("video.player__video");
  await expect(decoder).toBeAttached();
  await decoder.evaluate((video: HTMLVideoElement) => { video.src = "data:video/mp4;base64,bm90IGEgdmlkZW8="; video.load(); });
  await expect(page.locator(".player__preview-error")).toBeVisible();

  let releaseShape!: () => void, shapeRevision = "";
  const shapeGate = new Promise<void>(resolve => { releaseShape = resolve; });
  await page.route(`**/projects/${id}/commands`, async route => {
    const body = route.request().postDataJSON();
    if (body.type !== "effect.update" || body.payload.params?.shape !== "freehand") return route.continue();
    const response = await route.fetch();
    shapeRevision = String((await response.json()).revision);
    await shapeGate;
    await route.fulfill({ response }).catch(() => {});
  });
  // Polling must not acknowledge the edit before the controlled command does.
  await page.route(url => url.pathname === `/api/v1/projects/${id}` || url.pathname === `/api/v1/projects/${id}/sync`,
    async route => { await shapeGate; await route.continue().catch(() => {}); });
  try {
    await page.getByLabel("形状", { exact: true }).selectOption("freehand");
    await expect.poll(async () => (await maskParams()).shape).toBe("freehand");
    await expect(page.getByRole("button", { name: "取消绘制" })).toBeVisible();
    const canvas = await overlay.boundingBox();
    expect(canvas).toBeTruthy();
    // Start over the error text itself: the user must be able to repair an
    // unfinished mask even when its current preview cannot render.
    const notice = await page.locator(".player__preview-error strong").boundingBox();
    expect(notice).toBeTruthy();
    const x = (notice!.x + notice!.width / 2 - canvas!.x) / canvas!.width;
    const y = (notice!.y + notice!.height / 2 - canvas!.y) / canvas!.height;
    const right = Math.min(.95, x + .25), bottom = Math.min(.95, y + .2);
    const path = [[x, y], [right, y], [right, bottom], [x, bottom], [x, y]];
    await page.mouse.move(canvas!.x + canvas!.width * path[0][0], canvas!.y + canvas!.height * path[0][1]);
    await page.mouse.down();
    await page.mouse.move(canvas!.x + canvas!.width * path[1][0], canvas!.y + canvas!.height * path[1][1], { steps: 4 });
    releaseShape();
    await expect(overlay).toHaveAttribute("data-source-revision", shapeRevision);
    for (const [x, y] of path.slice(2)) {
      await page.mouse.move(canvas!.x + canvas!.width * x, canvas!.y + canvas!.height * y, { steps: 4 });
    }
    await page.mouse.up();
  } finally { releaseShape(); }
  await expect.poll(async () => {
    const points = (await maskParams()).points as Array<{ x: number; y: number }> | undefined;
    return points?.length || 0;
  }).toBeGreaterThanOrEqual(4);
  await page.unroute(framePattern);

  const pointsBeforeUndo = (await maskParams()).points;
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => (await maskParams()).points).not.toEqual(pointsBeforeUndo);
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(async () => (await maskParams()).points).toEqual(pointsBeforeUndo);

  await expect.poll(async () => (await maskParams()).pathMode).toBe("smooth");
  await page.getByRole("button", { name: "路径：平滑" }).click();
  await expect.poll(async () => (await maskParams()).pathMode).toBe("bezier");
  const bezierPoints = (await maskParams()).points as Array<{
    x: number; y: number; inHandle?: { x: number; y: number }; outHandle?: { x: number; y: number };
  }>;
  expect(bezierPoints.every((point) => point.inHandle && point.outHandle)).toBeTruthy();
  await page.getByRole("button", { name: "路径：贝塞尔" }).click();
  await expect.poll(async () => (await maskParams()).pathMode).toBe("linear");
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => (await maskParams()).pathMode).toBe("bezier");
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(async () => (await maskParams()).pathMode).toBe("linear");
  await page.getByRole("button", { name: "路径：折线" }).click();
  await expect.poll(async () => (await maskParams()).pathMode).toBe("smooth");

  await page.getByRole("button", { name: "编辑路径点" }).click();
  const firstPointX = Number(((await maskParams()).points as Array<{ x: number }>)[0].x);
  const firstAnchor = page.getByRole("button", { name: "编辑钢笔路径点 1", exact: true });
  await firstAnchor.focus();
  await firstAnchor.press("ArrowRight");
  await expect.poll(async () => Number(((await maskParams()).points as Array<{ x: number }>)[0].x))
    .toBeCloseTo(firstPointX + 0.01, 3);
  const pointsAfterAnchorEdit = (await maskParams()).points;
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => Number(((await maskParams()).points as Array<{ x: number }>)[0].x))
    .toBeCloseTo(firstPointX, 3);
  // The API can commit redo before the editor receives its refreshed snapshot.
  // Hold that snapshot to prove the distinction, then drag only the displayed revision.
  const beforeAnchorRedo = await readProject(request, id);
  await expect(overlay).toHaveAttribute("data-source-revision", beforeAnchorRedo.revision);
  await expect.poll(() => firstAnchor.evaluate(node => {
    const circle = node as SVGCircleElement;
    return circle.cx.baseVal.value / circle.ownerSVGElement!.viewBox.baseVal.width;
  })).toBeCloseTo(firstPointX, 6);
  const redoneRevision = String(BigInt(beforeAnchorRedo.revision) + 1n);
  let releaseAnchorRedo!: () => void;
  const anchorRedoGate = new Promise<void>(resolve => { releaseAnchorRedo = resolve; });
  let heldAnchorRedo = 0;
  const anchorSyncPattern = `**/projects/${id}/sync?*`;
  await page.route(anchorSyncPattern, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    if (!snapshot.unchanged && snapshot.revision === redoneRevision) {
      heldAnchorRedo++;
      await anchorRedoGate;
    }
    await route.fulfill({ response });
  });
  try {
    await page.getByRole("button", { name: "重做" }).click();
    await expect.poll(async () => (await maskParams()).points).toEqual(pointsAfterAnchorEdit);
    await expect.poll(() => heldAnchorRedo).toBeGreaterThan(0);
    await expect(overlay).toHaveAttribute("data-source-revision", beforeAnchorRedo.revision);
    releaseAnchorRedo();
    await expect(overlay).toHaveAttribute("data-source-revision", redoneRevision);
    const restoredAnchor = (pointsAfterAnchorEdit as Array<{ x: number; y: number }>)[0];
    for (const axis of ["x", "y"] as const) {
      await expect.poll(() => firstAnchor.evaluate((node, coordinate) => {
        const circle = node as SVGCircleElement;
        const viewBox = circle.ownerSVGElement!.viewBox.baseVal;
        return coordinate === "x" ? circle.cx.baseVal.value / viewBox.width
          : circle.cy.baseVal.value / viewBox.height;
      }, axis)).toBeCloseTo(restoredAnchor[axis], 6);
    }
  } finally {
    releaseAnchorRedo();
    await page.unrouteAll({ behavior: "wait" });
  }

  const anchorBox = await firstAnchor.boundingBox();
  expect(anchorBox).toBeTruthy();
  await page.mouse.move(anchorBox!.x + anchorBox!.width / 2, anchorBox!.y + anchorBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(anchorBox!.x + anchorBox!.width / 2 + 8,
    anchorBox!.y + anchorBox!.height / 2 + 4, { steps: 3 });
  await page.mouse.up();
  await expect.poll(async () => (await maskParams()).points).not.toEqual(pointsAfterAnchorEdit);
  const pointsAfterDrag = (await maskParams()).points;
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(async () => (await maskParams()).points).toEqual(pointsAfterAnchorEdit);
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(async () => (await maskParams()).points).toEqual(pointsAfterDrag);

  await page.getByRole("button", { name: "路径：平滑" }).click();
  await expect.poll(async () => (await maskParams()).pathMode).toBe("bezier");
  await firstAnchor.focus();
  await expect(firstAnchor).toHaveAttribute("aria-pressed", "true");
  const outHandle = page.getByRole("button", { name: "编辑贝塞尔手柄 1 出柄" });
  await expect(outHandle).toBeVisible();
  const handleBox = await outHandle.boundingBox();
  expect(handleBox).toBeTruthy();
  const pointsBeforeHandleDrag = (await maskParams()).points as Array<{
    x: number; y: number; inHandle?: { x: number; y: number }; outHandle?: { x: number; y: number };
  }>;
  await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox!.x + handleBox!.width / 2 + 16,
    handleBox!.y + handleBox!.height / 2 - 12, { steps: 4 });
  await page.mouse.up();
  const changedBezierPoints = () => maskParams().then((params) => params.points) as Promise<typeof pointsBeforeHandleDrag>;
  await expect.poll(async () => JSON.stringify(await changedBezierPoints()))
    .not.toBe(JSON.stringify(pointsBeforeHandleDrag));
  const pointsAfterHandleDrag = await changedBezierPoints();
  expect(pointsAfterHandleDrag[0].inHandle).not.toEqual(pointsBeforeHandleDrag[0].inHandle);
  expect(pointsAfterHandleDrag[0].outHandle).not.toEqual(pointsBeforeHandleDrag[0].outHandle);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(changedBezierPoints).toEqual(pointsBeforeHandleDrag);
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(changedBezierPoints).toEqual(pointsAfterHandleDrag);

  await page.getByRole("button", { name: "贝塞尔切线 1：联动" }).click();
  await expect.poll(async () => (await maskParams()).points[0].handlesLinked).toBe(false);
  const pointsBeforeIndependentDrag = await changedBezierPoints();
  const independentHandleBox = await outHandle.boundingBox();
  expect(independentHandleBox).toBeTruthy();
  await page.mouse.move(independentHandleBox!.x + independentHandleBox!.width / 2,
    independentHandleBox!.y + independentHandleBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(independentHandleBox!.x + independentHandleBox!.width / 2 + 14,
    independentHandleBox!.y + independentHandleBox!.height / 2 + 9, { steps: 4 });
  await page.mouse.up();
  await expect.poll(changedBezierPoints).not.toEqual(pointsBeforeIndependentDrag);
  const pointsAfterIndependentDrag = await changedBezierPoints();
  expect(pointsAfterIndependentDrag[0].inHandle).toEqual(pointsBeforeIndependentDrag[0].inHandle);
  expect(pointsAfterIndependentDrag[0].outHandle).not.toEqual(pointsBeforeIndependentDrag[0].outHandle);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(changedBezierPoints).toEqual(pointsBeforeIndependentDrag);
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(changedBezierPoints).toEqual(pointsAfterIndependentDrag);

  await page.reload();
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "decor_sparkles.png" }).click();
  await expect(overlay).toBeVisible();
  await expect.poll(async () => (await maskParams()).points).toEqual(pointsAfterIndependentDrag);
  await expect.poll(async () => (await maskParams()).pathMode).toBe("bezier");
  await expect(page.getByRole("button", { name: "移动钢笔蒙版" })).toBeVisible();
});

test("material texture atlas previews and adds a saved overlay sticker", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const category = page.getByLabel("贴纸分类");
  await category.selectOption("材质纹理");
  await expect(page.getByText("16 / 612")).toBeVisible();
  const card = page.locator(".sticker-card").filter({ hasText: "虹彩镭射箔" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const preview = card.locator("video");
  await expect(preview).toBeVisible();
  await expect(card.locator(".sticker-thumbnail img")).toBeVisible();
  await card.locator(".sticker-thumbnail").hover();
  await expect.poll(() => preview.evaluate((element) => (element as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.1);

  const screenshot = resolve(process.cwd(), "../../.artifacts/playwright/material-texture-library-20260925.png");
  mkdirSync(dirname(screenshot), { recursive: true });
  await page.screenshot({ path: screenshot, fullPage: false });
  await card.getByRole("button", { name: "添加贴纸 虹彩镭射箔" }).click();
  await expect(page.getByText("已添加贴纸「虹彩镭射箔」到独立叠加轨")).toBeVisible();
  const hasMaterialSticker = async () => (await readProject(request, id)).sequence.tracks
    .flatMap((track) => track.clips)
    .some((clip) => hasBuiltinSticker(clip, "material_holographic_foil.png"));
  await expect.poll(hasMaterialSticker).toBe(true);

  await page.reload();
  await openProject(page, name);
  expect(await hasMaterialSticker()).toBe(true);
});

test("person atmosphere overlays preview as approved and survive reopening", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const category = page.getByLabel("贴纸分类");
  await category.selectOption("人物氛围");
  await expect(page.getByText("16 / 612")).toBeVisible();
  const card = page.locator(".sticker-card").filter({ hasText: "青色霓虹光环" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const preview = card.locator("video");
  await expect(preview).toBeVisible();
  await expect(card.locator(".sticker-thumbnail img")).toBeVisible();
  await card.locator(".sticker-thumbnail").hover();
  await expect.poll(() => preview.evaluate((element) => (element as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.1);

  await card.getByRole("button", { name: "添加贴纸 青色霓虹光环" }).click();
  await expect(page.getByText("已添加贴纸「青色霓虹光环」到独立叠加轨")).toBeVisible();
  const hasPersonOverlay = async () => (await readProject(request, id)).sequence.tracks
    .flatMap((track) => track.clips)
    .some((clip) => hasBuiltinSticker(clip, "personfx_halo_cyan.png"));
  await expect.poll(hasPersonOverlay).toBe(true);

  await page.reload();
  await openProject(page, name);
  expect(await hasPersonOverlay()).toBe(true);
});

test("generated hand-drawn marker stickers preview as approved and survive reopening", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const category = page.getByLabel("贴纸分类");
  await category.selectOption("标记");
  await expect(page.getByText("28 / 612")).toBeVisible();
  const card = page.locator(".sticker-card").filter({ hasText: "手绘圈选" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const preview = card.locator("video");
  await expect(preview).toBeVisible();
  await expect(card.locator(".sticker-thumbnail img")).toBeVisible();
  await card.locator(".sticker-thumbnail").hover();
  await expect.poll(() => preview.evaluate((element) => (element as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.1);
  await card.getByRole("button", { name: "添加贴纸 手绘圈选" }).click();
  await expect(page.getByText("已添加贴纸「手绘圈选」到独立叠加轨")).toBeVisible();

  const hasMarkerSticker = async () => (await readProject(request, id)).sequence.tracks
    .flatMap((track) => track.clips)
    .some((clip) => hasBuiltinSticker(clip, "marker_doodle_circle.png"));
  await expect.poll(hasMarkerSticker).toBe(true);

  await page.reload();
  await openProject(page, name);
  expect(await hasMarkerSticker()).toBe(true);
});

test("generated background texture fills the canvas by default and survives reopening", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const category = page.getByLabel("贴纸分类");
  await category.selectOption("背景纹理");
  await expect(page.getByText("16 / 612")).toBeVisible();
  const card = page.locator(".sticker-card").filter({ hasText: "深海焦散" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  await card.getByRole("button", { name: "添加贴纸 深海焦散" }).click();
  await expect(page.getByText("已添加贴纸「深海焦散」到独立叠加轨")).toBeVisible();

  const textureTransform = async () => {
    const project = await readProject(request, id);
    const clip = project.sequence.tracks.flatMap((track) => track.clips)
      .find((item) => hasBuiltinSticker(item, "texture_bg_underwater_caustics.png"));
    const params = clip?.effects.find((effect) => effect.effectId === "cutvoke.transform")?.params;
    return params ? { scale: params.scale, position: params.position } : null;
  };
  await expect.poll(textureTransform).toEqual({ scale: 2.22, position: { x: -20, y: -55 } });

  await page.reload();
  await openProject(page, name);
  await expect.poll(textureTransform).toEqual({ scale: 2.22, position: { x: -20, y: -55 } });
});

test("generated educational stickers preview, apply and survive reopening", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const category = page.getByLabel("贴纸分类");
  await category.selectOption("学习科普");
  await expect(page.getByText("16 / 612")).toBeVisible();
  const card = page.locator(".sticker-card").filter({ hasText: "显微镜" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const preview = card.locator("video");
  await expect(preview).toBeVisible();
  await expect(card.locator(".sticker-thumbnail img")).toBeVisible();
  await card.locator(".sticker-thumbnail").hover();
  await expect.poll(() => preview.evaluate((element) => (element as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.1);
  await card.getByRole("button", { name: "添加贴纸 显微镜" }).click();
  await expect(page.getByText("已添加贴纸「显微镜」到独立叠加轨")).toBeVisible();

  const hasEducationSticker = async () => (await readProject(request, id)).sequence.tracks
    .flatMap((track) => track.clips)
    .some((clip) => hasBuiltinSticker(clip, "learn_microscope.png"));
  await expect.poll(hasEducationSticker).toBe(true);
  await page.reload();
  await openProject(page, name);
  expect(await hasEducationSticker()).toBe(true);
});

test("mirror and flip presets expose editable axis controls that survive undo and reload", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();

  await expect(page.locator("details.inspector__fx-picker")).toHaveCount(0);
  await page.getByRole("button", { name: "从效果库添加", exact: true }).click();
  const mirrorCard = page.locator(".resource-effect-library:visible .resource-card")
    .filter({ has: page.getByText("水平镜像", { exact: true }) });
  await mirrorCard.locator(".resource-card__style select").selectOption("");
  await mirrorCard.press("Enter");

  const enabled = page.getByRole("checkbox", { name: "启用效果 水平镜像" });
  await expect(enabled).toBeChecked();
  await enabled.uncheck();
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks[0].clips[0].effects
    .find((effect) => effect.effectId === "cutvoke.fx.mirror")!.enabled).toBe(false);
  let releaseEnable!: () => void;
  const enableGate = new Promise<void>(resolve => { releaseEnable = resolve; });
  await page.route(`**/projects/${id}/commands`, async route => {
    const body = route.request().postDataJSON();
    if (body.type !== "effect.bypass" || !body.payload.enabled) return route.continue();
    const response = await route.fetch();
    await enableGate;
    await route.fulfill({ response }).catch(() => {});
  });
  const axis = page.getByLabel("翻转轴向");
  await expect(axis).toHaveValue("horizontal");
  await expect(axis.locator("option")).toHaveText(["水平", "垂直", "水平 + 垂直"]);

  const axisOf = async () => {
    const project = await readProject(request, id);
    return project.sequence.tracks[0].clips.find((clip) => clip.id === "color-0")
      ?.effects.find((effect) => effect.effectId === "cutvoke.fx.mirror")?.params?.axis;
  };
  try {
    await enabled.check();
    await expect(enabled).toBeDisabled();
    // The parameter writer rejects input while bypass/remove is pending, so
    // the visible controls must communicate that state instead of dropping it.
    await expect(axis).toBeDisabled();
    expect(await axisOf()).toBe("horizontal");
  } finally { releaseEnable(); }
  await expect(enabled).toBeEnabled();
  await expect(axis).toBeEnabled();
  await axis.selectOption("vertical");
  await expect.poll(axisOf).toBe("vertical");
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(axisOf).toBe("horizontal");
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(axisOf).toBe("vertical");

  await page.reload();
  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();
  await expect(page.getByLabel("翻转轴向")).toHaveValue("vertical");
  await expect.poll(axisOf).toBe("vertical");
});

test("local ASR review edits word timing and commits captions with undo and reload", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  const sourceClip = (await readProject(request, id)).sequence.tracks[0].clips[0];
  const signature = sourceSignatureForTest(sourceClip);
  const result = {
    clipId: sourceClip.id,
    sourceSignature: signature,
    model: "tiny",
    device: "cpu",
    computeType: "int8",
    language: "zh",
    duration: 5,
    segmentCount: 2,
    segments: [
      {
        index: 1, text: "今天阳光很好",
        start: { num: "1", den: "1" }, end: { num: "2", den: "1" },
        words: [
          { text: "今天", start: { num: "1", den: "1" }, end: { num: "7", den: "5" } },
          { text: "阳光很好", start: { num: "7", den: "5" }, end: { num: "2", den: "1" } },
        ],
      },
      {
        index: 2, text: "继续向前走",
        start: { num: "2", den: "1" }, end: { num: "3", den: "1" },
        words: [
          { text: "继续", start: { num: "2", den: "1" }, end: { num: "12", den: "5" } },
          { text: "向前走", start: { num: "12", den: "5" }, end: { num: "3", den: "1" } },
        ],
      },
    ],
  };
  const completed = {
    jobId: "asr-ui-e2e",
    projectId: id,
    clipId: sourceClip.id,
    model: "tiny",
    requestedLanguage: "zh",
    status: "completed",
    phase: "识别完成",
    progress: 100,
    error: "",
    result,
  };
  let startPayload: { clipId: string; model: string; language: string } | null = null;
  await page.route("**/api/v1/asr/status", (route) => route.fulfill({ json: {
    installed: true, ready: true, defaultModel: "base",
    models: ["tiny", "base", "small", "medium"],
    devicePreference: "auto", devices: ["auto", "cpu", "cuda"],
    languages: ["auto", "zh", "en", "ja", "ko"], message: "测试识别服务已就绪",
  } }));
  await page.route(`**/api/v1/projects/${id}/asr-jobs`, async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { jobs: [] } });
    startPayload = route.request().postDataJSON();
    await route.fulfill({ json: {
      ...completed, status: "queued", phase: "排队中", progress: 0, result: null,
    } });
  });
  await page.route("**/api/v1/asr-jobs/asr-ui-e2e", (route) => route.fulfill({ json: completed }));
  await page.route("**/api/v1/asr-jobs/asr-ui-e2e/drafts", (route) => route.fulfill({ json: completed }));
  await page.route("**/api/v1/asr-jobs/asr-ui-e2e/dismiss", (route) => route.fulfill({ json: completed }));

  await openProject(page, name);
  await page.locator(".clip-block").filter({ hasText: "red.mp4" }).click();
  const creativeTabs = page.getByRole("tablist", { name: "创作域" });
  await creativeTabs.getByRole("tab", { name: "字幕" }).click();
  const panel = page.getByRole("region", { name: "自动字幕" });
  await expect(panel.getByText("测试识别服务已就绪")).toBeVisible();
  await panel.getByLabel("识别语言").selectOption("zh");
  await panel.getByLabel("识别模型").selectOption("tiny");
  await panel.getByRole("button", { name: "开始识别" }).click();
  await expect(panel.locator(".cv-asr__review strong")).toContainText("识别结果：2 条 · 语言 zh · tiny · CPU int8");
  expect(startPayload).toEqual({ clipId: sourceClip.id, model: "tiny", language: "zh" });

  await panel.getByLabel("第 1 条识别文字").fill("人工校对后的字幕");
  await panel.getByLabel("第 2 条结束时间").fill("3.5");
  await panel.getByRole("checkbox", { name: "逐词高亮" }).check();
  await panel.getByLabel("逐词高亮颜色").fill("#00ff00");
  await panel.getByRole("button", { name: "添加 2 条到工程" }).click();

  const generatedCaptions = async () => (await readProject(request, id)).sequence.captions
    .filter((caption) => caption.text === "人工校对后的字幕" || caption.text === "继续向前走");
  await expect.poll(generatedCaptions).toHaveLength(2);
  const saved = await generatedCaptions();
  expect(saved.find((caption) => caption.text === "人工校对后的字幕")?.words).toEqual([]);
  const timed = saved.find((caption) => caption.text === "继续向前走")!;
  expect(timed.wordHighlightColor).toBe("#00FF00");
  expect(timed.words).toHaveLength(2);
  expect(seconds(timed.words![0].start)).toBeCloseTo(2);
  expect(seconds(timed.words![1].end)).toBeCloseTo(3.5);

  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(generatedCaptions).toHaveLength(0);
  await page.getByRole("button", { name: "重做" }).click();
  await expect.poll(generatedCaptions).toHaveLength(2);
  await page.reload();
  await openProject(page, name);
  await creativeTabs.getByRole("tab", { name: "字幕" }).click();
  await expect(panel.getByText("自动字幕 · 本地语音识别")).toBeVisible();
  expect(await generatedCaptions()).toHaveLength(2);
});

test("scrapbook decor atlas previews, exposes provenance, and inserts a saved overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await expect(category).toBeVisible();
  await category.selectOption("装饰");
  await expect(page.getByText("28 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "鼠尾草折角纸片" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("scrapbook-decor-atlas-20260927-v2.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 鼠尾草折角纸片" }).click();
  await expect(page.getByText("已添加贴纸「鼠尾草折角纸片」到独立叠加轨")).toBeVisible();
  const stickerClip = () => readProject(request, id).then((project) => project.sequence.tracks
    .flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "scrapbook_corner_sprig.png")));
  await expect.poll(stickerClip).toMatchObject({
    assetRef: { resourceRef: {
      resourceId: "cutvoke.sticker.scrapbook_corner_sprig",
      packVersion: await getBuiltinPackVersion(request),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    } },
  });
  await expect.poll(async () => (await stickerClip())?.effects
    .find((effect) => effect.effectId === "cutvoke.transform")?.params?.scale).toBe(0.28);

  await page.reload();
  await openProject(page, name);
  expect(await stickerClip()).toBeTruthy();
});

test("natural-light atlas previews, exposes provenance, and inserts a full-frame overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await category.selectOption("自然光影");
  await expect(page.getByText("16 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "金色窗光光束" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("natural-light-shadow-overlay-atlas-20260927.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 金色窗光光束" }).click();
  await expect(page.getByText("已添加贴纸「金色窗光光束」到独立叠加轨")).toBeVisible();
  const stickerClip = () => readProject(request, id).then((project) => project.sequence.tracks
    .flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "natural_light_window_beams.png")));
  await expect.poll(stickerClip).toMatchObject({
    assetRef: { resourceRef: {
      resourceId: "cutvoke.sticker.natural_light_window_beams",
      packVersion: await getBuiltinPackVersion(request),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    } },
  });
  await expect.poll(async () => (await stickerClip())?.effects
    .find((effect) => effect.effectId === "cutvoke.transform")?.params?.scale).toBe(0.92);

  await page.reload();
  await openProject(page, name);
  expect(await stickerClip()).toBeTruthy();
});

test("video-guidance atlas previews, exposes provenance, and inserts a sticker", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await category.selectOption("指引");
  await expect(page.getByText("29 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "青色弧线指引箭头" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("video-annotation-guide-sticker-atlas-20260927.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 青色弧线指引箭头" }).click();
  await expect(page.getByText("已添加贴纸「青色弧线指引箭头」到独立叠加轨")).toBeVisible();
  const stickerClip = () => readProject(request, id).then((project) => project.sequence.tracks
    .flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "guide_pointer_arrow.png")));
  await expect.poll(stickerClip).toMatchObject({
    assetRef: { resourceRef: {
      resourceId: "cutvoke.sticker.guide_pointer_arrow",
      packVersion: await getBuiltinPackVersion(request),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    } },
  });

  await page.reload();
  await openProject(page, name);
  expect(await stickerClip()).toBeTruthy();
});

test("energy-light atlas previews, exposes provenance, and inserts a saved overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await category.selectOption("能量光效");
  await expect(page.getByText("16 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "青色电弧" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("energy-light-overlay-atlas-20260927.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 青色电弧" }).click();
  await expect(page.getByText("已添加贴纸「青色电弧」到独立叠加轨")).toBeVisible();
  const stickerClip = () => readProject(request, id).then((project) => project.sequence.tracks
    .flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "energy_arc_cyan.png")));
  await expect.poll(stickerClip).toMatchObject({
    assetRef: { resourceRef: {
      resourceId: "cutvoke.sticker.energy_arc_cyan",
      packVersion: await getBuiltinPackVersion(request),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    } },
  });
  await expect.poll(async () => (await stickerClip())?.effects
    .find((effect) => effect.effectId === "cutvoke.transform")?.params?.scale).toBe(0.92);

  await page.reload();
  await openProject(page, name);
  expect(await stickerClip()).toBeTruthy();
});

test("stage-light atlas previews, exposes provenance, and inserts a scaled overlay", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await category.selectOption("舞台灯光");
  await expect(page.getByText("16 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "青紫激光扇" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("concert-stage-light-atlas-20260927.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 青紫激光扇" }).click();
  await expect(page.getByText("已添加贴纸「青紫激光扇」到独立叠加轨")).toBeVisible();
  const stickerClip = () => readProject(request, id).then((project) => project.sequence.tracks
    .flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "stage_light_laser_fan_cyan.png")));
  await expect.poll(stickerClip).toMatchObject({
    assetRef: { resourceRef: {
      resourceId: "cutvoke.sticker.stage_light_laser_fan_cyan",
      packVersion: await getBuiltinPackVersion(request),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    } },
  });
  await expect.poll(async () => (await stickerClip())?.effects
    .find((effect) => effect.effectId === "cutvoke.transform")?.params?.scale).toBe(1.35);

  await page.reload();
  await openProject(page, name);
  expect(await stickerClip()).toBeTruthy();
});

test("fantasy-energy atlas previews, exposes provenance, and inserts a sticker", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await category.selectOption("特效贴图");
  await expect(page.getByText("95 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "紫晶传送门碎片" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("fantasy-energy-overlay-atlas-20260927.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 紫晶传送门碎片" }).click();
  await expect(page.getByText("已添加贴纸「紫晶传送门碎片」到独立叠加轨")).toBeVisible();
  const stickerClip = () => readProject(request, id).then((project) => project.sequence.tracks
    .flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "fxoverlay_fantasy_violet_portal.png")));
  await expect.poll(stickerClip).toMatchObject({
    assetRef: { resourceRef: {
      resourceId: "cutvoke.sticker.fxoverlay_fantasy_violet_portal",
      packVersion: await getBuiltinPackVersion(request),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    } },
  });
  await expect.poll(async () => (await stickerClip())?.effects
    .find((effect) => effect.effectId === "cutvoke.transform")?.params?.scale).toBe(0.92);

  await page.reload();
  await openProject(page, name);
  expect(await stickerClip()).toBeTruthy();
});

test("product-promo atlas previews, exposes provenance, and inserts a sticker", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "贴纸" }).click();

  const stickerLibrary = page.getByRole("region", { name: "贴纸库" });
  const category = stickerLibrary.getByLabel("贴纸分类");
  await category.selectOption("产品广告");
  await expect(page.getByText("16 / 612")).toBeVisible();

  const card = stickerLibrary.locator(".sticker-card").filter({ hasText: "珍珠轨道环" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("small")).toContainText("合格");
  const provenance = card.locator(".sticker-card__provenance");
  await provenance.locator("summary").click();
  await expect(provenance).toContainText("product-promo-overlay-atlas-20260927.png");
  await expect(card.locator("video")).toBeVisible();

  await card.getByRole("button", { name: "添加贴纸 珍珠轨道环" }).click();
  await expect(page.getByText("已添加贴纸「珍珠轨道环」到独立叠加轨")).toBeVisible();
  const stickerClip = () => readProject(request, id).then((project) => project.sequence.tracks
    .flatMap((track) => track.clips)
    .find((clip) => hasBuiltinSticker(clip, "promo_orbit_rings.png")));
  await expect.poll(stickerClip).toMatchObject({
    assetRef: { resourceRef: {
      resourceId: "cutvoke.sticker.promo_orbit_rings",
      packVersion: await getBuiltinPackVersion(request),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    } },
  });
  await expect.poll(async () => (await stickerClip())?.effects
    .find((effect) => effect.effectId === "cutvoke.transform")?.params?.scale).toBe(0.86);

  await page.reload();
  await openProject(page, name);
  expect(await stickerClip()).toBeTruthy();
});


test("live media pixels move before release and a mixed transform gesture undoes once", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "effect.add", { clipId: "color-0", effectId: "cutvoke.transform", params: { scale: .5 } });
  await openProject(page, name);
  const canvas = page.locator("canvas.player__interactive-scene");
  await expect(canvas).toHaveAttribute("data-ready", "true");
  const pixel = (x: number) => canvas.evaluate((element, x) => [...(element as HTMLCanvasElement).getContext("2d")!.getImageData(x, 45, 1, 1).data], x);
  await expect.poll(async () => (await pixel(45))[0]).toBeGreaterThan(230);
  const bounds = await canvas.boundingBox();
  await canvas.click({ position: { x: bounds!.width / 2, y: bounds!.height / 2 } });
  await expect(page.locator('[data-clip-id="color-0"]')).toHaveAttribute("aria-pressed", "true");
  const before = await readProject(request, id);
  const center = page.getByRole("button", { name: "拖动画面位置" });
  const handle = await center.boundingBox();
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle!.x + handle!.width / 2 + bounds!.width / 4, handle!.y + handle!.height / 2, { steps: 5 });
  await expect.poll(async () => (await pixel(45))[0]).toBeLessThan(5);
  await expect.poll(async () => (await pixel(130))[0]).toBeGreaterThan(230);
  await page.waitForTimeout(650);
  expect((await readProject(request, id)).revision).toBe(before.revision);
  await page.mouse.up();
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks[0].clips[0].effects.find(e => e.effectId === "cutvoke.transform")?.params?.position).toEqual({ x: 40, y: 0 });
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(async () => (await pixel(45))[0]).toBeGreaterThan(230);
  await expect.poll(async () => (await pixel(130))[0]).toBeLessThan(5);
  // A numeric edit previews and saves without an Apply button, with one undo.
  await page.getByRole("spinbutton", { name: "水平位置 X", exact: true }).fill("20");
  await expect.poll(async () => (await pixel(45))[0]).toBeLessThan(5);
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks[0].clips[0].effects.find(e => e.effectId === "cutvoke.transform")?.params?.position).toEqual({ x: 20, y: 0 });
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(async () => (await pixel(45))[0]).toBeGreaterThan(230);
  await page.screenshot({ path: "../../.artifacts/live-media-interaction.png" });
});

test("live effect pixels update during held input and caption IME autosaves without losing a newer draft", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "effect.add", { clipId: "color-0", effectId: "cutvoke.color" });
  await openProject(page, name);
  await page.locator('[data-clip-id="color-0"]').click();
  const canvas = page.locator("canvas.player__interactive-scene");
  await expect(canvas).toHaveAttribute("data-ready", "true");
  const green = () => canvas.evaluate(e => (e as HTMLCanvasElement).getContext("2d")!.getImageData(80, 45, 1, 1).data[1]);
  const brightness = page.locator('details[data-effect-id="cutvoke.color"]').getByRole("spinbutton", { name: "亮度" });
  await expect(brightness).toBeVisible();
  const original = await readProject(request, id);
  await brightness.dispatchEvent("pointerdown");
  await brightness.fill("0.5");
  await expect.poll(green).toBeGreaterThan(80);
  await page.waitForTimeout(550);
  expect((await readProject(request, id)).revision).toBe(original.revision);
  await brightness.dispatchEvent("pointerup");
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks[0].clips[0].effects.find(e => e.effectId === "cutvoke.color")?.params?.brightness).toBe(.5);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(green).toBeLessThan(10);
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "字幕" }).click();
  await page.getByRole("button", { name: "选择字幕 caption-one", exact: true }).click();
  const input = page.getByRole("textbox", { name: "编辑字幕文字" });
  const caption = page.locator(".caption-overlay__text");
  const baseline = (await readProject(request, id)).revision;
  await input.dispatchEvent("compositionstart");
  await input.fill("正在输入中文");
  await expect(caption).toHaveText("正在输入中文");
  await page.waitForTimeout(600);
  expect((await readProject(request, id)).revision).toBe(baseline);
  await input.dispatchEvent("compositionend");
  await expect.poll(async () => (await readProject(request, id)).sequence.captions[0].text).toBe("正在输入中文");
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let count = 0;
  await page.route(`**/projects/${id}/commands`, async route => {
    if (route.request().postDataJSON().type === "caption.update" && ++count === 1) await gate;
    await route.continue();
  });
  await input.fill("第一版");
  await expect.poll(() => count).toBe(1);
  await input.fill("第二版实时字幕");
  release();
  await expect(input).toHaveValue("第二版实时字幕");
  await expect.poll(async () => (await readProject(request, id)).sequence.captions[0].text).toBe("第二版实时字幕");
  await page.getByRole("spinbutton", { name: "字幕X坐标" }).fill("0.3");
  await expect(page.locator(".caption-overlay__box")).toHaveCSS("left", /px$/);
  await expect.poll(async () => Number(await page.getByRole("spinbutton", { name: "字幕X坐标" }).inputValue())).toBe(.3);
  await page.screenshot({ path: "../../.artifacts/live-effect-caption.png" });
});

test("playback reuses the prefetched editor window instead of fetching another variant", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await page.route(`**/projects/${id}/preview-jobs`, route => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
  const nextRequests: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === `${apiPath(id)}/preview-window` && url.searchParams.get("index") === "1") nextRequests.push(url.href);
  });
  await openProject(page, name);
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await expect.poll(async () => Number(await page.getByRole("slider", { name: "时间线播放头" }).getAttribute("aria-valuenow"))).toBeGreaterThan(2.5);
  expect(nextRequests).toHaveLength(1);
  expect(new URL(nextRequests[0]).searchParams.get("editorTitles")).toBe("1");
  await page.getByRole("button", { name: "暂停", exact: true }).click();
});

test("live audio does not go silent while the visual decoder buffers", async ({ page, request }) => {
  const { name } = await createProject(request);
  await openProject(page, name);
  const meter = page.getByTestId("live-audio-meter");
  await expect(meter).toHaveAttribute("data-ready", "true");
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await expect.poll(async () => Number(await meter.getAttribute("data-rms"))).toBeGreaterThan(.02);
  // Native sound can start while the composed MP4 is still being prepared.
  // Wait for the decoder this test is going to stall, rather than assuming
  // that audible playback means a video element is already mounted.
  const result = await page.locator("video.player__video").evaluate(async (video: HTMLVideoElement) => {
    const original = video.play;
    let held = true;
    video.play = function () { return held ? Promise.resolve() : original.call(this); };
    video.pause();
    video.dispatchEvent(new Event("waiting"));
    let silent = 0, longestSilent = 0;
    const samples: number[] = [];
    try {
      for (let i = 0; i < 35; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const rms = Number(document.querySelector<HTMLOutputElement>('[data-testid="live-audio-meter"]')!.dataset.rms);
        samples.push(rms);
        silent = rms < .01 ? silent + 1 : 0;
        longestSilent = Math.max(longestSilent, silent);
      }
    } finally { held = false; video.play = original; await video.play(); }
    return { longestSilentMs: longestSilent * 20, samples: samples.length, audible: samples.filter(x => x > .01).length };
  });
  const evidence = test.info().outputPath("audio-buffer-continuity.json");
  writeFileSync(evidence, JSON.stringify(result));
  await test.info().attach("audio-buffer-continuity", { path: evidence, contentType: "application/json" });
  expect(result.longestSilentMs).toBeLessThanOrEqual(60);
  expect(result.audible / result.samples).toBeGreaterThan(.95);
  await page.getByRole("button", { name: "暂停", exact: true }).click();
  const paused = await meter.getAttribute("data-rms");
  await expect.poll(async () => Number(await meter.getAttribute("data-rms"))).toBeLessThan(.001);
  expect(paused).not.toBeNull();
});

for (const wallClockRate of [1, 1.25]) test(`live audio stays continuous when video frame callbacks are delayed${wallClockRate === 1 ? "" : " with wall-clock drift"}`, async ({ page, request }) => {
  const { name } = await createProject(request);
  await page.addInitScript(({ wallClockRate }) => {
    if (wallClockRate !== 1) {
      const nativeNow = performance.now.bind(performance), origin = nativeNow();
      Object.defineProperty(performance, "now", { value: () => origin + (nativeNow() - origin) * wallClockRate });
    }
    // The video clock still advances while costly frame presentation delays UI updates.
    HTMLVideoElement.prototype.requestVideoFrameCallback = () => 1;
    HTMLVideoElement.prototype.cancelVideoFrameCallback = () => {};
    const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime")!;
    const seeks: Array<{ at: number; from: number; to: number; video: number }> = [];
    (window as typeof window & { audioSeeks: typeof seeks }).audioSeeks = seeks;
    Object.defineProperty(HTMLMediaElement.prototype, "currentTime", { ...descriptor, set(value: number) {
      if (this instanceof HTMLAudioElement && !this.paused) seeks.push({at:performance.now(),from:this.currentTime,to:value,video:document.querySelector('video')?.currentTime || 0});
      descriptor.set!.call(this, value);
    } });
  }, { wallClockRate });
  await openProject(page, name);
  const meter = page.getByTestId("live-audio-meter");
  await expect(meter).toHaveAttribute("data-ready", "true");
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await expect.poll(async () => Number(await meter.getAttribute("data-rms"))).toBeGreaterThan(.02);
  const result = await page.evaluate(async () => {
    const seeks = (window as typeof window & { audioSeeks: number[] }).audioSeeks;
    seeks.length = 0;
    const levels: number[] = [];
    for (let i = 0; i < 64; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      levels.push(Number(document.querySelector<HTMLOutputElement>('[data-testid="live-audio-meter"]')?.dataset.rms));
    }
    return { seeks: seeks.length, details: [...seeks], audible: levels.filter(level => level > .01).length, samples: levels.length };
  });
  await test.info().attach("audio-continuity", { body: JSON.stringify(result), contentType: "application/json" });
  expect(result.seeks).toBeLessThanOrEqual(1);
  expect(result.audible / result.samples).toBeGreaterThan(.85);
  await page.getByRole("button", { name: "暂停", exact: true }).click();
});

for (const prepared of [true, false]) {
  test(`live audio gain is audible before release and saves as one undo without restarting playback (${prepared ? "prepared" : "window handoff"})`, async ({ page, request }) => {
    if (prepared) {
      test.setTimeout(90_000); // Two real preparations; interaction limits stay unchanged.
      // This case explicitly selects continuous playback, beyond the default
      // 15s background-work budget. Its existing 30s readiness limit remains.
      await page.addInitScript(() => localStorage.setItem("cutvoke.preview-budget.v1", JSON.stringify({wallSeconds:120})));
    }
    const { id, name } = await createProject(request);
    // A single real 30s tone leaves room to inspect a replacement preparation
    // without accidentally crossing a clip boundary or reaching transport end.
    const media = test.info().outputPath("gain-tone.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "color=red:s=160x90:r=15:d=30",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "2", "-c:a", "aac", "-shortest", media], { timeout: 30_000 });
    const uploaded = await request.post("/api/v1/assets?name=gain-tone.mp4", { headers: { "Content-Type": "application/octet-stream" }, data: readFileSync(media) });
    expect(uploaded.ok()).toBeTruthy();
    const asset = await uploaded.json();
    for (const clipId of ["color-0", "color-1", "color-2"]) await apply(request, id, "clip.remove", { clipId });
    await apply(request, id, "clip.insert", { trackId: "v1", clipId: "color-0", sourcePath: asset.path,
      timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 30, den: 1 } });
    const jobs: string[] = [], keepalives: string[] = [];
    page.on("response", async response => {
      if (response.request().method() === "POST" && response.url().endsWith(`/projects/${id}/preview-jobs`) && response.ok()) jobs.push((await response.json()).jobId);
      if (response.url().endsWith("/keepalive") && response.ok()) keepalives.push(response.url());
    });
    if (!prepared) await page.route(`**/projects/${id}/preview-jobs`, route => route.fulfill({ status: 404, json: {} }));
    await page.addInitScript(observeBoundary => {
      const voices: HTMLAudioElement[] = [];
      const frames: Array<{ source: string; identity: string; rgba: number[] }> = [];
      let observeLoaded: ((event: Event, sample: (typeof frames)[number]) => void) | undefined;
      (window as typeof window & { gainVoices: typeof voices }).gainVoices = voices;
      (window as typeof window & { gainFrames: typeof frames }).gainFrames = frames;
      document.addEventListener("loadeddata", event => {
        const video = event.target;
        if (!(video instanceof HTMLVideoElement) || !video.matches(".player__video")) return;
        const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d")!; context.drawImage(video, 0, 0, 1, 1, 0, 0, 1, 1);
        const sample = { source: video.dataset.previewSource || "", identity: video.dataset.previewIdentity || "",
          rgba: [...context.getImageData(0, 0, 1, 1).data] };
        frames.push(sample);
        observeLoaded?.(event, sample);
      }, true);
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        if (this instanceof HTMLAudioElement && !voices.includes(this)) voices.push(this);
        return play.call(this);
      };
      if (observeBoundary) {
        // Console records are retained only by the existing failure trace.
        // This probe is best-effort and never participates in acceptance.
        type Activation = {
          node: HTMLVideoElement; source: string; identity: string; currentSrc: string;
          generation: number; loaded: boolean; submitted: boolean;
        };
        let generation = 0, active: Activation | undefined;
        let pending: number | undefined, deadline: number | undefined;
        let observer: MutationObserver | undefined, observed: Element | null = null;
        let stopped = false;
        let animationSupported = false;
        const events = ["loadstart", "emptied", "loadedmetadata"];
        const emit = (record: object) => console.debug("[gain-boundary] " + JSON.stringify(record));
        const safe = (fn: () => void) => {
          try { fn(); } catch { finish("probe-unavailable"); }
        };
        const cancel = () => {
          const id = pending;
          pending = undefined;
          if (id !== undefined) active?.node.cancelVideoFrameCallback(id);
        };
        const finish = (outcome: string) => {
          if (stopped) return;
          stopped = true;
          observeLoaded = undefined;
          events.forEach(event => document.removeEventListener(event, onMedia, true));
          window.removeEventListener("pagehide", onPageHide);
          observer?.disconnect();
          if (deadline !== undefined) window.clearTimeout(deadline);
          try { cancel(); } catch { /* A detached decoder needs no further observation. */ }
          try { emit({ stage: "terminal", outcome, generations: generation, animationSupported }); }
          catch { /* Trace output must never affect the test. */ }
        };
        const pixel = (image: HTMLVideoElement | HTMLCanvasElement, width: number, height: number) => {
          if (!(width && height)) return null;
          try {
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 1;
            const context = canvas.getContext("2d");
            if (!context) return null;
            context.drawImage(image, 0, 0, 1, 1, 0, 0, 1, 1);
            return [...context.getImageData(0, 0, 1, 1).data];
          } catch { return null; }
        };
        const record = (stage: string, a: Activation, rgba: number[] | null, metadata?: VideoFrameCallbackMetadata) => {
          const hold = a.node.closest(".player__canvas-frame")?.querySelector<HTMLCanvasElement>(".player__continuity-frame");
          emit({
            stage, generation: a.generation, at: performance.now(), window: 1,
            readyState: a.node.readyState, seeking: a.node.seeking, paused: a.node.paused,
            currentTime: a.node.currentTime, mediaTime: metadata?.mediaTime ?? null,
            presentedFrames: metadata?.presentedFrames ?? null, rgba,
            sameDecoderSource: a.node.currentSrc === a.currentSrc && a.node.src === a.currentSrc,
            videoShown: a.node.style.visibility === "visible",
            hold: hold ? { visible: hold.style.visibility === "visible",
              sameIdentity: hold.dataset.previewIdentity === a.identity,
              rgba: pixel(hold, hold.width, hold.height) } : null,
          });
          if (a.loaded && a.submitted) finish("paired");
        };
        const matches = (a: Activation) =>
          observed?.querySelector("video.player__video") === a.node &&
          !a.node.hidden && a.node.dataset.previewSource === a.source &&
          a.node.dataset.previewIdentity === a.identity && a.node.currentSrc === a.currentSrc &&
          a.node.src === a.currentSrc;
        const follow = (invalidate = false) => {
          if (stopped || (!invalidate && active && matches(active))) return;
          cancel();
          active = undefined;
          const node = observed?.querySelector<HTMLVideoElement>("video.player__video");
          const source = node?.dataset.previewSource, identity = node?.dataset.previewIdentity;
          if (!node || node.hidden || !source || !identity || !node.currentSrc || node.src !== node.currentSrc ||
              new URL(source, location.href).searchParams.get("index") !== "1") return;
          if (generation >= 4) { finish("generation-limit"); return; }
          const a: Activation = { node, source, identity, currentSrc: node.currentSrc,
            generation: ++generation, loaded: false, submitted: false };
          active = a;
          if (typeof node.requestVideoFrameCallback !== "function") return;
          animationSupported = true;
          pending = node.requestVideoFrameCallback((_, metadata) => safe(() => {
            if (stopped || active !== a) return;
            pending = undefined;
            if (!matches(a)) { follow(); return; }
            a.submitted = true;
            record("first-matching-callback-after-registration", a, pixel(node, node.videoWidth, node.videoHeight), metadata);
          }));
        };
        function onMedia(event: Event, sample?: (typeof frames)[number]) {
          safe(() => {
            const node = event.target;
            if (stopped || !(node instanceof HTMLVideoElement) || !node.matches("video.player__video")) return;
            const surface = node.closest(".player__canvas-frame");
            if (!surface) return;
            const moved = observed !== surface;
            if (moved) {
              observer?.disconnect();
              observed = surface;
              observer?.observe(surface, { subtree: true, childList: true, attributes: true,
                attributeOldValue: true, attributeFilter: ["class", "hidden", "src", "data-preview-source", "data-preview-identity"] });
            }
            follow(moved || (node === active?.node && (event.type === "loadstart" || event.type === "emptied")));
            const a = active;
            if (event.type !== "loadeddata" || !a || a.node !== node || !matches(a) ||
                a.loaded || sample?.source !== a.source || sample.identity !== a.identity) return;
            a.loaded = true;
            record("loadeddata", a, sample.rgba);
            if (!animationSupported) finish("frame-callback-unavailable");
          });
        }
        function onPageHide() { finish("pagehide"); }
        safe(() => {
          observer = new MutationObserver(records => safe(() => {
            const tracked = active?.node;
            follow(records.some(r => r.target === tracked && r.attributeName !== null &&
              r.oldValue !== tracked?.getAttribute(r.attributeName)));
          }));
          events.forEach(event => document.addEventListener(event, onMedia, true));
          observeLoaded = onMedia;
          window.addEventListener("pagehide", onPageHide);
          // A diagnostic lifetime only: never awaited and no effect on the test limit.
          deadline = window.setTimeout(() => finish("probe-deadline"), 30_000);
        });
      }
    }, !prepared);
    await openProject(page, name);
    const video = page.locator("video.player__video"), ruler = page.getByRole("slider", { name: "时间线播放头", exact: true });
    await expect(video).toHaveAttribute(prepared ? "src" : "data-preview-source", prepared ? /preview-jobs\/[^/]+\/media/ : /index=0/, { timeout: prepared ? 30_000 : 10_000 });
    await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThan(1);
    await page.locator('[data-clip-id="color-0"]').click();
    const meter = page.getByTestId("live-audio-meter"), volume = page.getByRole("slider", { name: "片段音量" });
    await expect(meter).toHaveAttribute("data-ready", "true");
    const baseline = (await readProject(request, id)).revision;
    const source = await video.getAttribute("src"), identity = await video.getAttribute("data-preview-identity");
    const lease = prepared ? source!.replace(/\/media$/, "/keepalive") : "";
    const leases = keepalives.filter(url => url.endsWith(lease)).length;
    await page.getByRole("button", { name: "播放", exact: true }).click();
    await expect.poll(async () => Number(await meter.getAttribute("data-rms"))).toBeGreaterThan(.02);
    const audioBefore = await page.evaluate(() => {
      const w = window as typeof window & { gainVoices: HTMLAudioElement[]; gainVoice?: HTMLAudioElement; gainPauses: number };
      w.gainVoice = w.gainVoices.find(voice => !voice.paused)!; w.gainPauses = 0;
      w.gainVoice.addEventListener("pause", () => w.gainPauses++);
      return { source: w.gainVoice.src, time: w.gainVoice.currentTime };
    });
    // Playback/focus can scroll the inspector after its initial layout. Model
    // that ordering explicitly and measure the actual hit target just before
    // dragging, rather than using pre-playback coordinates.
    await volume.scrollIntoViewIfNeeded();
    const beforeScroll = await volume.boundingBox();
    expect(beforeScroll).toBeTruthy();
    await page.locator('.zone-right__scroll').evaluate(element => { element.scrollTop += 24; });
    await expect.poll(async () => (await volume.boundingBox())?.y).not.toBe(beforeScroll!.y);
    await volume.hover();
    const box = await volume.boundingBox();
    expect(box).toBeTruthy();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box!.x + 1, box!.y + box!.height / 2, { steps: 3 });
    await expect(volume).toHaveValue('0');
    await expect.poll(async () => Number(await meter.getAttribute("data-rms"))).toBeLessThan(.001);
    if (prepared) await page.waitForTimeout(600); // Held gain must not auto-save.
    else {
      await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeGreaterThan(2.2);
      // Capture the decoded boundary frame, not whichever window happens to
      // be current when a loaded runner completes the next automation call.
      await expect.poll(() => page.evaluate(() => (window as typeof window & {
        gainFrames: Array<{ source: string }> }).gainFrames.some(frame => new URL(frame.source, location.href).searchParams.get("index") === "1"))).toBe(true);
      const boundary = await page.evaluate(() => (window as typeof window & {
        gainFrames: Array<{ source: string; identity: string; rgba: number[] }> }).gainFrames.find(frame => new URL(frame.source, location.href).searchParams.get("index") === "1")!);
      expect(boundary.identity).toBe(identity);
      expect(boundary.rgba.every((value, index) => Math.abs(value - [253, 0, 0, 255][index]) <= 4)).toBe(true);
      expect(await video.getAttribute("src")).not.toBe(source); // Real window handoff is required.
    }
    expect((await readProject(request, id)).revision).toBe(baseline);
    await page.mouse.up();
    await expect.poll(async () => seconds((await readProject(request, id)).sequence.tracks[0].clips[0].volume!)).toBe(0);
    if (prepared) {
      await expect.poll(() => jobs.length).toBeGreaterThan(1);
      await expect.poll(async () => (await (await request.get(`/api/v1/preview-jobs/${jobs.at(-1)}`)).json()).state, { timeout: 30_000 }).toBe("completed");
      expect(await video.getAttribute("src")).toBe(source); // Preserve the original strict assertion.
      await expect.poll(() => keepalives.filter(url => url.endsWith(lease)).length).toBeGreaterThan(leases);
    }
    expect(await video.getAttribute("data-preview-identity")).toBe(identity);
    const audioAfter = await page.evaluate(() => {
      const w = window as typeof window & { gainVoices: HTMLAudioElement[]; gainVoice: HTMLAudioElement; gainPauses: number };
      return { sameVoice: w.gainVoices.length === 1 && w.gainVoices[0] === w.gainVoice, source: w.gainVoice.src,
        time: w.gainVoice.currentTime, paused: w.gainVoice.paused, pauses: w.gainPauses };
    });
    expect(audioAfter.sameVoice).toBe(true); expect(audioAfter.source).toBe(audioBefore.source);
    expect(audioAfter.time).toBeGreaterThan(audioBefore.time); expect(audioAfter.paused).toBe(false); expect(audioAfter.pauses).toBe(0);
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await expect.poll(async () => Number(await meter.getAttribute("data-rms"))).toBeGreaterThan(.02);
    await expect.poll(async () => seconds((await readProject(request, id)).sequence.tracks[0].clips[0].volume!)).toBe(1);
    await page.getByRole("button", { name: "暂停", exact: true }).click();
  });
}



test("live audio preserves independent pitch and refreshes prepared audio when pitch settings change", async ({ page, request }) => {
  test.setTimeout(90_000);
  const { id, name } = await createProject(request);
  await apply(request, id, "clip.audio", { clipId: "color-0", pitch: 2 });
  await apply(request, id, "clip.speed", { clipId: "color-0", speed: 2, preservePitch: true });
  await page.addInitScript(() => {
    const analysers: AnalyserNode[] = [];
    (window as typeof window & { testAudioAnalysers: AnalyserNode[] }).testAudioAnalysers = analysers;
    const create = AudioContext.prototype.createAnalyser;
    AudioContext.prototype.createAnalyser = function () {
      const analyser = create.call(this);
      analysers.push(analyser);
      return analyser;
    };
  });
  let preparedRequests = 0;
  page.on("request", outgoing => {
    if (outgoing.url().endsWith(`/projects/${id}/interactive-audio`) && outgoing.postDataJSON().clipId === "color-0") preparedRequests++;
  });
  await openProject(page, name);
  const meter = page.getByTestId("live-audio-meter");
  const frequency = () => page.evaluate(() => {
    const analyser = (window as typeof window & { testAudioAnalysers: AnalyserNode[] }).testAudioAnalysers.at(-1);
    if (!analyser) return 0;
    analyser.fftSize = 8192;
    const values = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(values);
    let strongest = -Infinity, bin = 0;
    for (let index = 1; index < values.length; index++) if (values[index] > strongest) {
      strongest = values[index]; bin = index;
    }
    return bin * analyser.context.sampleRate / analyser.fftSize;
  });
  const listen = async (expected: number) => {
    await expect(meter).toHaveAttribute("data-ready", "true");
    await page.getByRole("button", { name: "播放", exact: true }).click();
    await expect.poll(frequency).toBeGreaterThan(expected - 35);
    await expect.poll(frequency).toBeLessThan(expected + 35);
    await expect.poll(() => page.locator("video.player__video").evaluate(video => (video as HTMLVideoElement).muted)).toBe(true);
    await page.getByRole("button", { name: "暂停", exact: true }).click();
    await page.locator(".timeline-ruler").press("Home");
  };
  await expect.poll(() => preparedRequests).toBeGreaterThan(0);
  await listen(880); // 440 Hz source: 2x independent pitch, speed pitch preserved.
  let previousRequests = preparedRequests;
  await apply(request, id, "clip.speed", { clipId: "color-0", speed: 2, preservePitch: false });
  await expect.poll(() => preparedRequests, { timeout: 15_000 }).toBeGreaterThan(previousRequests);
  await listen(1760); // Turning off pitch preservation adds the 2x speed shift.
  previousRequests = preparedRequests;
  await apply(request, id, "clip.audio", { clipId: "color-0", pitch: 1.5 });
  await expect.poll(() => preparedRequests, { timeout: 15_000 }).toBeGreaterThan(previousRequests);
  await listen(1320);
});

test("live audio sidechain projects keep the complete server mix audible", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "clip.insert", {
    trackId: "duck-music", createTrackKind: "audio", clipId: "duck-target", sourcePath: bgmFixture,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 5, den: 1 },
  });
  await apply(request, id, "effect.add", {
    clipId: "duck-target", effectId: "cutvoke.fx.sidechainDuck", params: { keyClipIds: ["color-0"] },
  });
  let isolatedAudioRequests = 0;
  page.on("request", outgoing => {
    if (outgoing.url().endsWith(`/projects/${id}/interactive-audio`)) isolatedAudioRequests++;
  });
  await openProject(page, name);
  const meter = page.getByTestId("live-audio-meter"), video = page.locator("video.player__video");
  await expect(meter).toHaveAttribute("data-ready", "false");
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime), { timeout: 30_000 }).toBeGreaterThan(.25);
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).muted)).toBe(false);
  await expect(meter).toHaveAttribute("data-ready", "false");
  expect(isolatedAudioRequests).toBe(0);
  await page.getByRole("button", { name: "暂停", exact: true }).click();
});

test("live image and sticker picking respects transparent pixels and composition matches export renderer", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await apply(request, id, "track.add", { trackId: "image", kind: "video" });
  await apply(request, id, "clip.insert", { trackId: "image", clipId: "live-image", sourcePath: imageFixture,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 5, den: 1 } });
  await apply(request, id, "effect.add", { clipId: "live-image", effectId: "cutvoke.transform", params: { position: { x: -20, y: 0 }, scale: .5 } });
  await apply(request, id, "track.add", { trackId: "sticker", kind: "video", role: "sticker" });
  await apply(request, id, "clip.insert", { trackId: "sticker", clipId: "live-sticker", role: "sticker", sourcePath: imageFixture,
    timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 5, den: 1 } });
  await apply(request, id, "effect.update", { clipId: "live-sticker", effectId: "cutvoke.transform", params: { position: { x: 100, y: 30 }, scale: .4 } });
  await openProject(page, name);
  const canvas = page.locator("canvas.player__interactive-scene");
  await expect(canvas).toHaveAttribute("data-ready", "true");
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: box!.width * 60 / 160, y: box!.height / 2 } });
  await expect(page.locator('[data-clip-id="live-image"]')).toHaveAttribute("aria-pressed", "true");
  await canvas.click({ position: { x: box!.width * 118 / 160, y: box!.height * 48 / 90 } });
  await expect(page.locator('[data-clip-id="live-sticker"]')).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("spinbutton", { name: "水平位置 X（像素）" }).fill("110");
  await expect.poll(async () => (await readProject(request, id)).sequence.tracks.flatMap(t => t.clips).find(c => c.id === "live-sticker")!.effects[0].params?.position).toEqual({ x: 110, y: 30 });
  const reference = await request.post(`${apiPath(id)}/interactive-frame`, { data: { t: 0, maximum: 1920 } });
  expect(reference.ok(), await reference.text()).toBeTruthy();
  const encoded = (await reference.body()).toString("base64");
  const difference = await canvas.evaluate(async (element, encoded) => {
    const native = element as HTMLCanvasElement;
    const image = new Image(); image.src = `data:image/png;base64,${encoded}`; await image.decode();
    const reference = document.createElement("canvas"); reference.width = native.width; reference.height = native.height;
    const context = reference.getContext("2d")!; context.drawImage(image, 0, 0, native.width, native.height);
    const a = native.getContext("2d")!.getImageData(0, 0, native.width, native.height).data;
    const b = context.getImageData(0, 0, native.width, native.height).data;
    let delta = 0; for (let i = 0; i < a.length; i++) if (i % 4 < 3) delta += Math.abs(a[i] - b[i]);
    return delta / (native.width * native.height * 3);
  }, encoded);
  expect(difference).toBeLessThan(8);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(page.getByRole("spinbutton", { name: "水平位置 X（像素）" })).toHaveValue("100");
  await page.screenshot({ path: "../../.artifacts/live-image-sticker-composition.png" });
});

test("forward audio left-handle trim after a split preserves source out at 1x and 2x", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  const media = test.info().outputPath("left-trim.wav");
  mkdirSync(dirname(media), { recursive: true });
  execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", "-f", "lavfi",
    "-i", "sine=frequency=440:sample_rate=48000:duration=6", "-c:a", "pcm_s16le", media], { timeout: 10_000 });
  const uploaded = await request.post("/api/v1/assets?name=left-trim.wav", {
    headers: { "Content-Type": "application/octet-stream" }, data: readFileSync(media),
  });
  expect(uploaded.ok(), await uploaded.text()).toBeTruthy();
  const asset = await uploaded.json();
  for (const speed of [1, 2]) {
    const trackId = `audio-lane-${speed}`;
    const clipId = `audio-${speed}`;
    await apply(request, id, "track.add", { trackId, kind: "audio" });
    await apply(request, id, "clip.insert", { trackId, clipId, sourcePath: asset.path,
      timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 6, den: 1 } });
    if (speed === 2) await apply(request, id, "clip.speed", { clipId, speed });
    await apply(request, id, "clip.split", { clipId, at: { num: 6, den: 5 * speed } });
  }
  await openProject(page, name);
  const zoom = page.locator(".timeline__zoom-val");
  for (let level = 0; level < 7 && await zoom.textContent() !== "80px/s"; level += 1) {
    const scale = Number((await zoom.textContent())!.split("px")[0]);
    await page.locator(`.timeline__zoom button[aria-label='${scale < 80 ? "放大" : "缩小"}']`).click();
  }
  await expect(zoom).toHaveText("80px/s");
  for (const speed of [1, 2]) {
    const selector = page.locator(`[data-clip-id="audio-${speed}_r"]`);
    const handle = selector.locator(".clip-block__drag--l");
    await handle.scrollIntoViewIfNeeded();
    const clipBox = (await selector.boundingBox())!;
    const handleBox = (await handle.boundingBox())!;
    expect(clipBox).toBeTruthy();
    expect(handleBox).toBeTruthy();
    const read = async () => {
      const clip = (await readProject(request, id)).sequence.tracks.find(t => t.id === `audio-lane-${speed}`)!
        .clips.find(c => c.id === `audio-${speed}_r`)!;
      const sourceStart = (clip as typeof clip & { sourceStart: typeof clip.timelineStart }).sourceStart;
      return [seconds(clip.timelineStart), seconds(clip.timelineEnd), seconds(sourceStart)];
    };
    const before = [1.2 / speed, 6 / speed, 1.2];
    const after = [2.4 / speed, 6 / speed, 2.4];
    const showsStart = (start: number) => expect(selector).toHaveAttribute("aria-label", new RegExp(`开始于 ${start.toFixed(3)} 秒`));
    expect(await read()).toEqual(before);
    await showsStart(before[0]);
    const gestureRevision = (await readProject(request, id)).revision;
    const x = handleBox.x + handleBox.width / 2, y = handleBox.y + handleBox.height / 2;
    const destination = x + clipBox.width / 4;
    const scroller = (await page.locator(".timeline__scroller").boundingBox())!;
    expect(destination).toBeLessThan(scroller.x + scroller.width);
    await page.mouse.move(x, y);
    await page.mouse.down();
    try {
      await page.mouse.move(destination, y, { steps: 8 });
      await expect(page.getByTestId("clip-trim-readout")).toHaveAttribute("data-edge-frame", String(36 / speed));
      expect(await read()).toEqual(before);
      expect((await readProject(request, id)).revision).toBe(gestureRevision);
    } finally {
      await page.mouse.up();
    }
    await expect.poll(read).toEqual(after);
    await showsStart(after[0]);
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await expect.poll(read).toEqual(before);
    await showsStart(before[0]);
    await page.getByRole("button", { name: "重做", exact: true }).click();
    await expect.poll(read).toEqual(after);
    await showsStart(after[0]);
  }
});

test("a human can save one review marker at the captured playhead and undo it", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  const ruler = page.getByRole("slider", { name: "时间线播放头" });
  await ruler.press("Home");
  await ruler.press("ArrowRight");
  await expect.poll(async () => Number(await ruler.getAttribute("aria-valuenow"))).toBeCloseTo(1 / 15, 6);
  const trigger = page.getByRole("button", { name: "添加审片标记" });
  const dialog = page.getByRole("dialog", { name: "添加审片标记" });
  const input = dialog.getByLabel("标记备注");
  const save = dialog.getByRole("button", { name: "保存", exact: true });
  const cancel = dialog.getByRole("button", { name: "取消", exact: true });
  const before = await readProject(request, id);
  const markerRequests: unknown[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && new URL(req.url()).pathname === `${apiPath(id)}/commands`) {
      const body = req.postDataJSON();
      if (body.type === "marker.add") markerRequests.push(body);
    }
  });
  await trigger.click();
  await expect(input).toBeFocused();
  await input.fill("   ");
  await expect(save).toBeDisabled();
  await input.fill("Discard this note");
  await cancel.click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(input).toHaveValue("");
  await input.press("Escape");
  await expect(dialog).toBeHidden();
  expect((await readProject(request, id)).revision).toBe(before.revision);
  expect(markerRequests).toHaveLength(0);

  await trigger.click();
  await input.fill("Leave a little more time");
  const acquired = await request.post(`${apiPath(id)}/edit-lock`, { data: { owner: "marker-review-agent", ttlSeconds: 30 } });
  expect(acquired.ok(), await acquired.text()).toBeTruthy();
  const leaseId = (await acquired.json()).lease.leaseId;
  try {
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeDisabled();
    expect(markerRequests).toHaveLength(0);
    expect((await readProject(request, id)).revision).toBe(before.revision);
  } finally {
    const released = await request.post(`${apiPath(id)}/edit-lock/release`, { data: { leaseId } });
    expect(released.ok()).toBeTruthy();
  }

  await trigger.click();
  await input.fill("  Hold the next shot  ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(markerRequests).toHaveLength(1);
  expect(markerRequests[0]).toMatchObject({
    type: "marker.add", expectedRevision: before.revision,
    payload: { name: "Hold the next shot", time: { num: "1", den: "15" } },
  });
  const markers = async () => {
    const sequence = (await readProject(request, id)).sequence as Project["sequence"] & {
      markers: Array<{ name: string; time: Parameters<typeof seconds>[0] }>;
    };
    return sequence.markers.map(item => [item.name, seconds(item.time)]);
  };
  await expect.poll(markers).toEqual([["Hold the next shot", 1 / 15]]);
  await expect(page.locator(".timeline-ruler__marker")).toHaveCount(1);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(markers).toEqual([]);
  await expect(page.locator(".timeline-ruler__marker")).toHaveCount(0);
});

function reviewMarkerRoutes(id: string) {
  const project = apiPath(id);
  const commands = `${project}/commands`;
  const isProjectRead = (path: string) => path === project || path === `${project}/sync`;
  return { commands, isProjectRead, matches: (url: URL) => isProjectRead(url.pathname) || url.pathname === commands };
}

for (const blocked of ["post", "refresh"] as const) {
  test(`closing a review marker while its ${blocked} is pending does not resubmit`, async ({ page, request }) => {
    const { id, name } = await createProject(request);
    await openProject(page, name);
    const trigger = page.getByRole("button", { name: "添加审片标记" });
    const dialog = page.getByRole("dialog", { name: "添加审片标记" });
    const note = `Pending ${blocked}`;
    let markerPosts = 0;
    let withheld = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const paths = reviewMarkerRoutes(id);
    await page.route(paths.matches, async route => {
      const req = route.request();
      const markerPost = req.method() === "POST" && new URL(req.url()).pathname === paths.commands &&
        req.postDataJSON()?.type === "marker.add";
      if (markerPost) markerPosts++;
      if ((blocked === "post" && markerPost) ||
          (blocked === "refresh" && markerPosts > 0 && req.method() === "GET" && paths.isProjectRead(new URL(req.url()).pathname))) {
        withheld = true;
        await gate;
      }
      await route.continue();
    });
    try {
      await trigger.click();
      await dialog.getByLabel("标记备注").fill(note);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(() => withheld, { timeout: 10_000, message: `Expected to intercept marker ${blocked}` }).toBe(true);
      await expect(dialog.getByRole("status")).toHaveText("保存中…");
      const readNames = async () => {
        const current = await readProject(request, id);
        const markers = (current.sequence as Project["sequence"] & { markers: Array<{ name: string }> }).markers;
        return markers.map(item => item.name);
      };
      if (blocked === "post") expect(await readNames()).toEqual([]);
      else await expect.poll(readNames).toEqual([note]);
      if (blocked === "post") {
        await page.keyboard.press("Escape");
      } else {
        await dialog.getByRole("button", { name: "关闭", exact: true }).click();
      }
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeDisabled();
      await expect(page.getByRole("slider", { name: "时间线播放头" })).toBeFocused();
      expect(markerPosts).toBe(1);
    } finally {
      release();
    }

    await expect(trigger).toBeEnabled();
    const sequence = (await readProject(request, id)).sequence as Project["sequence"] & {
      markers: Array<{ name: string }>;
    };
    expect(sequence.markers.map(item => item.name)).toEqual([note]);
    expect(markerPosts).toBe(1);
    await expect(page.getByRole("button", { name: "撤销", exact: true })).toBeEnabled();
  });
}

test("a late review marker response does not roll a newer project revision backwards", async ({ page, request }) => {
  const { id, name } = await createProject(request);
  await openProject(page, name);
  const trigger = page.getByRole("button", { name: "添加审片标记" });
  const dialog = page.getByRole("dialog", { name: "添加审片标记" });
  let committed = false;
  let releaseReceipt!: () => void, releaseReads!: () => void;
  const holdReceipt = new Promise<void>(resolve => { releaseReceipt = resolve; });
  const holdReads = new Promise<void>(resolve => { releaseReads = resolve; });
  let blockReads = false;
  let markerPosts = 0;

  const paths = reviewMarkerRoutes(id);
  await page.route(paths.matches, async route => {
    const req = route.request();
    if (req.method() === "POST" && new URL(req.url()).pathname === paths.commands &&
        req.postDataJSON()?.type === "marker.add") {
      markerPosts++;
      const response = await route.fetch();
      committed = response.ok();
      await holdReceipt;
      await route.fulfill({ response });
    } else {
      if (blockReads && req.method() === "GET" && paths.isProjectRead(new URL(req.url()).pathname)) await holdReads;
      await route.continue();
    }
  });
  try {
    const before = await readProject(request, id);
    await trigger.click();
    await dialog.getByLabel("标记备注").fill("First pending");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(() => committed, { timeout: 10_000, message: "Expected a held, successful marker POST receipt" }).toBe(true);
    const first = await readProject(request, id);
    expect(first.revision).not.toBe(before.revision);
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    const newer = await apply(request, id, "marker.add", { name: "From another editor", time: { num: 1, den: 1 } });
    expect(newer.revision).not.toBe(first.revision);
    await expect(page.locator(".timeline-ruler__marker[title*='From another editor']")).toHaveCount(1);

    // Keep any receipt-driven refresh from repairing a stale revision and
    // masking the regression. The newer snapshot is already visible.
    blockReads = true;
    releaseReceipt();
    await expect(trigger).toBeEnabled();
    expect(markerPosts).toBe(1);
    await expect(page.locator(".timeline-ruler__marker")).toHaveCount(2);
  } finally {
    releaseReceipt();
    releaseReads();
  }
});
