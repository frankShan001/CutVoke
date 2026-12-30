import { test, expect, type Page, type APIRequestContext, type Route } from "@playwright/test";

// Real browser + local HTTP/SQLite server. Route gates delay transport only;
// they never supply synthetic command, lock or sync responses.
test.setTimeout(150_000);

type Rational = { num: string; den: string };
type Sequence = {
  id: string;
  captions: { id: string; text: string }[];
  tracks: { id: string; clips: { id: string; volume?: Rational }[] }[];
};
type Project = { revision: string; sequence: Sequence; sequences: Sequence[] };
type Command = { type: string; payload: Record<string, unknown>; expectedRevision: string; commandId: string };
type Reply = { revision?: string; error?: { code: string; committed: boolean } };
type Completed = { command: Command; status: number; body: Reply };

const captionId = "caption-one";
const agentId = "caption-collaboration-agent";
const root = (id: string) => "/api/v1/projects/" + id;
const revisionAfter = (revision: string, count = 1) => String(Number(revision) + count);
const time = (num: number) => ({ num, den: 1 });
let commandNumber = 0;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function readProject(request: APIRequestContext, id: string): Promise<Project> {
  const response = await request.get(root(id));
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function apply(request: APIRequestContext, id: string, type: string,
  payload: object, leaseId?: string, expectedRevision?: string) {
  const response = await request.post(root(id) + "/commands", { data: {
    type, payload, expectedRevision: expectedRevision ?? (await readProject(request, id)).revision,
    commandId: id + "-api-" + (++commandNumber),
    actor: leaseId ? { kind: "agent", id: agentId } : { kind: "human", id: "setup" },
    ...(leaseId ? { editLeaseId: leaseId } : {}),
  } });
  const body = await response.json();
  expect(response.status(), JSON.stringify(body)).toBe(200);
  return body as Reply;
}

// A small generated WAV keeps the regression independent of visual render cost,
// installed third-party assets or a network media library.
function toneWav() {
  const samples = 48_000 * 5, bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + samples * 2, 4);
  bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(48_000, 24); bytes.writeUInt32LE(96_000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++)
    bytes.writeInt16LE(Math.round(3000 * Math.sin(2 * Math.PI * 440 * i / 48_000)), 44 + i * 2);
  return bytes;
}

async function seed(request: APIRequestContext, page: Page, label: string, twoSequences = false) {
  const id = "caption-collaboration-" + label + "-" + Date.now();
  const created = await request.post("/api/v1/projects", {
    data: { projectId: id, name: id, width: 160, height: 90, fps: 15 },
  });
  expect(created.status()).toBe(201);
  const a = (await readProject(request, id)).sequence.id, b = "seq-B";
  const tone = await request.post("/api/v1/assets?name=synthetic-tone.wav&projectId=" + id, {
    data: toneWav(), headers: { "Content-Type": "application/octet-stream" },
  });
  expect(tone.ok(), await tone.text()).toBeTruthy();
  const sourcePath = (await tone.json()).path;
  const items = twoSequences ? [[a, "Alpha"], [b, "Beta"]] : [[a, "Original"]];
  for (const [sequence, text] of items) {
    if (sequence === b) await apply(request, id, "sequence.add", { sequenceId: b });
    const trackId = "a-" + sequence, clipId = "clip-" + sequence;
    await apply(request, id, "track.add", { trackId, kind: "audio" });
    await apply(request, id, "clip.insert", {
      trackId, clipId, sourcePath, timelineStart: time(0), timelineEnd: time(5),
    });
    // Caption IDs are unique within a sequence, not across sequences.
    await apply(request, id, "caption.add", {
      captionId, text, start: time(1), end: time(3),
    });
  }
  if (twoSequences) await apply(request, id, "sequence.switch", { sequenceId: a });

  const baseline = await readProject(request, id);
  expect(baseline.revision).toBe(twoSequences ? "8" : "3");
  expect(baseline.sequence.id).toBe(a);
  if (twoSequences) expect(captions(baseline)).toEqual({ [a]: "Alpha", [b]: "Beta" });

  await page.goto("/");
  await page.getByRole("button", { name: "打开工程 " + id }).click();
  await expect(page.getByRole("heading", { name: "时间线" })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "字幕" }).click();
  await page.getByRole("button", { name: "选择字幕 " + captionId, exact: true }).click();
  const input = page.getByRole("textbox", { name: "编辑字幕文字" });
  const recovery = page.getByRole("textbox", { name: "未保存的字幕草稿" });
  await expect(input).toHaveValue(twoSequences ? "Alpha" : "Original");
  await expect(input).toBeEnabled();
  await input.click();
  await input.press("End");
  return { id, a, b, baseline, input, recovery };
}

