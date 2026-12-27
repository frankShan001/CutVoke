import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";

// Exercise the actual action/reducer modules with controlled transport delivery.
// No React scheduler or wall-clock timing decides which response wins.
function moduleAt(path, dependencies, extra = "") {
  const source = readFileSync(new URL(path, import.meta.url), "utf8") + extra;
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } });
  const exports = {};
  runInNewContext(outputText, { exports, require: name => dependencies[name] || {}, Date, BigInt,
    console, structuredClone, setTimeout, clearTimeout });
  return exports;
}
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const sync = moduleAt("../src/lib/projectSync.ts", {});
const project = revision => ({ projectId: "p", revision, sequence: { tracks: [], captions: [] } });
function harness() {
  const response = deferred(), actions = [];
  const mod = moduleAt("../src/store/actions.ts", {
    "../lib/api": { getProject: () => response.promise },
    "../i18n": { msg: value => value },
    "../lib/projectSync": sync,
    "./editor": { showError: (dispatch, error) => {
      dispatch({ type: "ERROR_SET", error });
      dispatch({ type: "STATUS_SET", severity: "err", text: error.message });
    } },
  });
  const state = { currentId: "p", revision: "5", project: project("5"), status: { text: "edited" } };
  mod.bindLatestState(state);
  return { mod, response, actions, state, dispatch: action => actions.push(action) };
}
for (const outcome of ["success", "failure"]) {
  test(`an aborted reconciliation ${outcome} cannot publish state or feedback`, async () => {
    const h = harness(), controller = new AbortController();
    const pending = h.mod.refreshProject(h.dispatch, "p", { quiet: true, signal: controller.signal });
    controller.abort();
    if (outcome === "success") h.response.resolve(project("6")); else h.response.reject(new Error("obsolete failure"));
    assert.equal(await pending, false);
    assert.equal(h.actions.length, 0);
  });
}
test("an invalidated scope cannot publish even when its transport succeeds", async () => {
  const h = harness(); let current = true;
  const pending = h.mod.refreshProject(h.dispatch, "p", { quiet: true, isCurrent: () => current });
  current = false; h.response.resolve(project("6"));
  assert.equal(await pending, false); assert.equal(h.actions.length, 0);
});
test("a response captured before a newer same-project commit cannot roll it back", async () => {
  const h = harness();
  const pending = h.mod.refreshProject(h.dispatch, "p");
  h.mod.bindLatestState({ ...h.state, revision: "7", project: project("6") }); // command ACK precedes snapshot
  h.response.resolve(project("6"));
  assert.equal(await pending, false); assert.equal(h.actions.length, 0);
});
test("a superseded quiet refresh failure preserves newer edit feedback", async () => {
  const h = harness();
  const pending = h.mod.refreshProject(h.dispatch, "p", { quiet: true });
  h.mod.bindLatestState({ ...h.state, revision: "6", status: { text: "new edit succeeded" } });
  h.response.reject(new Error("older refresh failed"));
  assert.equal(await pending, false); assert.equal(h.actions.length, 0);
});
test("a live quiet refresh still reports genuine transport failure", async () => {
  const h = harness();
  const pending = h.mod.refreshProject(h.dispatch, "p", { quiet: true });
  h.response.reject(new Error("current failure"));
  assert.equal(await pending, false);
  assert.equal(h.actions.find(action => action.type === "ERROR_SET").error.message, "current failure");
});
test("a live quiet success publishes its snapshot without replacing edit feedback", async () => {
  const h = harness();
  const pending = h.mod.refreshProject(h.dispatch, "p", { quiet: true });
  h.response.resolve(project("6")); assert.equal(await pending, true);
  assert.equal(h.actions.find(action => action.type === "PROJECT_LOADED").project.revision, "6");
  assert.equal(h.actions.some(action => action.type === "STATUS_SET"), false);
});
test("the reducer also rejects old snapshots between command ACK and snapshot delivery", () => {
  const { reducer, initialState } = moduleAt("../src/store/editor.tsx", {
    react: { createContext: () => ({}) },
    "../lib/projectSync": sync,
  }, "\nexport { reducer, initialState };\n");
  const state = { ...initialState, currentId: "p", project: project("5"), revision: "6", syncState: "saving" };
  assert.equal(reducer(state, { type: "PROJECT_LOADED", project: project("5") }), state);
  const next = reducer(state, { type: "PROJECT_LOADED", project: project("6") });
  assert.equal(next.revision, "6"); assert.equal(next.syncState, "saved");
});
for (const outcome of ["success", "failure"]) {
  test(`a reviewed command ${outcome} cannot publish into an invalidated editor`, async () => {
    const response = deferred(), actions = []; let current = true;
    class Failure extends Error { constructor(data) { super(data.message); Object.assign(this, data); } }
    const mod = moduleAt("../src/store/actions.ts", {
      "../lib/api": { sendCommand: () => response.promise, newCommandId: () => "reviewed", ApiFailure: Failure },
      "../lib/projectSync": sync,
    });
    const pending = mod.runCommand(action => actions.push(action), { currentId: "p", revision: "5" },
      "transcript.delete", { captionIds: ["c"] }, { retryConflict: false, isCurrent: () => current });
    current = false;
    if (outcome === "success") response.resolve({ revision: "6" }); else response.reject(new Failure({ code: "NETWORK", message: "lost response" }));
    assert.equal((await pending).ok, outcome === "success");
    assert.equal(actions.length, 1); assert.equal(actions[0].type, "SYNC_STATE_SET");
  });
}
test("a reviewed deletion never retries a conflict at a different revision", async () => {
  let calls = 0;
  class Failure extends Error { constructor(data) { super(data.message); Object.assign(this, data); } }
  const mod = moduleAt("../src/store/actions.ts", {
    "../lib/api": { sendCommand: async () => { calls++; throw new Failure({ code: "REVISION_CONFLICT", retryable: true, message: "changed" }); },
      newCommandId: () => "reviewed", ApiFailure: Failure },
    "../lib/projectSync": sync,
  });
  const result = await mod.runCommand(() => {}, { currentId: "p", revision: "5" }, "transcript.delete", { captionIds: ["c"] },
    { retryConflict: false, autoShow: false });
  assert.equal(result.ok, false); assert.equal(calls, 1); assert.equal(result.error.code, "REVISION_CONFLICT");
});

