const { verifyNativeCaptionFonts } = require("./verify_native_caption_fonts.cjs");
const { scheduleStackCapture } = require("../../apps/desktop/qa-diagnostics.cjs");
const { verifyNativePreview } = require("./verify_native_preview.cjs");
const { verifyNativeTransition } = require("./verify_native_transition.cjs");
const { verifyNativeSpeedCurve } = require("./verify_native_speed_curve.cjs");
const { verifyUnixFrozenRecovery } = require("./verify_unix_frozen_recovery.cjs");
// Extract and run the exact Unix download, with a sandboxed visible renderer.
// Shares the established Windows GUI/MCP/import/preview/export acceptance flow.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const { createRequire } = require("node:module");
const net = require("node:net");
const crypto = require("node:crypto");
const root = path.resolve(__dirname, "../..");
const { _electron, expect } = createRequire(path.join(root, "apps/editor/package.json"))("@playwright/test");
const target = `${process.platform === "darwin" ? "macos" : "linux"}-${process.arch}`;
const out = path.join(root, ".artifacts/acceptance", target);
fs.mkdirSync(out, { recursive: true });
const report = { passed: false, platform: process.platform, scope: "Extracted native distribution; visible GUI driven automatically on a hosted runner. No human device, audio/GPU or quarantined Finder/Gatekeeper acceptance.", checks: {} };
const save = () => {
  fs.writeFileSync(path.join(out, "verification.json"), JSON.stringify(report, null, 2));
  const log = path.join(out, "用户 数据/profile/logs/engine.log");
  if (fs.existsSync(log)) fs.copyFileSync(log, path.join(out, "engine.log"));
};
report.checks = new Proxy(report.checks, { set(target, key, value) {
  target[key] = value; console.log(`${new Date().toISOString()} ${key}: ${JSON.stringify(value)}`); save(); return true;
} });
save();
function run(exe, args, env) { return execFileSync(exe, args, { env, encoding: "utf8", windowsHide: true, timeout: 120_000, maxBuffer: 10 * 1024 * 1024 }); }
function cleanEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(CUTVOKE_|PYTHON|VIRTUAL_ENV$|ELECTRON_RUN_AS_NODE$|__COMPAT_LAYER$|LD_|DYLD_|_PYI_|__PYVENV_LAUNCHER__)/i.test(key)) delete env[key];
  env.PATH = path.join(out, "empty-runtime-path");
  fs.mkdirSync(env.PATH, { recursive: true });
  env.CUTVOKE_HOME = path.join(out, "用户 数据");
  return env;
}
function exited(child, timeout = 30_000) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("Owned process did not exit")); }, timeout);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", code => { clearTimeout(timer); resolve(code); });
  });
}
async function mcp(config, env) {
  const child = spawn(config.command, config.args, { env: { ...env, ...config.env }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const stderr = fs.createWriteStream(path.join(out, "mcp.stderr.log"), { flags: "a" });
  child.stderr.pipe(stderr);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let serial = 0;
  async function rpc(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++serial, method, params }) + "\n");
    let timer;
    const line = await Promise.race([lines.next(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`MCP timeout: ${method}`)), 60_000); })]).finally(() => clearTimeout(timer));
    assert.ok(!line.done, "MCP closed unexpectedly");
    const response = JSON.parse(line.value);
    fs.appendFileSync(path.join(out, "mcp-transcript.jsonl"), JSON.stringify({ method, params, response }) + "\n");
    assert.equal(response.id, serial);
    assert.ok(!response.error, JSON.stringify(response));
    return response.result;
  }
  async function call(name, args) {
    const response = await rpc("tools/call", { name, arguments: args });
    assert.ok(!response.isError, JSON.stringify(response));
    return JSON.parse(response.content.find(x => x.type === "text").text);
  }
  return { rpc, call, close: async () => { child.stdin.end(); assert.equal(await exited(child), 0); } };
}
async function openCaptionDomain(page) {
  const show = page.getByRole("button", { name: "显示素材面板", exact: true });
  if (await show.isVisible()) await show.click();
  await page.getByRole("tablist", { name: "创作域" }).getByRole("tab", { name: "字幕", exact: true }).click();
}
// Collect one independent observation per layer on mismatch. This does not
// replace the original assertion, wait for a cache to expire, or retry writes.
async function diagnosePackagedReviewRevision({ api, reviewer, projectId, commandId, agentCaption,
  database, dataPath, backendPid, committed, observed }) {
  const route = "projects/" + projectId;
  const number = value => typeof value === "string" && /^\d+$/.test(value) ? Number(value) : null;
  const snapshot = project => ({
    revision: number(project?.revision),
    hasAgentCaption: Boolean((project?.sequence ?? project?.sequences?.find(
      sequence => sequence.id === project.activeSequenceId))?.captions?.some(caption => caption.id === agentCaption)),
  });
  const diagnostic = { receipt: number(committed.revision), firstHTTP: snapshot(observed) };
  const record = async (name, read) => {
    try { diagnostic[name] = await read(); }
    catch { diagnostic[name] = { observationFailed: true }; }
  };
  await Promise.all([
    record("mcp", async () => {
      const identity = await reviewer.call("runtime", {});
      const query = await reviewer.call("project_query", { projectId });
      return { ...snapshot(query.project), sameCatalog: path.normalize(identity.dataPath) === path.normalize(dataPath) };
    }),
    record("sync", async () => {
      const sync = await api(route + "/sync");
      return { ...snapshot(sync.project), rowRevision: number(sync.revision) };
    }),
    record("httpEvents", async () => {
      const { events } = await api(route + "/events?since=0");
      return { count: events.length, receiptRevision: number(events.find(e => e.commandId === commandId)?.revision) };
    }),
    record("sqlite", async () => JSON.parse(execFileSync(process.env.CUTVOKE_VERIFY_PYTHON, ["-c", String.raw`
import json, os, sqlite3, sys
from pathlib import Path
database, pid, project, command, caption = sys.argv[1:]
database = Path(database).resolve()
identity = database.stat()
files = {"sameInode": 0, "otherInode": 0}
try:
    for fd in Path(f"/proc/{int(pid)}/fd").iterdir():
        try:
            target = os.readlink(fd).removesuffix(" (deleted)")
            if target == str(database):
                opened = fd.stat()
                key = ("sameInode" if (opened.st_dev, opened.st_ino) ==
                       (identity.st_dev, identity.st_ino) else "otherInode")
                files[key] += 1
        except OSError:
            pass
except OSError:
    files = {"unavailable": True}
def number(value):
    return int(value) if value is not None and str(value).isdigit() else None
with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=2) as connection:
    connection.execute("PRAGMA query_only=ON")
    connection.execute("BEGIN")
    revision, project_json = connection.execute(
        "SELECT revision, project_json FROM cv2_projects WHERE project_id=?", (project,)).fetchone()
    document = json.loads(project_json)
    sequence = document.get("sequence") or next(
        s for s in document["sequences"] if s["id"] == document["activeSequenceId"]
    )
    matching = connection.execute(
        "SELECT payload_json FROM cv2_events WHERE project_id=? AND event_id=?",
        (project, "event_" + command,)).fetchone()
    event = json.loads(matching[0]) if matching else {}
print(json.dumps({
    "rowRevision": number(revision), "embeddedRevision": number(document.get("revision")),
    "hasAgentCaption": any(c.get("id") == caption for c in sequence.get("captions", [])),
    "receiptRevision": number(event.get("revision")), "backendDescriptors": files,
}))
`, database, String(backendPid), projectId, commandId, agentCaption], {
      encoding: "utf8", timeout: 5000, maxBuffer: 4096,
    }))),
  ]);
  report.checks.linuxPackagedLeaseRevisionMismatch = diagnostic;
}