function captions(project: Project) {
  return Object.fromEntries(project.sequences.map(sequence => [sequence.id, sequence.captions.find(c => c.id === captionId)?.text]));
}
function snapshot(project: Project) {
  const clip = project.sequence.tracks[0].clips[0];
  return { revision: project.revision, text: project.sequence.captions[0].text,
    volume: clip.volume ? Number(clip.volume.num) / Number(clip.volume.den) : 1 };
}

async function expectFocusedCaret(page: Page, value: string) {
  const input = page.getByRole("textbox", { name: "编辑字幕文字" });
  await expect(input).toHaveValue(value);
  await expect(input).toBeFocused();
  await expect.poll(() => input.evaluate((element: HTMLTextAreaElement) =>
    [element.selectionStart, element.selectionEnd])).toEqual([value.length, value.length]);
}

async function trackCommands(page: Page, id: string, intercept: (route: Route, command: Command) => Promise<boolean>) {
  const requests: Command[] = [], completed: Completed[] = [];
  const endpoint = root(id) + "/commands";
  page.on("response", async response => {
    if (response.request().method() !== "POST" || !response.url().endsWith(endpoint)) return;
    const command = response.request().postDataJSON() as Command;
    const body = await response.json();
    completed.push({ command, status: response.status(), body });
  });
  await page.route("**" + endpoint, async route => {
    const command = route.request().postDataJSON() as Command;
    requests.push(command);
    if (!await intercept(route, command)) await route.continue();
  });
  return { requests, completed };
}

function expectCommand(result: Completed, type: string, expected: string, status: number, revision?: string) {
  expect(result.command.type).toBe(type);
  expect(result.command.expectedRevision).toBe(expected);
  expect(result.status).toBe(status);
  if (revision) expect(result.body.revision).toBe(revision);
  if (status === 409) expect(result.body.error).toMatchObject({ code: "REVISION_CONFLICT", committed: false });
}

// Create a real short global lease between browser lock polls. Hold subsequent
// GETs until a real release succeeds, never falsify lock state in the browser.
async function shortLease(page: Page, request: APIRequestContext, id: string) {
  let paused: ReturnType<typeof gate> | undefined;
  await page.route("**" + root(id) + "/edit-lock", async route => {
    if (paused && route.request().method() === "GET") await paused.promise;
    await route.continue();
  });
  const resume = () => { paused?.release(); paused = undefined; };
  return {
    resume,
    async run(type: string, payload: object, revision: string) {
      const poll = await page.waitForResponse(r =>
        r.url().endsWith(root(id) + "/edit-lock") && r.request().method() === "GET", { timeout: 10_000 });
      expect(poll.ok()).toBeTruthy();
      expect((await poll.json()).locked).toBe(false);
      paused = gate();
      let leaseId: string | undefined;
      try {
        const acquire = await request.post(root(id) + "/edit-lock", { data: { owner: agentId, ttlSeconds: 120 } });
        expect(acquire.ok()).toBeTruthy();
        const lock = await acquire.json();
        expect(lock.locked).toBe(true);
        leaseId = lock.lease.leaseId;
        const result = await apply(request, id, type, payload, leaseId, revision);
        expect(result.revision).toBe(revisionAfter(revision));
      } finally {
        try {
          if (leaseId) {
            const release = await request.post(root(id) + "/edit-lock/release", { data: { leaseId } });
            expect(release.ok()).toBeTruthy();
            expect((await release.json()).released).toBe(true);
          }
        } finally { resume(); }
      }
    },
  };
}