test("clock and user-seek bookkeeping preserve editing-only subscriptions, while edits refresh them", () => {
  let state, cursor = 0; const slots = [], dispatch = () => {};
  const { EditorProvider, initialState } = moduleAt("../src/store/editor.tsx", {
    "../i18n": { tr: value => value, useLocale: () => "zh-CN" },
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }) },
    react: { createContext: () => ({ Provider: {} }), useReducer: () => [state, dispatch], useEffect: () => {},
      useRef: value => { const index = cursor++; return slots[index] ||= { current: value }; },
      useMemo: (create, dependencies) => {
        const index = cursor++, prior = slots[index];
        if (prior && dependencies.every((value, at) => Object.is(value, prior.dependencies[at]))) return prior.value;
        const value = create(); slots[index] = { dependencies, value }; return value;
      } },
  }, "\nexport { initialState };\n");
  state = initialState;
  const render = () => { cursor = 0; return EditorProvider({ children: null }).props.children.props.value; };
  const before = render();
  for (let tick = 1; tick <= 60; tick++) {
    state = { ...state, playhead: tick / 60, playheadSeekVersion: tick, lastSync: tick };
    assert.equal(render(), before); // A ruler drag must not invalidate every media/clip row.
  }
  state = { ...state, revision: "1" };
  assert.notEqual(render(), before);
});