async function verifyPackagedLeaseReview({ page, api, reviewer, projectId, database, dataPath, backendPid }) {
  const route = "projects/" + projectId;
  const current = () => api(route);
  const events = async () => (await api(route + "/events?since=0")).events;
  const owner = "portable-range-agent";
  const commandId = "portable-review-agent-caption";
  const agentCaption = "agent-review-caption";
  const agentText = "Agent 提交的审看字幕";
  const humanText = "人工接管后改写原字幕";
  const initial = await current();
  const seek = page.getByRole("slider", { name: "时间线播放头", exact: true });
  const player = page.locator(".player__play");
  const video = page.locator("video.player__video");
  await expect(video).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => video.evaluate(v => v.readyState), { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  const lease = (await reviewer.call("edit_lock", { projectId, action: "acquire", owner, ttlSeconds: 300 })).lease.leaseId;
  const committed = await reviewer.call("command_apply", { projectId, type: "caption.add", commandId,
    expectedRevision: initial.revision, editLeaseId: lease, actorId: owner,
    payload: { captionId: agentCaption, text: agentText, start: { num: 1, den: 1 }, end: { num: 5, den: 2 } } });
  const agentProject = await current();
  if (committed.revision !== agentProject.revision) {
    await diagnosePackagedReviewRevision({ api, reviewer, projectId, commandId, agentCaption,
      database, dataPath, backendPid, committed, observed: agentProject });
  }
  assert.equal(committed.revision, agentProject.revision);
  assert.notEqual(agentProject.revision, initial.revision);
  const agentEvents = await events();
  const notice = page.locator(".agent-edit-lock");
  await expect(notice).toContainText(owner, { timeout: 15_000 });
  const review = notice.getByRole("button", { name: "查看本次租约的修改", exact: true });
  await review.press("Space");
  const panel = notice.getByRole("region", { name: "查看本次租约的修改" });
  const range = panel.getByRole("button", { name: "播放 · 画面 · 0:01.000 – 0:02.500", exact: true });
  await expect(range).toBeEnabled();
  await expect(panel.getByRole("button", { name: /^播放 ·/ })).toHaveCount(1);

  // Arm before Enter so a slow driver cannot miss the playing interval.
  // A compositor callback from the active visible decoder is stronger
  // evidence than a pressed button or a changed clock on its own.
  const frameKey = "__cutvokePackagedReviewFrame";
  await page.evaluate(key => {
    const state = { seen: null, callback: 0, video: null, armed: true };
    function tick() {
      if (!state.armed || state.seen) return;
      const source = document.querySelector("video.player__video");
      if (source !== state.video) {
        state.video?.cancelVideoFrameCallback(state.callback);
        state.callback = 0;
        state.video = source;
      }
      if (source && !state.callback) {
        state.callback = source.requestVideoFrameCallback((_now, metadata) => {
          state.callback = 0;
          const playing = document.querySelector(".player__play")?.getAttribute("aria-pressed") === "true";
          if (source === document.querySelector("video.player__video") && playing
              && !source.paused && !source.seeking && source.readyState >= 2
              && metadata.mediaTime >= 1 && metadata.mediaTime < 2.5) {
            state.seen = { mediaTime: metadata.mediaTime, presentedFrames: metadata.presentedFrames };
          }
        });
      }
      state.raf = requestAnimationFrame(tick);
    }
    state.stop = () => {
      state.armed = false;
      cancelAnimationFrame(state.raf);
      state.video?.cancelVideoFrameCallback(state.callback);
    };
    window[key] = state; tick();
  }, frameKey);
  let playingFrame;
  try {
    await range.press("Enter");
    await expect.poll(() => page.evaluate(key => window[key]?.seen ?? null, frameKey),
      { timeout: 15_000 }).not.toBeNull();
    playingFrame = await page.evaluate(key => window[key].seen, frameKey);
    assert.ok(playingFrame.presentedFrames > 0, JSON.stringify(playingFrame));
    await expect.poll(async () => Number(await seek.getAttribute("aria-valuenow"))).toBe(2.5);
    await expect(player).toHaveAttribute("aria-pressed", "false");
    await expect(range).toBeEnabled();
  } finally {
    await page.evaluate(key => { window[key]?.stop(); delete window[key]; }, frameKey);
  }
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(review).toBeFocused();
  assert.deepEqual(await current(), agentProject, "review and audition cannot change project");
  assert.deepEqual(await events(), agentEvents, "review and audition cannot append project events");
  assert.equal((await api(route + "/edit-lock")).lease.leaseId, lease);

  await notice.getByRole("button", { name: "接管编辑", exact: true }).click();
  await notice.getByRole("button", { name: "确认接管", exact: true }).click();
  await expect(notice).toHaveCount(0, { timeout: 15_000 });
  assert.equal((await api(route + "/edit-lock")).locked, false);
  assert.deepEqual(await current(), agentProject, "takeover itself must preserve the Agent edit");
  const stale = await reviewer.rpc("tools/call", { name: "command_apply", arguments: {
    projectId, type: "caption.update", commandId: "portable-review-stale-edit",
    actorId: owner, editLeaseId: lease, expectedRevision: agentProject.revision,
    payload: { captionId: agentCaption, text: "过期的 Agent 操作" },
  } });
  const rejection = JSON.parse(stale.content.find(item => item.type === "text").text);
  assert.equal(stale.isError, true, JSON.stringify(rejection));
  assert.equal(rejection.error.code, "EDIT_LEASE_INVALID");
  assert.equal(rejection.error.committed, false);
  assert.deepEqual(await current(), agentProject);

  await openCaptionDomain(page);
  await page.getByRole("button", { name: "选择字幕 caption", exact: true }).click();
  const textbox = page.getByRole("textbox", { name: "编辑字幕文字", exact: true });
  await textbox.fill(humanText);
  await textbox.press("Control+Enter");
  await expect.poll(async () => (await current()).sequence.captions.find(c => c.id === "caption")?.text).toBe(humanText);
  const afterHuman = await current();
  const sequence = structuredClone(agentProject.sequence);
  sequence.captions.find(c => c.id === "caption").text = humanText;
  assert.deepEqual(afterHuman.sequence, sequence, "only the distinct human caption may change");
  const audit = (await events()).slice(agentEvents.length);
  assert.deepEqual(audit.map(e => [e.type, e.actor.kind, e.actor.id]),
    [["edit.lease.takenOver", "human", "web-editor"], ["project.changed", "human", "ui"]]);
  assert.equal(audit[1].previousRevision, agentProject.revision);
  assert.equal(audit[1].revision, afterHuman.revision);
  assert.deepEqual(audit[1].changedEntities, [{ type: "caption", id: "caption", change: "updated" }]);
  assert.deepEqual(agentEvents.filter(e => e.commandId === commandId).map(e => e.actor), [{ kind: "mcp", id: owner }]);
  return { afterHuman, agentCaption, agentText, humanText, playingFrame, stopSeconds: 2.5, staleLease: rejection.error.code };
}

async function verifyPackagedColdNativeSeek({ page, api, origin, ffmpeg, out, env }) {
  const projectId = "native-cold-seek-" + crypto.randomUUID().slice(0, 8);
  const project = "projects/" + projectId;
  const time = num => ({ num, den: 1 });
  await api("projects", { projectId, name: projectId, width: 160, height: 90, fps: 30 });
  async function insert(clipId, filter, start) {
    const source = path.join(out, projectId + "-" + clipId + ".mp4");
    run(ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", filter,
      "-t", "8", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", source], env);
    const upload = await fetch(origin + "/api/v1/assets?" + new URLSearchParams({ projectId, name: path.basename(source) }), {
      method: "POST", headers: { "Content-Type": "application/octet-stream" },
      body: fs.readFileSync(source), signal: AbortSignal.timeout(30_000),
    });
    const asset = await upload.json();
    assert.ok(upload.ok, JSON.stringify(asset));
    await api(project + "/commands", { type: "clip.insert", commandId: crypto.randomUUID(),
      expectedRevision: (await api(project)).revision, payload: {
        trackId: "video", ...(start === 0 ? { createTrackKind: "video" } : {}), clipId, assetId: asset.assetId,
        timelineStart: time(start), timelineEnd: time(start + 8),
      } });
  }
  await insert("a", "color=red:s=160x90:r=30", 0);
  await insert("b", "color=lime:s=160x90:r=30,drawbox=c=blue:t=fill:enable='gte(t,1)'", 8);
  const before = await api(project);
  const coldPath = before.sequence.tracks.flatMap(track => track.clips).find(clip => clip.id === "b")?.assetRef.sourcePath;
  assert.ok(coldPath, "Cold source must be backed by the persisted project asset");
  const ruler = page.getByRole("slider", { name: "时间线播放头", exact: true });
  const scene = page.locator(".player__interactive-scene");
  let coldRequests = 0, trustedReleases = 0;
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const matchesCold = url => url.origin === origin && url.pathname === "/api/v1/" + project + "/source-media"
    && url.searchParams.get("path") === coldPath;
  const holdCold = async route => {
    coldRequests++;
    await hold;
    return route.fallback();
  };
  await page.route(matchesCold, holdCold);
  const color = async () => {
    if (!(await scene.isVisible()) || await scene.getAttribute("data-ready") !== "true") return null;
    return scene.evaluate(canvas => {
      if (!canvas.width || !canvas.height) return null;
      const [r, g, b, a] = canvas.getContext("2d").getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
      if (a < 250) return null;
      return [["red", r, g, b], ["green", g, r, b], ["blue", b, r, g]]
        .find(([, primary, minorA, minorB]) => primary > 180 && minorA < 65 && minorB < 65)?.[0] ?? null;
    });
  };
  async function seek(seconds) {
    const { x, y, scale } = await ruler.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      for (const label of element.querySelectorAll(".timeline-ruler__label")) {
        const time = Number(label.textContent), left = Number.parseFloat(label.parentElement.style.left);
        if (time > 0 && left > 0) return { x: bounds.left, y: bounds.top + bounds.height / 2, scale: left / time };
      }
      throw new Error("Cannot measure visible ruler scale");
    });
    await page.mouse.click(x + seconds * scale, y);
    await expect.poll(async () => Math.abs(Number(await ruler.getAttribute("aria-valuenow")) - seconds),
      { timeout: 5_000 }).toBeLessThan(0.12);
  }
  try {
    await page.reload();
    await page.getByRole("button", { name: `打开工程 ${projectId}`, exact: true }).click();
    await expect.poll(color, { timeout: 20_000 }).toBe("red");
    await page.getByRole("button", { name: "适应工程", exact: true }).click();
    assert.equal(coldRequests, 0, "The second source must not already be present when the scrub starts");
    await page.evaluate(() => {
      window.__packagedColdSeekReleases = 0;
      const record = event => {
        if (event.isTrusted) ++window.__packagedColdSeekReleases;
      };
      window.__packagedColdSeekStop = () => window.removeEventListener("pointerup", record, true);
      window.addEventListener("pointerup", record, true);
    });
    await seek(8.2);
    await expect.poll(() => coldRequests, { timeout: 10_000 }).toBeGreaterThan(0);
    await seek(9.5);
    trustedReleases = await page.evaluate(() => window.__packagedColdSeekReleases);
    assert.equal(trustedReleases, 2);
    assert.notEqual(await color(), "blue", "Target paint cannot precede release of the cold source bytes");
    release();
    await expect.poll(color, { timeout: 15_000 }).toBe("blue");
    await seek(8.2);
    await expect.poll(color, { timeout: 5000 }).toBe("green");
    await seek(9.5);
    await expect.poll(color, { timeout: 5000 }).toBe("blue");
    const start = Number(await ruler.getAttribute("aria-valuenow"));
    const transport = page.locator(".player__play");
    await page.getByRole("button", { name: "播放", exact: true }).click();
    const playing = async () => ({
      time: Number(await ruler.getAttribute("aria-valuenow")),
      pressed: await transport.getAttribute("aria-pressed"),
      color: await color(),
    });
    let continued;
    await expect.poll(async () => {
      continued = await playing();
      return continued.pressed === "true" && continued.color === "blue"
        && continued.time > start + 0.20 && continued.time < 15.75;
    }, { timeout: 4_000 }).toBe(true);
    await page.getByRole("button", { name: "暂停", exact: true }).click();
    await expect(transport).toHaveAttribute("aria-pressed", "false");
    assert.deepEqual(await api(project), before, "Preview must not edit the disposable project");
    return { initial: "red", coldTargetSeconds: 9.5, coldFrame: "blue", warmFrames: ["green", "blue"],
      playbackFromSeconds: start, playbackObservedSeconds: continued.time, playbackFrame: continued.color, coldRequests, trustedReleases };
  } finally {
    release();
    await page.unroute(matchesCold, holdCold);
    if (!page.isClosed()) await page.evaluate(() => {
      window.__packagedColdSeekStop?.();
      delete window.__packagedColdSeekStop;
      delete window.__packagedColdSeekReleases;
    });
  }
}