for (const sameCaption of [false, true]) {
  test(`short unobserved Agent lease: ${sameCaption ? "same caption preserves authority and the local draft" : "disjoint audio edit permits one guarded caption retry"}`, async ({ page, request }) => {
    const { id, a, baseline, input, recovery } = await seed(request, page, sameCaption ? "same" : "disjoint");
    const arrived = gate(), held = gate();
    const log = await trackCommands(page, id, async (_route, command) => {
      if (command.type === "caption.update" && command.payload.text === "Original human" && command.expectedRevision === baseline.revision) {
        arrived.release();
        await held.promise;
      }
      return false;
    });
    const lease = await shortLease(page, request, id);
    try {
      await page.keyboard.insertText(" human");
      await expect(input).toHaveValue("Original human");
      await arrived.promise;
      await expectFocusedCaret(page, "Original human");
      expect(log.requests).toHaveLength(1);

      await lease.run(sameCaption ? "caption.update" : "clip.audio",
        sameCaption ? { captionId, text: "Agent version" } : { clipId: "clip-" + a, volume: .5 },
        baseline.revision);
      const afterAgent = await readProject(request, id);
      expect(afterAgent.revision).toBe("4");
      expect(snapshot(afterAgent)).toEqual({ revision: "4", text: sameCaption ? "Agent version" : "Original", volume: sameCaption ? 1 : .5 });
      // The client did not observe the lock; stale command may now reach the real backend.
      await expect(input).toBeEnabled();
      await expectFocusedCaret(page, "Original human");
      await expect(page.locator(".agent-edit-lock")).toHaveCount(0);
      held.release();
      await expect.poll(() => log.completed.length, { timeout: 12_000 }).toBeGreaterThanOrEqual(1);
      expectCommand(log.completed[0], "caption.update", "3", 409);

      if (!sameCaption) {
        await expect.poll(async () => snapshot(await readProject(request, id)), { timeout: 15_000 })
          .toEqual({ revision: "5", text: "Original human", volume: .5 });
        await expect.poll(() => log.completed.length).toBe(2);
        expectCommand(log.completed[1], "caption.update", "4", 200, "5");
        expect(log.requests).toHaveLength(2);
        await expectFocusedCaret(page, "Original human");
        await expect(recovery).toHaveCount(0);
      } else {
        await expect(recovery).toHaveValue("Original human");
        await expect(input).toHaveValue("Agent version");
        await expect(input).toBeDisabled();
        // Absence window exceeds the normal 400 ms save debounce.
        await page.waitForTimeout(1500);
        expect(log.requests).toHaveLength(1);
        expect(log.completed).toHaveLength(1);
        expect(snapshot(await readProject(request, id))).toEqual({ revision: "4", text: "Agent version", volume: 1 });

        // A disabled, previously focused editor must give the keyboard a
        // direct path to the preserved draft, then back to the fresh authority.
        await expect(recovery).toBeFocused();
        const recoveryGroup = page.getByRole("group", { name: "未保存的字幕草稿", exact: true });
        await expect(recoveryGroup).toContainText("草稿仅在本次会话中保留。如需使用，请先复制，再放弃草稿并编辑最新字幕。");
        const alert = recoveryGroup.locator("..").getByRole("alert");
        await expect(alert).toHaveText("字幕草稿未保存，请核对最新字幕。");
        await expect(alert.getByRole("textbox")).toHaveCount(0);
        await expect(alert.getByRole("button")).toHaveCount(0);
        await page.keyboard.press("ControlOrMeta+A");
        await expect.poll(() => recovery.evaluate((element: HTMLTextAreaElement) =>
          element.value.slice(element.selectionStart, element.selectionEnd))).toBe("Original human");
        const discard = page.getByRole("button", { name: "放弃本地草稿", exact: true });
        await page.keyboard.press("Tab");
        await expect(discard).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(input).toBeEnabled();
        await expect(input).toBeFocused();
        expect(log.requests).toHaveLength(1);
        expect(snapshot(await readProject(request, id))).toEqual({ revision: "4", text: "Agent version", volume: 1 });
        await page.keyboard.press("End");
        await page.keyboard.insertText(" revised");
        await expect.poll(async () => snapshot(await readProject(request, id)), { timeout: 15_000 })
          .toEqual({ revision: "5", text: "Agent version revised", volume: 1 });
        await expect.poll(() => log.completed.length).toBe(2);
        expectCommand(log.completed[1], "caption.update", "4", 200, "5");
        expect(log.requests).toHaveLength(2);
      }
    } finally { held.release(); lease.resume(); await page.unrouteAll({ behavior: "wait" }); }
  });
}