test("refresh exposes accepted server revision before React binds its snapshot", async () => {
  const h = harness(); let observed;
  const pending = h.mod.refreshProject(h.dispatch, "p", { quiet: true, onRefreshedRevision: revision => { observed = revision; } });
  h.response.resolve(project("6"));
  assert.equal(await pending, true);
  assert.equal(observed, "6");
  assert.equal(h.mod.getLatestState().project.revision, "5");
});
test("superseded refresh does not expose a revision for retry", async () => {
  const h = harness(); let observed;
  const pending = h.mod.refreshProject(h.dispatch, "p", { onRefreshedRevision: revision => { observed = revision; } });
  h.mod.bindLatestState({ ...h.state, revision: "7" });
  h.response.resolve(project("6"));
  assert.equal(await pending, false);
  assert.equal(observed, undefined);
});

for (const changedTarget of [false, true]) {
  test(`caption guarded retry ${changedTarget ? "stops on competing target" : "uses fresh disjoint revision even before React binds it"}`, async () => {
    const actions = [], calls = []; let reads = 0;
    class Failure extends Error { constructor(data) { super(data.message); Object.assign(this, data); } }
    const original = { id: "c", text: "original", start: { num: "1", den: "1" }, end: { num: "3", den: "1" } };
    const fresh = { projectId: "p", revision: "6", sequence: { id: "s", tracks: [], captions: [{ ...original, text: changedTarget ? "agent version" : original.text }] } };
    const committed = { ...fresh, revision: "7", sequence: { ...fresh.sequence, captions: [{ ...original, text: "human draft" }] } };
    const mod = moduleAt("../src/store/actions.ts", {
      "../lib/api": {
        ApiFailure: Failure, newCommandId: () => "command-" + calls.length,
        getProject: async () => ++reads === 1 ? fresh : committed,
        sendCommand: async (_project, _type, _payload, revision) => {
          calls.push(revision);
          if (calls.length === 1) throw new Failure({ code: "REVISION_CONFLICT", retryable: true, message: "stale" });
          return { revision: "7" };
        },
      }, "../lib/projectSync": sync,
      "../i18n": { msg: value => value, tr: value => value },
      "./editor": { showError: (dispatch, error) => dispatch({ type: "ERROR_SET", error }) },
    });
    const state = { currentId: "p", revision: "5", project: { ...fresh, revision: "5", sequence: { ...fresh.sequence, captions: [original] } } };
    mod.bindLatestState(state);
    // No React rebinding occurs on dispatch, deliberately modeling the actual stale bridge after fetch.
    const result = await mod.runCommand(action => actions.push(action), state, "caption.update", { captionId: "c", text: "human draft" }, {
      canRetryWithProject: p => JSON.stringify(p.sequence.captions[0]) === JSON.stringify(original),
    });
    assert.deepEqual(calls, changedTarget ? ["5"] : ["5", "6"]);
    assert.equal(result.ok, !changedTarget);
    assert.equal(actions.some(action => action.type === "ERROR_SET"), changedTarget);
  });
}

test("caption session submits the revision of its inspected raw snapshot, not a newer ACK", async () => {
  let save, posted;
  const current = { currentId: "p", revision: "6", project: { projectId: "p", revision: "5",
    sequence: { id: "s", tracks: [], captions: [{ id: "c", text: "original", start: { num: "1", den: "1" }, end: { num: "3", den: "1" } }] } } };
  const mod = moduleAt("../src/store/interactive.ts", {
    "../lib/projectSync": sync,
    "./actions": { getLatestState: () => current, runCommand: async (_dispatch, state) => {
      posted = state.revision; return { ok: true, command: { revision: "7" } };
    } },
    "../lib/pendingEdits": { registerPendingEdit: (_key, flush) => { save = flush; return () => {}; } },
  });
  mod.stageCaption(() => {}, "c", { text: "human draft", start: { num: "1", den: "1" }, end: { num: "3", den: "1" } }, true);
  assert.equal(await save(), true);
  assert.equal(posted, "5");
});