async function main() {
  assert.ok(["darwin", "linux"].includes(process.platform));
  const download = JSON.parse(fs.readFileSync(path.join(root, "dist/portable/download-info.json")));
  report.download = download;
  assert.equal(download.commit, execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), "Archive provenance must match the checked-out source");
  const zip = path.join(root, "dist/portable", download.filename);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(zip)).digest("hex"), download.sha256);
  const extracted = path.join(out, "中文 空格路径");
  if (process.platform === "darwin") {
    fs.mkdirSync(extracted, { recursive: true });
    run("/usr/bin/ditto", ["-x", "-k", zip, extracted]);
  } else {
    // Never let an earlier extraction supply members missing from this tarball.
    // Exclusive mkdir rejects any existing path, including a symlink.
    assert.ok(fs.lstatSync(out).isDirectory(), "Acceptance output must be a real directory");
    fs.mkdirSync(extracted);
    run("/usr/bin/tar", ["-xzf", zip, "-C", extracted]);
  }
  const folder = path.join(extracted, download.filename.replace(/\.(zip|tar\.gz)$/, ""));
  const resources = process.platform === "darwin" ? path.join(folder, "CutVoke.app/Contents/Resources") : path.join(folder, "resources");
  const executable = process.platform === "darwin" ? path.join(folder, "CutVoke.app/Contents/MacOS/CutVoke") : path.join(folder, "cutvoke");
  const data = path.join(out, "用户 数据");
  const profile = path.join(data, "profile");
  const engine = path.join(resources, "engine/cutvoke-engine");
  const bin = path.join(resources, "engine/_internal/bin");
  const ffmpeg = path.join(bin, "ffmpeg"), ffprobe = path.join(bin, "ffprobe");
  const env = cleanEnvironment();
  for (const [name, hash] of Object.entries(JSON.parse(fs.readFileSync(path.join(folder, "file-manifest.json"))))) {
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(folder, name))).digest("hex"), hash, name);
  }
  report.checks.extractedZipIntegrity = true;
  if (target === "linux-x64") {
    for (const directory of [folder, resources]) {
      assert.ok(fs.lstatSync(directory).isDirectory(), "Extracted engine must be inside the real archive directories");
    }
    report.checks.linuxFrozenEngineInventory = JSON.parse(run(process.env.CUTVOKE_VERIFY_PYTHON, [
      path.join(root, "tools/verify/verify_unix_frozen_engine_inventory.py"),
      path.join(root, ".artifacts/build/desktop-engine/cutvoke-engine"),
      path.join(resources, "engine"),
    ], env));
  }
  const signingTeam = process.env.CUTVOKE_VERIFY_MAC_TEAM;
  run(process.env.CUTVOKE_VERIFY_PYTHON, [path.join(root, "tools/verify/verify_unix_runtime.py"), folder, path.join(root, "dist/portable/native-runtime.json")],
    signingTeam ? { ...env, CUTVOKE_VERIFY_MAC_TEAM: signingTeam } : env);
  report.nativeRuntime = JSON.parse(fs.readFileSync(path.join(root, "dist/portable/native-runtime.json")));
  assert.ok(report.nativeRuntime.passed);
  report.cutvokePublisherSignature = Boolean(process.platform === "darwin" && signingTeam);
  if (report.cutvokePublisherSignature) {
    assert.equal(download.signingTeamId, signingTeam);
    assert.equal(download.signature, "Developer ID Application; notarized and stapled");
    report.checks.developerIDStapleAndDistributionPolicy = true;
  }
  const doctor = JSON.parse(run(engine, ["doctor", "--json"], env));
  assert.equal(doctor.ok, true, JSON.stringify(doctor));
  assert.equal(doctor.optionalDependencies.asr, false);
  assert.equal(doctor.optionalDependencies.person, false);
  if (target === "linux-x64") {
    assert.equal(doctor.runtime.pythonExecutable, fs.realpathSync(engine));
    assert.equal(doctor.ffmpeg, fs.realpathSync(ffmpeg));
    assert.equal(doctor.ffprobe, fs.realpathSync(ffprobe));
  } else {
    assert.ok(doctor.ffmpeg.startsWith(bin));
  }
  report.doctor = doctor;
  fs.writeFileSync(path.join(out, "ffmpeg-version.txt"), run(ffmpeg, ["-version"], env));
  report.checks.noSystemPythonNodeOrFFmpegRequired = true;
  const media = path.join(out, "中文 素材.mp4");
  run(ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-y", media], env);
  const occupied = net.createServer(socket => socket.end("unrelated occupied port"));
  await new Promise((resolve, reject) => { occupied.once("error", reject); occupied.listen(8787, "127.0.0.1", resolve); });
  let electronApp, origin, runtime, page, stackIdentity;
  const captureStack = () => electronApp.evaluate((_electron, identity) =>
    globalThis.__cutvokeQAStack?.capture(identity) ?? false, stackIdentity);
  async function launch() {
    electronApp = await _electron.launch({ executablePath: executable, cwd: out,
      env: { ...env, CUTVOKE_DESKTOP_QA: "1", CUTVOKE_DESKTOP_QA_SHOW: "1" }, chromiumSandbox: true, timeout: 120_000 });
    page = await electronApp.firstWindow();
    page.on("console", message => fs.appendFileSync(path.join(out, "renderer.log"), `${message.type()}: ${message.text()}\n`));
    page.on("pageerror", error => fs.appendFileSync(path.join(out, "renderer-errors.log"), error.stack + "\n"));
    await page.getByTestId("language-select").waitFor({ timeout: 120_000 });
    origin = new URL(page.url()).origin;
    runtime = await (await fetch(origin + "/api/v1/runtime")).json();
    stackIdentity = await electronApp.evaluate(() => globalThis.__cutvokeQAStack?.identity() ?? null);
    if (stackIdentity?.pid !== runtime.processId) stackIdentity = null;
    assert.equal(path.normalize(runtime.dataPath), path.join(data, "data/projects.sqlite"));
    assert.equal(path.normalize(runtime.pythonExecutable), engine);
    assert.notEqual(new URL(origin).port, "8787");
    const native = await electronApp.evaluate(({ BrowserWindow, app }) => {
      const win = BrowserWindow.getAllWindows()[0];
      return { sandboxDisabled: app.commandLine.hasSwitch("no-sandbox"), sandbox: win.webContents.getLastWebPreferences().sandbox, visible: win.isVisible(), offscreen: win.webContents.isOffscreen(), handle: win.getNativeWindowHandle().toString("hex"), bounds: win.getBounds() };
    });
    assert.ok(native.visible && !native.offscreen && native.handle);
    assert.ok(native.sandbox && !native.sandboxDisabled, JSON.stringify(native));
    report.nativeWindow = native;
  }
  async function api(route, body) {
    const response = await fetch(origin + "/api/v1/" + route, { ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(120_000) });
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value)); return value;
  }
  async function close() {
    const stoppedPid = runtime.processId, previousOrigin = origin;
    // This closes the real window and exercises the product's owned-backend shutdown.
    const closed = electronApp.waitForEvent("close", { timeout: 30_000 });
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await closed;
    electronApp = null;
    await assert.rejects(fetch(previousOrigin + "/api/v1/runtime", { signal: AbortSignal.timeout(2000) }));
    assert.throws(() => process.kill(stoppedPid, 0));
  }
  try {
    await launch();
    report.checks.visibleGUIAndHealthyFrozenBackend = true;
    const presets = await api("presets");
    assert.equal(presets.qualifiedCount, 192);
    assert.equal(presets.resourcePack.offlineAvailable, true, JSON.stringify(presets.resourcePack));
    assert.deepEqual(presets.resourcePack.missingFiles, []);
    assert.deepEqual(presets.resourcePack.invalidFiles, []);
    const stickers = await api("stickers");
    assert.equal(stickers.stickers.filter(item => item.qualified).length, 612);
    report.builtinResources = { qualifiedPresets: 192, qualifiedStickers: 612,
      resourceCount: presets.resourcePack.resourceCount, version: presets.resourcePack.version, offlineAvailable: true };
    report.checks.builtinResourcesQualifiedAndOffline = true;
    // Block outbound browser traffic and record requests during the entire edit.
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (["127.0.0.1", "localhost"].includes(url.hostname) || url.protocol === "data:") return route.continue();
      (report.blockedExternalRequests ||= []).push(url.origin); return route.abort();
    });
    // Fresh profiles follow the runner's system language. Choose Chinese via
    // the visible setup control before using localized accessibility names.
    await page.locator("dialog.cache-settings").getByRole("combobox").selectOption("zh-CN");
    const setup = page.getByRole("dialog", { name: "欢迎使用 CutVoke" });
    await expect(setup).toBeVisible();
    await setup.getByRole("button", { name: "保存并开始使用", exact: true }).click();
    await expect(setup).not.toBeVisible();
    assert.equal((await page.evaluate(() => window.cutvokeDesktop.settings())).setupComplete, true);
    report.checks.firstRunSettingsSavedThroughGUI = true;
    const locales = ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-BR", "ru", "ar"];
    for (const locale of locales) {
      await page.getByTestId("language-select").selectOption(locale);
      await expect.poll(() => page.locator("html").getAttribute("lang")).toBe(locale);
      await expect.poll(() => page.evaluate(() => window.cutvokeDesktop.getLanguageState().locale)).toBe(locale);
    }
    report.checks.elevenInterfaceLanguages = locales;
    await page.getByTestId("language-select").selectOption("en");
    await page.screenshot({ path: path.join(out, "01-english-first-launch.png") });
    await page.getByTestId("language-select").selectOption("zh-CN");
    const projectId = "native-acceptance";
    await page.getByLabel("新工程名称", { exact: true }).fill(projectId);
    await page.getByRole("button", { name: "创建工程", exact: true }).click();
    await page.getByRole("heading", { name: "时间线", exact: true }).waitFor();
    const showMedia = page.getByRole("button", { name: "显示素材面板", exact: true });
    if (await showMedia.isVisible()) await showMedia.click();
    await expect(page.locator("#creative-domain-content").getByRole("button", { name: "导入素材", exact: true })).toBeEnabled();
    // Electron owns the native OS picker; CDP's browser filechooser interception
    // is not reliable there. Drive the same file input and real upload handler.
    await page.locator('input[type="file"][accept="video/*,audio/*,image/*"][multiple]').setInputFiles(media);
    let asset;
    await expect.poll(async () => {
      asset = (await api(`assets?projectId=${encodeURIComponent(projectId)}`)).assets.find(x => x.name === path.basename(media));
      return Boolean(asset?.available);
    }, { timeout: 30_000 }).toBe(true);
    const directory = await api(`projects/${projectId}/directory`);
    assert.equal(directory.storageKind, "directory");
    assert.equal(directory.projectId, projectId);
    assert.ok(fs.existsSync(directory.entryPath));
    const projectEntry = JSON.parse(fs.readFileSync(directory.entryPath, "utf8"));
    assert.equal(projectEntry.version, 2);
    assert.equal(projectEntry.database, "project-v2.sqlite");
    assert.ok(fs.existsSync(path.join(directory.directory, projectEntry.database)));
    const relativeMedia = path.relative(fs.realpathSync(directory.mediaDirectory), fs.realpathSync(asset.path));
    assert.ok(relativeMedia && !relativeMedia.startsWith("..") && !path.isAbsolute(relativeMedia),
      `Imported media must belong to this project: ${asset.path}`);
    assert.equal((await api("assets")).assets.some(x => x.assetId === asset.assetId), false);
    report.projectDirectory = directory;
    const uploaded = await fetch(origin + `/api/v1/assets/${asset.assetId}/media?projectId=${encodeURIComponent(projectId)}`);
    assert.ok(uploaded.ok);
    assert.deepEqual(Buffer.from(await uploaded.arrayBuffer()), fs.readFileSync(media));
    const desktopInfo = await page.evaluate(() => window.cutvokeDesktop.info());
    assert.equal(desktopInfo.storage.portable, false);
    assert.equal(path.normalize(desktopInfo.storage.fontCache), path.join(data, "data/font-cache"));
    const config = JSON.parse(fs.readFileSync(path.join(profile, "mcp-config.json"))).mcpServers.cutvoke;
    const client = await mcp(config, env);
    try {
      await client.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "native-distribution-acceptance", version: "1" } });
      const identity = await client.call("runtime", {});
      assert.equal(identity.dataPath, runtime.dataPath);
      const listed = await client.call("media_list", { projectId, query: asset.name, limit: 50 });
      const sharedAsset = listed.assets.find(x => x.assetId === asset.assetId);
      assert.ok(sharedAsset?.available, "MCP must see the GUI asset in this project's ledger");
      assert.equal(fs.realpathSync(sharedAsset.path), fs.realpathSync(asset.path));
      const imported = await client.call("media_import", { projectId, paths: [media] });
      assert.equal(imported.assets.length, 1);
      // GUI uploads have independent IDs; MCP imports deduplicate by content.
      const repeated = await client.call("media_import", { projectId, paths: [media] });
      assert.equal(repeated.assets[0].assetId, imported.assets[0].assetId);
      const mcpRelative = path.relative(fs.realpathSync(directory.mediaDirectory), fs.realpathSync(imported.assets[0].path));
      assert.ok(mcpRelative && !mcpRelative.startsWith("..") && !path.isAbsolute(mcpRelative));
      assert.deepEqual(fs.readFileSync(imported.assets[0].path), fs.readFileSync(media));
      const project = await api(`projects/${projectId}`);
      const lease = (await client.call("edit_lock", { projectId, action: "acquire", owner: "portable-qa" })).lease.leaseId;
      await client.call("command_apply", { projectId, type: "edit.batch", expectedRevision: project.revision,
        editLeaseId: lease, commandId: "portable-first-edit", payload: { commands: [
          { type: "clip.insert", payload: { trackId: "video", createTrackKind: "video", clipId: "shot", assetId: asset.assetId,
            timelineStart: { num: 0, den: 1 }, timelineEnd: { num: 3, den: 1 } } },
          { type: "caption.add", payload: { captionId: "caption", text: "实际发行包验收 / Offline edit", start: { num: 0, den: 1 }, end: { num: 3, den: 1 } } },
        ] } });
      await client.call("edit_lock", { projectId, action: "release", leaseId: lease });
    } finally { await client.close(); }
    report.checks.guiMediaImportAndSharedStdioMCP = true;
    await page.reload();
    await page.getByRole("button", { name: `打开工程 ${projectId}`, exact: true }).click();
    await page.getByRole("heading", { name: "时间线", exact: true }).waitFor();
    try {
      report.previewObserverDiagnostics = [];
      report.previewPlayback = await verifyNativePreview(page, expect, {
        traceSeekWrites: target === "macos-x64",
        onDiagnostic: diagnostic => report.previewObserverDiagnostics.push(diagnostic),
      });
    } catch (error) {
      report.previewVideos = await page.locator("video").evaluateAll(videos => videos.map(v => ({
        className: v.className, hidden: v.hidden, visibility: getComputedStyle(v).visibility,
        currentTime: v.currentTime, paused: v.paused, readyState: v.readyState,
        error: v.error?.message, src: v.currentSrc,
      })));
      report.previewPlayhead = await page.getByRole("slider", { name: "时间线播放头" }).getAttribute("aria-valuenow");
      await page.screenshot({ path: path.join(out, "preview-failure.png") }).catch(() => {});
      save(); throw error;
    }
    report.checks.actualPreviewPlayback = true;
    await page.screenshot({ path: path.join(out, "02-chinese-import-preview.png") });
    await page.getByRole("button", { name: "导出", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "导出成片" });
    report.exportRuns = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const exported = path.join(directory.exportDirectory, attempt ? `中文 导出-${attempt + 1}.mp4` : "中文 导出.mp4");
      await dialog.getByLabel("输出文件路径").fill(exported);
      await dialog.getByLabel("画质", { exact: true }).selectOption("low");
      await dialog.getByRole("button", { name: "开始导出", exact: true }).click();
      // One bounded diagnostic while preparation is still live. This neither
      // prewarms work nor changes the completion deadline or acceptance checks.
      const cancelStackCapture = scheduleStackCapture(captureStack, diagnostic => {
        console.log(`${new Date().toISOString()} export ${attempt + 1} 60s stack: ${JSON.stringify(diagnostic)}`);
      });
      try {
        await expect(dialog.getByText("导出完成", { exact: false })).toBeVisible({ timeout: 120_000 });
      } catch (error) {
        // Capture the live worker before the application's finally/close path
        // closes its ledger and obscures the original rendering failure.
        const failure = report.exportFailure = { backendPid: runtime.processId };
        try {
          await captureStack();
          const response = await fetch(`${origin}/api/v1/projects/${projectId}/exports`, { signal: AbortSignal.timeout(3000) });
          failure.jobs = await response.json();
        } catch (diagnostic) { failure.jobDiagnostic = diagnostic.message; }
        try {
          const pairs = execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 3000 })
            .trim().split("\n").map(line => line.trim().split(/\s+/).map(Number));
          const owned = new Set([runtime.processId]);
          for (let pass = 0; pass < pairs.length; pass++) {
            const count = owned.size;
            for (const [pid, parent] of pairs) if (owned.has(parent)) owned.add(pid);
            if (owned.size === count) break;
          }
          failure.processes = execFileSync("/bin/ps", ["-ww", "-p", [...owned].join(","), "-o", "pid,ppid,state,%cpu,rss,etime,command"],
            { encoding: "utf8", timeout: 3000 });
          await captureStack();
        } catch (diagnostic) { failure.processDiagnostic = diagnostic.message; }
        await page.screenshot({ path: path.join(out, "export-failure.png") }).catch(() => {});
        save(); throw error;
      } finally { cancelStackCapture(); }
      await page.screenshot({ path: path.join(out, attempt ? `03-export-completed-${attempt + 1}.png` : "03-export-completed.png") });
      const probe = JSON.parse(run(ffprobe, ["-v", "error", "-show_streams", "-show_format", "-of", "json", exported], env));
      assert.ok(probe.streams.some(x => x.codec_name === "h264"));
      assert.ok(probe.streams.some(x => x.codec_name === "aac"));
      assert.ok(Number(probe.format.duration) >= 2.9);
      run(ffmpeg, ["-v", "error", "-nostdin", "-i", exported, "-f", "null", "-"], env);
      run(ffmpeg, ["-v", "error", "-nostdin", "-ss", "1", "-i", exported, "-frames:v", "1", "-update", "1", "-y", path.join(out, attempt ? `04-decoded-export-frame-${attempt + 1}.png` : "04-decoded-export-frame.png")], env);
      report.exportProbe = probe;
      report.exportRuns.push({ path: exported, probe });
    }
    report.checks.guiExportAndFullVideoAudioDecode = true;
    report.transitionClock = await verifyNativeTransition({ origin, engine, ffmpeg, out, env, dataPath: runtime.dataPath });
    report.speedCurve = await verifyNativeSpeedCurve({ origin, ffmpeg, ffprobe, out, env });
    if (target === "linux-x64") {
      report.checks.linuxFrozenRecoveryFailsClosed = await verifyUnixFrozenRecovery({
        origin, engine, ffmpeg, ffprobe, env, dataPath: runtime.dataPath,
        sourcePython: process.env.CUTVOKE_VERIFY_PYTHON, sourceRoot: path.join(root, "src"),
      });
    }
    report.captionFonts = await verifyNativeCaptionFonts({ origin, engine, ffmpeg, out, env, dataPath: runtime.dataPath, assets: path.join(resources, "engine/_internal/cutvoke/assets") });
    report.checks.packagedCaptionColdExport = true;
    report.checks.threeShotTransitionClockAndPixels = true;
    let reviewedHandoff;
    if (target === "linux-x64") {
      // Preserve the existing media/preview/export checks above. This same
      // disposable GUI project now acquires a second, real stdio MCP lease.
      await page.reload();
      await page.getByRole("button", { name: `打开工程 ${projectId}`, exact: true }).click();
      await expect(page.getByRole("heading", { name: "时间线", exact: true })).toBeVisible();
      const reviewer = await mcp(config, env);
      try {
        await reviewer.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {},
          clientInfo: { name: "native-distribution-review", version: "1" } });
        reviewedHandoff = await verifyPackagedLeaseReview({ page, api, reviewer, projectId,
          database: path.join(directory.directory, projectEntry.database), dataPath: runtime.dataPath, backendPid: runtime.processId });
      } finally { await reviewer.close(); }
      report.affectedRangeHandoff = reviewedHandoff;
      report.checks.linuxPackagedAffectedRangeHandoffBeforeRestart = true;
    }
    const before = await api(`projects/${projectId}`);
    const pid = runtime.processId;
    const duplicate = spawn(executable, [], { env: { ...env, CUTVOKE_DESKTOP_QA: "1", CUTVOKE_DESKTOP_QA_SHOW: "1" }, stdio: "ignore" });
    assert.equal(await exited(duplicate), 0);
    assert.equal((await api("runtime")).processId, pid);
    assert.deepEqual(await api(`projects/${projectId}`), before);
    report.checks.duplicateLaunchAndOccupiedDefaultPort = true;
    await close();
    await launch();
    assert.deepEqual(await api(`projects/${projectId}`), before);
    assert.equal((await page.evaluate(() => window.cutvokeDesktop.settings())).setupComplete, true);
    await expect(page.getByRole("dialog", { name: "欢迎使用 CutVoke" })).not.toBeVisible();
    assert.equal(await page.locator("html").getAttribute("lang"), "zh-CN");
    await page.getByRole("button", { name: `打开工程 ${projectId}`, exact: true }).click();
    if (reviewedHandoff) {
      const { afterHuman, agentCaption, agentText, humanText, ...evidence } = reviewedHandoff;
      await expect(page.getByRole("heading", { name: "时间线", exact: true })).toBeVisible();
      await expect(page.locator(".agent-edit-lock")).toHaveCount(0);
      await openCaptionDomain(page);
      const editor = page.getByRole("textbox", { name: "编辑字幕文字", exact: true });
      for (const [id, text] of [[agentCaption, agentText], ["caption", humanText]]) {
        await page.getByRole("button", { name: `选择字幕 ${id}`, exact: true }).click();
        await expect(editor).toHaveValue(text);
      }
      assert.deepEqual(await api(`projects/${projectId}`), afterHuman);
      assert.equal((await api(`projects/${projectId}/edit-lock`)).locked, false);
      report.checks.linuxPackagedAffectedRangeHandoff = { ...evidence, persistedRevision: afterHuman.revision };
    }
    const cache = await api("preview-cache");
    assert.ok(cache.directory.startsWith(path.join(data, "data")));
    report.previewCache = cache;
    report.checks.restartPreservesProjectAndLanguage = true;
    if (target === "linux-x64") {
      report.checks.linuxPackagedColdNativeSeek = await verifyPackagedColdNativeSeek({ page, api, origin, ffmpeg, out, env });
    }
    await close();
    report.checks.windowCloseStopsOwnedBackend = true;
    report.storage = { database: path.join(data, "data/projects.sqlite"), profile, cache: cache.directory };
    await verifyNormalLaunch({ executable, env, out, data, expectedProject: before, projectId, report });
    await verifyPlatformStorage({ executable, env, out, folder, report });
    await verifyCloseDuringStartup({ executable, env, out, report });
    await verifyReadonlyStorage({ executable, env, out, data, profile, report });
    report.passed = true;
  } finally {
    save();
    if (electronApp) {
      let timer;
      try {
        await Promise.race([electronApp.close(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Application cleanup blocked")), 15_000); })]);
      } catch (error) {
        report.forcedFailureCleanup = error.message;
        terminateOwnedApplication(electronApp.process().pid);
      } finally { clearTimeout(timer); }
    }
    occupied.close();
    const log = path.join(profile, "logs/engine.log");
    if (fs.existsSync(log)) fs.copyFileSync(log, path.join(out, "engine.log"));
    save();
  }
  fs.copyFileSync(path.join(out, "verification.json"), path.join(root, "dist/portable", `${target}-verification.json`));
  const summary = { passed: report.passed, platform: target, checks: report.checks,
    download: report.download, nativeWindow: report.nativeWindow, builtinResources: report.builtinResources,
    platformDefaultStorage: report.platformDefaultStorage, storage: report.storage,
    nativeAudit: { architecture: report.nativeRuntime.architecture, os: report.nativeRuntime.os,
      images: report.nativeRuntime.images.length, links: report.nativeRuntime.links,
      signature: report.nativeRuntime.signature, signatureVerification: report.nativeRuntime.signatureVerification,
      gatekeeper: report.nativeRuntime.gatekeeperAssessment, hostSdkDiagnostic: report.nativeRuntime.hostSdkDiagnostic },
    export: { streams: report.exportProbe.streams.map(s => ({ codec: s.codec_name, type: s.codec_type })), duration: report.exportProbe.format.duration } };
  console.log("CUTVOKE_ACCEPTANCE_SUMMARY=" + JSON.stringify(summary));
  console.log(JSON.stringify(report.checks, null, 2));
}
const { verifyNormalLaunch, verifyReadonlyStorage, verifyPlatformStorage, verifyCloseDuringStartup, terminateOwnedApplication } = require("./verify_unix_lifecycle.cjs");
main().catch(error => {
  report.error = error.stack; save(); console.error(error);
  // Keep remote failures diagnosable even when artifact downloads are unavailable.
  for (const name of fs.readdirSync(out, { recursive: true })) {
    if (name.endsWith("engine.log") || name.endsWith("renderer-errors.log") || name.endsWith("-result.json") || name.endsWith("dialog.txt") || name.endsWith("readonly-storage.log")) {
      const file = path.join(out, name);
      if (fs.statSync(file).isFile()) console.error(`${name}\n${fs.readFileSync(file, "utf8").slice(-12000)}`);
    }
  }
  process.exitCode = 1;
});