test("external sequence switch never overlays a duplicate caption ID from another sequence", async ({ page, request }) => {
  const { id, a, b, baseline, input, recovery } = await seed(request, page, "cross", true);
  const arrived = gate(), held = gate();
  const log = await trackCommands(page, id, async (_route, command) => {
    if (command.type === "caption.update" && command.payload.text === "Alpha human A" && command.expectedRevision === baseline.revision) {
      arrived.release();
      await held.promise;
    }
    return false;
  });
  const lease = await shortLease(page, request, id);
  try {
    await page.keyboard.insertText(" human A");
    await expect(input).toHaveValue("Alpha human A");
    await arrived.promise;
    await expectFocusedCaret(page, "Alpha human A");
    await lease.run("sequence.switch", { sequenceId: b }, "8");
    expect((await readProject(request, id)).revision).toBe("9");
    await expect(page.locator('[data-track-id="a-seq-B"]').first()).toBeVisible({ timeout: 15_000 });
    await expect(input, "B must show its authoritative Beta, never A's pending overlay").toHaveValue("Beta");
    await expect(input).toBeEnabled();
    await expect(recovery).toHaveCount(0);
    await expect(page.locator(".agent-edit-lock")).toHaveCount(0);
    expect(captions(await readProject(request, id))).toEqual({ [a]: "Alpha", [b]: "Beta" });
    expect(log.completed).toHaveLength(0);

    await input.click();
    await input.press("End");
    await page.keyboard.insertText(" human B");
    held.release();
    await expect.poll(async () => captions(await readProject(request, id)), { timeout: 20_000 })
      .toEqual({ [a]: "Alpha", [b]: "Beta human B" });
    await expect.poll(() => log.completed.length).toBe(2);
    expectCommand(log.completed.find(p => p.command.payload.text === "Alpha human A")!, "caption.update", "8", 409);
    expectCommand(log.completed.find(p => p.command.payload.text === "Beta human B")!, "caption.update", "9", 200, "10");
    expect(log.requests).toHaveLength(2);
    await expectFocusedCaret(page, "Beta human B");

    await apply(request, id, "sequence.switch", { sequenceId: a }, undefined, "10");
    await expect(recovery).toHaveValue("Alpha human A", { timeout: 15_000 });
    await expect(input).toHaveValue("Alpha");
    await expect(input).toBeDisabled();
    expect((await readProject(request, id)).revision).toBe("11");
    expect(captions(await readProject(request, id))).toEqual({ [a]: "Alpha", [b]: "Beta human B" });

    // An intentional ordinary UI sequence switch still flushes the active draft
    // in its original sequence before the switch command.
    await page.getByRole("button", { name: "放弃本地草稿", exact: true }).click();
    await expect(input).toBeEnabled();
    await input.click();
    await input.press("End");
    await input.dispatchEvent("compositionstart");
    await page.keyboard.insertText(" fresh");
    await expect(input).toHaveValue("Alpha fresh");
    expect(captions(await readProject(request, id))).toEqual({ [a]: "Alpha", [b]: "Beta human B" });
    expect(log.requests).toHaveLength(2);
    const tools = page.locator(".cv-production-tools");
    await tools.getByText("画布与制作版本", { exact: true }).click();
    await tools.getByLabel("活动序列", { exact: true }).selectOption(b);
    await expect.poll(async () => (await readProject(request, id)).sequence.id, { timeout: 20_000 }).toBe(b);
    await expect.poll(() => log.completed.length).toBe(4);
    expectCommand(log.completed[2], "caption.update", "11", 200, "12");
    expect(log.completed[2].command.payload.text).toBe("Alpha fresh");
    expectCommand(log.completed[3], "sequence.switch", "12", 200, "13");
    expect(captions(await readProject(request, id))).toEqual({ [a]: "Alpha fresh", [b]: "Beta human B" });
  } finally { held.release(); lease.resume(); await page.unrouteAll({ behavior: "wait" }); }
});