test("caption next draft trusts its own confirmed ACK while React snapshot still lags", async () => {
  let save, firstStarted; const first = deferred(), started = deferred(), calls = [];
  const caption = text => ({ id: "c", text, start: { num: "1", den: "1" }, end: { num: "3", den: "1" } });
  const project = (revision, text) => ({ projectId: "p", revision, sequence: { id: "s", tracks: [], captions: [caption(text)] } });
  const current = { currentId: "p", revision: "6", project: project("5", "original") };
  const mod = moduleAt("../src/store/interactive.ts", {
    "./actions": { getLatestState: () => current, runCommand: async (_dispatch, state, _type, payload, opts) => {
      calls.push([state.revision, payload.text]);
      if (calls.length === 1) { firstStarted = opts; started.resolve(); await first.promise; }
      return { ok: true, command: { revision: String(5 + calls.length) } };
    } },
    "../lib/pendingEdits": { registerPendingEdit: (_key, flush) => { save = flush; return () => {}; } },
    "../lib/rational": { rationalToSecs: n => Number(n.num) / Number(n.den) },
    "../i18n": { msg: x => x },
    "../lib/projectSync": sync,
  });
  mod.stageCaption(() => {}, "c", caption("Original hu"), true);
  const pending = save(); await started.promise;
  mod.stageCaption(() => {}, "c", caption("Original human"), true);
  firstStarted.onCommittedProject(project("6", "Original hu"), "6");
  first.resolve(); assert.equal(await pending, true);
  assert.equal(await save(), true);
  assert.deepEqual(calls, [["5", "Original hu"], ["6", "Original human"]]);
});


test("duplicate caption IDs across sequences keep drafts and overlays separate", async () => {
  const make = (id, revision, text) => ({ projectId: "p", revision, sequence: { id, tracks: [],
    captions: [{ id: "c", text, start: { num: "1", den: "1" }, end: { num: "3", den: "1" } }] } });
  const a = make("s1", "5", "alpha"), b = make("s2", "6", "beta");
  let current = { currentId: "p", revision: "5", project: a };
  const saves = new Map(), posts = [], actions = [];
  const mod = moduleAt("../src/store/interactive.ts", {
    "./actions": { getLatestState: () => current, runCommand: async (_dispatch, state, _type, payload) => {
      posts.push([state.project.sequence.id, state.revision, payload.text]);
      return { ok: true, command: { revision: "7" } };
    } },
    "../lib/pendingEdits": { registerPendingEdit: (key, flush) => { saves.set(key, flush); return () => saves.delete(key); } },
    "../lib/rational": { rationalToSecs: n => Number(n.num) / Number(n.den) },
    "../i18n": { msg: x => x }, "../lib/projectSync": sync,
  });
  const stage = (project, text) => mod.stageCaption(action => actions.push(action), "c",
    { ...project.sequence.captions[0], text }, true, project);
  stage(a, "human A");
  assert.equal(mod.interactionProject(a).sequence.captions[0].text, "human A");
  current = { currentId: "p", revision: "6", project: b };
  // Mere display of B cannot borrow A's optimistic text.
  assert.equal(mod.interactionProject(b).sequence.captions[0].text, "beta");
  stage(b, "human B");
  assert.equal(mod.captionRecovery(a, "c").text, "human A");
  assert.equal(mod.captionRecovery(b, "c"), undefined);
  assert.equal(mod.interactionProject(b).sequence.captions[0].text, "human B");
  // Late release/stage from the old UI cannot commit or merge the current session.
  stage(a, "stale A event");
  (mod.releaseCaptionEdit ?? (() => mod.releaseEdit("caption:c")) )("c", a);
  assert.equal(saves.size, 1);
  assert.deepEqual(posts, []);
  assert.equal(await [...saves.values()][0](), true);
  assert.deepEqual(posts, [["s2", "6", "human B"]]);
  assert.equal(mod.captionRecovery(a, "c").text, "human A");
});