test("old successful caption ACK waiter cannot release a replacement held composition", async ({ page, request }) => {
  const { id, a, b, baseline, input, recovery } = await seed(request, page, "waiter", true);
  const arrived = gate(), held = gate();
  let original: { status: number; body: Reply } | undefined;
  const log = await trackCommands(page, id, async (route, command) => {
    if (command.type === "caption.update" && command.payload.text === "Alpha human A" && command.expectedRevision === baseline.revision) {
      // Execute the genuine API request and delay only its actual 200 response.
      const response = await route.fetch();
      original = { status: response.status(), body: await response.json() };
      arrived.release();
      await held.promise;
      await route.fulfill({ response });
      return true;
    }
    return false;
  });
  const lease = await shortLease(page, request, id);
  try {
    await page.keyboard.insertText(" human A");
    await expect(input).toHaveValue("Alpha human A");
    await arrived.promise;
    expect(original).toMatchObject({ status: 200, body: { revision: "9" } });
    expect(captions(await readProject(request, id))).toEqual({ [a]: "Alpha human A", [b]: "Beta" });
    expect(log.completed).toHaveLength(0);

    // Real Ctrl+Enter twice creates waiters on the in-flight successful save.
    await input.press("Control+Enter");
    await input.press("Control+Enter");
    expect(log.requests).toHaveLength(1);

    await lease.run("sequence.switch", { sequenceId: b }, "9");
    await expect(page.locator('[data-track-id="a-seq-B"]').first()).toBeVisible({ timeout: 15_000 });
    await expect(input).toHaveValue("Beta");
    await expect(input).toBeEnabled();
    await lease.run("sequence.switch", { sequenceId: a }, "10");
    await expect(page.locator('[data-track-id="a-' + a + '"]').first()).toBeVisible({ timeout: 15_000 });
    await expect(recovery).toHaveValue("Alpha human A", { timeout: 15_000 });
    await expect(input).toHaveValue("Alpha human A");
    await expect(input).toBeDisabled();
    await page.getByRole("button", { name: "放弃本地草稿", exact: true }).click();
    await expect(input).toBeEnabled();
    await input.click();
    await input.press("End");

    // Simulated composition events test the browser contract, not a native IME.
    await input.dispatchEvent("compositionstart");
    await page.keyboard.insertText(" new preedit");
    await expectFocusedCaret(page, "Alpha human A new preedit");
    await page.waitForTimeout(1100);
    const beforeAck = await readProject(request, id);
    expect(beforeAck.revision).toBe("11");
    expect(captions(beforeAck)).toEqual({ [a]: "Alpha human A", [b]: "Beta" });
    expect(log.requests).toHaveLength(1);
    expect(log.completed).toHaveLength(0);

    const delivered = page.waitForResponse(r => r.url().endsWith(root(id) + "/commands") &&
      r.request().postDataJSON().payload.text === "Alpha human A");
    held.release();
    expect((await delivered).status()).toBe(200);
    // A stale waiter can release the replacement immediately. Preserve the
    // bounded 5.5 s absence observation with no user input/compositionend.
    await page.waitForTimeout(5500);
    expect(log.requests, "no new POST before compositionend").toHaveLength(1);
    expect(log.completed).toHaveLength(1);
    expectCommand(log.completed[0], "caption.update", "8", 200, "9");
    const afterAck = await readProject(request, id);
    expect(afterAck.revision).toBe("11");
    expect(captions(afterAck)).toEqual(captions(beforeAck));
    await expectFocusedCaret(page, "Alpha human A new preedit");

    await input.dispatchEvent("compositionend");
    await expect.poll(async () => captions(await readProject(request, id)), { timeout: 15_000 })
      .toEqual({ [a]: "Alpha human A new preedit", [b]: "Beta" });
    await expect.poll(() => log.completed.length).toBe(2);
    expect(log.requests).toHaveLength(2);
    expectCommand(log.completed[1], "caption.update", "11", 200, "12");
    expect(log.completed[1].command.payload.text).toBe("Alpha human A new preedit");
  } finally { held.release(); lease.resume(); await page.unrouteAll({ behavior: "wait" }); }
});

// Browser composition events here are synthetic, not a physical IME. The
// actual caption command POST, revision and persisted project are not mocked.
for (const chord of [
  { name: "Ctrl+Enter with isComposing", ctrlKey: true, metaKey: false, isComposing: true },
  { name: "Cmd+Enter with active composition only", ctrlKey: false, metaKey: true, isComposing: false },
]) {
  test(`caption save shortcut waits for compositionend (${chord.name})`, async ({ page, request }) => {
    const { id, baseline, input } = await seed(request, page, chord.ctrlKey ? "compose-ctrl" : "compose-meta");
    const log = await trackCommands(page, id, async () => false);
    const historyUrl = root(id) + "/events?since=0";
    const history = await (await request.get(historyUrl)).json();
    const clock = page.locator(".player-controls__time");
    const preedit = "Original 未选候选";
    const final = "最终字幕";
    const noPrematureSave = async (pausedAt: string) => {
      expect(log.requests, "no command POST before compositionend").toHaveLength(0);
      expect(log.completed).toHaveLength(0);
      const project = await readProject(request, id);
      expect(project.revision).toBe(baseline.revision);
      expect(project.sequence.captions).toEqual(baseline.sequence.captions);
      expect(await (await request.get(historyUrl)).json()).toEqual(history);
      await expectFocusedCaret(page, preedit);
      await expect(page.getByRole("dialog", { name: "快速应用" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "播放", exact: true })).toHaveAttribute("aria-pressed", "false");
      await expect(clock).toHaveText(pausedAt);
    };
    try {
      await input.dispatchEvent("compositionstart");
      await page.keyboard.insertText(" 未选候选");
      await expectFocusedCaret(page, preedit);
      // Observe beyond the normal 400ms debounce to prove that staging really
      // holds the preedit before delivering the explicit-save shortcut.
      await page.waitForTimeout(1100);
      const pausedAt = await clock.innerText();
      await noPrematureSave(pausedAt);
      const cancelled = await input.evaluate((element, options) => {
        const event = new KeyboardEvent("keydown", {
          key: "Enter", bubbles: true, cancelable: true,
          ctrlKey: options.ctrlKey, metaKey: options.metaKey, isComposing: options.isComposing,
        });
        element.dispatchEvent(event);
        return event.defaultPrevented;
      }, chord);
      await page.waitForTimeout(1100);
      // Check the actual POST/revision first so a red test identifies the
      // premature write even if the old handler also cancelled the key.
      await noPrematureSave(pausedAt);
      expect(cancelled, "composition keystroke must not be cancelled").toBe(false);

      await input.fill(final);
      await expect(input).toHaveValue(final);
      expect(log.requests).toHaveLength(0);
      await input.dispatchEvent("compositionend", { data: final });
      await expect.poll(async () => (await readProject(request, id)).sequence.captions[0].text)
        .toBe(final);
      await expect.poll(() => log.completed.length).toBe(1);
      expectCommand(log.completed[0], "caption.update", baseline.revision, 200, revisionAfter(baseline.revision));
      expect(log.completed[0].command.payload).toMatchObject({ captionId, text: final });
      await page.waitForTimeout(1100);
      expect(log.requests).toHaveLength(1);
      expect((await readProject(request, id)).revision).toBe(revisionAfter(baseline.revision));

      // Reopen the saved project, not just the transient interaction preview.
      await page.reload();
      await page.getByRole("button", { name: "打开工程 " + id }).click();
      await expect(page.getByRole("heading", { name: "时间线" })).toBeVisible({ timeout: 30_000 });
      await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "字幕" }).click();
      await page.getByRole("button", { name: "选择字幕 " + captionId, exact: true }).click();
      await expect(input).toHaveValue(final);
      expect(log.requests).toHaveLength(1);
    } finally { await page.unrouteAll({ behavior: "wait" }); }
  });
}

test("caption save shortcut outside composition still commits the intended text", async ({ page, request }) => {
  const { id, baseline, input } = await seed(request, page, "plain-enter");
  const log = await trackCommands(page, id, async () => false);
  try {
    await page.keyboard.insertText(" 普通修改");
    const cancelled = await input.evaluate(element => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter", ctrlKey: true, bubbles: true, cancelable: true, isComposing: false,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    });
    // Prevented only outside composition: proves the explicit shortcut, rather
    // than a later debounce alone, was still recognized in this focused field.
    expect(cancelled).toBe(true);
    await expect.poll(async () => (await readProject(request, id)).sequence.captions[0].text)
      .toBe("Original 普通修改");
    await expect.poll(() => log.completed.length).toBe(1);
    expectCommand(log.completed[0], "caption.update", baseline.revision, 200, revisionAfter(baseline.revision));
    expect(log.completed[0].command.payload).toMatchObject({ captionId, text: "Original 普通修改" });
    await expectFocusedCaret(page, "Original 普通修改");
    await page.waitForTimeout(1100);
    expect(log.requests).toHaveLength(1);
    await expect(page.getByRole("dialog", { name: "快速应用" })).toHaveCount(0);
  } finally { await page.unrouteAll({ behavior: "wait" }); }
});

test("caption save shortcut honors native composition flag even without a start event", async ({ page, request }) => {
  const { id, baseline, input } = await seed(request, page, "native-flag");
  const log = await trackCommands(page, id, async () => false);
  try {
    // At an event-order boundary the native event can advertise composition
    // before the component's compositionstart handler has run. With no staged
    // draft, assert keyboard handling directly (not an autosave timer policy).
    const cancelled = await input.evaluate(element => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter", ctrlKey: true, bubbles: true, cancelable: true, isComposing: true,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(cancelled).toBe(false);
    await expectFocusedCaret(page, "Original");
    expect(log.requests).toHaveLength(0);
    expect((await readProject(request, id)).revision).toBe(baseline.revision);
    await expect(page.getByRole("dialog", { name: "快速应用" })).toHaveCount(0);
  } finally { await page.unrouteAll({ behavior: "wait" }); }
});