test("old caption transport ACK or retry cannot revive a retired sequence session", async () => {
  const make = (id, revision, text) => ({ projectId: "p", revision, sequence: { id, tracks: [],
    captions: [{ id: "c", text, start: { num: "1", den: "1" }, end: { num: "3", den: "1" } }] } });
  const a = make("s1", "5", "alpha"), b = make("s2", "6", "beta");
  let current = { currentId: "p", revision: "5", project: a }, oldOptions;
  const saves = new Map(), posts = [], first = deferred(), started = deferred();
  const mod = moduleAt("../src/store/interactive.ts", {
    "./actions": { getLatestState: () => current, runCommand: async (_dispatch, state, _type, payload, opts) => {
      posts.push([state.project.sequence.id, state.revision, payload.text]);
      if (posts.length === 1) { oldOptions = opts; started.resolve(); await first.promise; return { ok: false }; }
      return { ok: true };
    } },
    "../lib/pendingEdits": { registerPendingEdit: (key, flush) => { saves.set(key, flush); return () => saves.delete(key); } },
    "../lib/rational": { rationalToSecs: n => Number(n.num) / Number(n.den) }, "../i18n": { msg: x => x },
    "../lib/projectSync": sync,
  });
  mod.stageCaption(() => {}, "c", { ...a.sequence.captions[0], text: "human A" }, true, a);
  const old = [...saves.values()][0](); await started.promise;
  current = { currentId: "p", revision: "6", project: b };
  mod.retireInactiveCaptionSessions?.(b);
  assert.equal(oldOptions.isCurrent(), false);
  assert.equal(oldOptions.canRetryWithProject(b), false);
  oldOptions.onCommittedProject(make("s1", "6", "human A"), "6");
  mod.stageCaption(() => {}, "c", { ...b.sequence.captions[0], text: "human B" }, true, b);
  const newer = [...saves.values()][0](); first.resolve();
  assert.equal(await old, false);
  assert.equal(await newer, true);
  assert.deepEqual(posts, [["s1", "5", "human A"], ["s2", "6", "human B"]]);
  assert.equal(mod.captionRecovery(a, "c").text, "human A");
  assert.equal(mod.captionRecovery(b, "c"), undefined);
});


test("retired caption save waiter cannot release a replacement held draft after returning to its sequence", async () => {
  const make = (id, revision, text) => ({ projectId: "p", revision, sequence: { id, tracks: [],
    captions: [{ id: "c", text, start: { num: "1", den: "1" }, end: { num: "3", den: "1" } }] } });
  const a = make("s1", "5", "alpha"), b = make("s2", "7", "beta"), returned = make("s1", "8", "human A");
  let current = { currentId: "p", revision: "5", project: a };
  const saves = new Map(), posts = [], first = deferred(), started = deferred();
  const mod = moduleAt("../src/store/interactive.ts", {
    "./actions": { getLatestState: () => current, runCommand: async (_dispatch, state, _type, payload) => {
      posts.push([state.project.sequence.id, state.revision, payload.text]);
      if (posts.length === 1) { started.resolve(); await first.promise; }
      return { ok: true };
    } },
    "../lib/pendingEdits": { registerPendingEdit: (key, flush) => { saves.set(key, flush); return () => saves.delete(key); } },
    "../lib/rational": { rationalToSecs: n => Number(n.num) / Number(n.den) }, "../i18n": { msg: x => x },
    "../lib/projectSync": sync,
  });
  const stage = (project, text) => mod.stageCaption(() => {}, "c", { ...project.sequence.captions[0], text }, true, project);
  stage(a, "human A");
  const oldSave = [...saves.values()][0], old = oldSave();
  await started.promise;
  const waiter = oldSave();
  current = { currentId: "p", revision: "7", project: b };
  mod.retireInactiveCaptionSessions(b);
  assert.equal(mod.captionRecovery(a, "c").text, "human A");
  current = { currentId: "p", revision: "8", project: returned };
  mod.retireInactiveCaptionSessions(returned);
  mod.dismissCaptionRecovery(returned, "c");
  stage(returned, "new A preedit");
  assert.equal(mod.interactionProject(returned).sequence.captions[0].text, "new A preedit");
  first.resolve();
  assert.equal(await old, true);
  assert.equal(await waiter, true);
  assert.deepEqual(posts, [["s1", "5", "human A"]]);
  assert.equal(saves.size, 1);
  assert.equal(await [...saves.values()][0](), true);
  assert.deepEqual(posts, [["s1", "5", "human A"], ["s1", "8", "new A preedit"]]);
});
