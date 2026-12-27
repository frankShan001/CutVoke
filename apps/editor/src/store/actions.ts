import { flushPendingEdits } from "../lib/pendingEdits";
import { setActiveProject } from "../lib/projectScope";
import { clearSessionAssets } from "../lib/assetStore";
import { isOlderRevision } from "../lib/projectSync";
import { msg, tr } from "../i18n";
/** 领域动作：封装 API 调用 + 状态派发。组件只调用这些动作，不含业务逻辑。 */

import type { Dispatch } from "react";
import { ApiFailure, type CommandResult, type ExportRange } from "../lib/api";
import {
  createProject as apiCreate,
  enqueueExportProject as apiEnqueueExport,
  getEditLock,
  takeOverEditLock,
  type ExportQuality,
  getProject,
  listEvents,
  listProjects,
  newCommandId,
  type ProjectListItem,
  renameProject as apiRename,
  sendCommand,
} from "../lib/api";
import { showError, type EditorAction, type EditorState } from "./editor";
import type { ExportResult, Project, Rational } from "../types/api";

export interface ActionResult {
  ok: boolean;
  command?: CommandResult;
  error?: ApiFailure;
}

function isRetryableConflict(err: unknown): boolean {
  return err instanceof ApiFailure && err.code === "REVISION_CONFLICT" && !!err.retryable;
}

/** 拉取工程列表并标记连接状态。返回列表（失败返回 null）。 */
export async function loadProjects(
  dispatch: Dispatch<EditorAction>,
): Promise<ProjectListItem[] | null> {
  try {
    const projects = await listProjects();
    dispatch({ type: "PROJECTS_LOADED", projects });
    dispatch({ type: "SVC_UP", up: true });
    return projects;
  } catch (err) {
    dispatch({ type: "SVC_UP", up: false });
    showError(dispatch, err);
    return null;
  }
}

/** 选择并加载工程。name 可选：用于状态栏/左栏显示人类可读名（缺省回退 id）。 */
export async function selectProject(
  dispatch: Dispatch<EditorAction>,
  projectId: string,
  name?: string,
): Promise<boolean> {
  if (!await flushPendingEdits()) return false;
  if (setActiveProject(projectId)) clearSessionAssets();
  dispatch({ type: "PROJECT_SELECTED", projectId, name: name ?? projectId });
  return refreshProject(dispatch, projectId);
}

/** 刷新到最新 revision。默认显示"就绪"；后台协调可保留用户操作反馈。 */
export async function refreshProject(
  dispatch: Dispatch<EditorAction>,
  projectId: string,
  options: { quiet?: boolean; signal?: AbortSignal; isCurrent?: () => boolean; reportError?: boolean; onRefreshedRevision?: (revision: string) => void; onRefreshedProject?: (project: Project) => void } = {},
): Promise<boolean> {
  const startedRevision = latestState?.currentId === projectId ? latestState.revision : undefined;
  // A response may outlive its preview worker, including leaving and reopening
  // the same project. Check ownership before *every* shared-state publication.
  const current = () => !options.signal?.aborted && options.isCurrent?.() !== false &&
    (!latestState || latestState.currentId === projectId);
  try {
    const project = await getProject(projectId);
    if (!current() || isOlderRevision(project.revision, latestState?.revision)) return false;
    options.onRefreshedRevision?.(project.revision);
    options.onRefreshedProject?.(project);
    dispatch({ type: "PROJECT_LOADED", project });
    dispatch({ type: "SVC_UP", up: true });
    if (!options.quiet) dispatch({ type: "STATUS_SET", severity: "ok", text: msg("就绪") });
    return true;
  } catch (err) {
    if (!current()) return false;
    if (options.quiet && startedRevision !== undefined && latestState?.revision !== startedRevision) return false;
    dispatch({ type: "SYNC_STATE_SET", syncState: "error" });
    if (options.reportError !== false) showError(dispatch, err);
    return false;
  }
}

let editLockGeneration = 0;
let editLockPoll = 0;
const takingOver = new Set<string>();
const editLockRequests = new Map<string, { generation: number; request: number }>();

/** Accept only the latest poll for the current project and handoff generation. */
export async function pollEditLock(dispatch: Dispatch<EditorAction>, state: EditorState): Promise<void> {
  const projectId = state.currentId;
  if (!projectId || takingOver.has(projectId)) return;
  const generation = editLockGeneration;
  if (editLockRequests.get(projectId)?.generation === generation) return;
  const request = ++editLockPoll;
  editLockRequests.set(projectId, { generation, request });
  const current = () => latestState?.currentId === projectId && generation === editLockGeneration &&
    request === editLockPoll && !takingOver.has(projectId);
  try {
    const status = await getEditLock(projectId);
    if (!current()) return;
    // Handoff includes a fresh project snapshot before exposing human controls.
    if (!status.locked && latestState?.editLock &&
        !await refreshProject(dispatch, projectId, { quiet: true, isCurrent: current, reportError: false })) return;
    if (current()) dispatch({ type: "EDIT_LOCK_SET", projectId, lease: status.locked ? status.lease : null });
  } catch {
    // Keep the last known lease on transport failure.
  } finally {
    if (editLockRequests.get(projectId)?.request === request) editLockRequests.delete(projectId);
  }
}

export async function takeOverEditing(dispatch: Dispatch<EditorAction>, projectId: string, leaseId: string): Promise<boolean> {
  if (latestState?.currentId !== projectId || latestState.editLock?.leaseId !== leaseId || takingOver.has(projectId)) return false;
  takingOver.add(projectId);
  const generation = ++editLockGeneration;
  ++editLockPoll;
  const current = () => latestState?.currentId === projectId && generation === editLockGeneration;
  try {
    const status = await takeOverEditLock(projectId, leaseId);
    if (!current()) return false;
    if (status.locked) {
      dispatch({ type: "EDIT_LOCK_SET", projectId, lease: status.lease });
      dispatch({ type: "STATUS_SET", severity: "warn", text: msg("租约已变化，请确认当前 Agent 后重试。") });
      return false;
    }
    if (!await refreshProject(dispatch, projectId, { quiet: true, isCurrent: current }) || !current()) return false;
    dispatch({ type: "EDIT_LOCK_SET", projectId, lease: null });
    dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已接管编辑，工程已刷新。") });
    return true;
  } catch (error) {
    if (current()) showError(dispatch, error);
    return false;
  } finally {
    takingOver.delete(projectId);
  }
}

/** 创建工程。projectId 可选（由后端分配）；name 可选（人类可读名，后端持久化）。创建后自动选中（WP-03/A07）。 */
export async function createProject(
  dispatch: Dispatch<EditorAction>,
  opts: { projectId?: string; name?: string; directory?: string; width: number; height: number; fps: number },
): Promise<string | null> {
  dispatch({ type: "SYNC_STATE_SET", syncState: "saving" });
  try {
    const res = await apiCreate(opts);
    const pid = res.projectId;
    if (!pid) throw new ApiFailure({ status: 500, code: "CREATE_FAILED", message: tr("创建工程未返回 projectId") });
    // 显示名优先级：用户输入名 → 输入的 projectId → 后端分配 id。
    const displayName = opts.name?.trim() || opts.projectId?.trim() || pid;
    if (setActiveProject(pid)) clearSessionAssets();
    dispatch({ type: "PROJECT_SELECTED", projectId: pid, name: displayName });
    await loadProjects(dispatch);
    await refreshProject(dispatch, pid);
    return pid;
  } catch (err) {
    dispatch({ type: "SYNC_STATE_SET", syncState: "error" });
    showError(dispatch, err);
    return null;
  }
}

/**
 * 重命名工程：先乐观更新显示名，再 PATCH 后端；失败回滚并报错。
 * 后端 PATCH /projects/{id} 由并行 worker 提供，未落地时调用会收到 4xx → 如实报错，不静默。
 */
export async function renameProject(
  dispatch: Dispatch<EditorAction>,
  projectId: string,
  name: string,
): Promise<boolean> {
  const trimmed = name.trim();
  if (!trimmed) return false;
  dispatch({ type: "SYNC_STATE_SET", syncState: "saving" });
  try {
    await apiRename(projectId, trimmed);
    dispatch({ type: "PROJECT_NAME_SET", name: trimmed });
    // 列表内就地改名（避免重命名后本地列表仍显示旧名，下次拉取会覆盖）
    const renamed = (await listProjects()).map((p) => (p.id === projectId ? { ...p, name: trimmed } : p));
    dispatch({ type: "PROJECTS_LOADED", projects: renamed });
    dispatch({ type: "SYNC_STATE_SET", syncState: "saved" });
    dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已重命名为 {0}", trimmed) });
    return true;
  } catch (err) {
    dispatch({ type: "SYNC_STATE_SET", syncState: "error" });
    showError(dispatch, err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 通用命令提交（含 REVISION_CONFLICT 自动重试）
// ---------------------------------------------------------------------------

/**
 * 模块级最新状态绑定：由 EditorBridge 在每次状态变化后调用 bindLatestState，
 * 使 runCommand 的冲突重试能读到最新 revision（不受闭包陈旧状态影响）。
 */
let latestState: EditorState | null = null;
const recentLocalCommandIds = new Map<string, Map<string, number>>();

function rememberLocalCommand(projectId: string, commandId: string): void {
  const now = Date.now();
  const commands = recentLocalCommandIds.get(projectId) || new Map<string, number>();
  for (const [id, createdAt] of commands) {
    if (now - createdAt > 10 * 60_000) commands.delete(id);
  }
  commands.set(commandId, now);
  recentLocalCommandIds.set(projectId, commands);
}

function forgetLocalCommand(projectId: string, commandId: string): void {
  const commands = recentLocalCommandIds.get(projectId);
  if (!commands) return;
  commands.delete(commandId);
  if (commands.size === 0) recentLocalCommandIds.delete(projectId);
}

export function bindLatestState(s: EditorState) {
  if (s.currentId !== latestState?.currentId || s.view !== latestState?.view) {
    ++editLockGeneration;
    ++editLockPoll;
    editLockRequests.clear();
  }
  latestState = s;
}
/** 读取最新绑定的状态（拖拽提交等非渲染上下文使用）。 */
export function getLatestState(): EditorState | null {
  return latestState;
}

export async function runCommand(
  dispatch: Dispatch<EditorAction>,
  state: EditorState,
  type: string,
  payload: Record<string, unknown>,
  opts: { autoShow?: boolean; retryConflict?: boolean; ignoreOlderRevision?: boolean; isCurrent?: () => boolean;
    canRetryWithProject?: (project: Project) => boolean; onCommittedProject?: (project: Project, revision: string) => void } = {},
): Promise<ActionResult> {
  const autoShow = opts.autoShow ?? true;
  if (!state.currentId) {
    const err = {
      status: 400,
      code: "NO_PROJECT",
      message: tr("请先创建或选择一个工程"),
    };
    if (autoShow) showError(dispatch, err);
    return { ok: false, error: err as ApiFailure };
  }
  // 覆盖层会拦截正常的人机操作；这里再守住所有复用此入口的命令。
  // 后端租约仍是权威校验，这一层只避免人工在已知 Agent 窗口内制造失败请求。
  if (state.editLock) {
    const err = new ApiFailure({
      status: 423,
      code: "EDIT_LOCKED",
      message: "Agent " + state.editLock.owner + tr(" 正在编辑，页面暂时只读"),
      retryable: true,
    });
    if (autoShow) {
      dispatch({ type: "STATUS_SET", severity: "warn", text: err.message });
    }
    return { ok: false, error: err };
  }
  const projectId = state.currentId;
  const ownsFeedback = () => opts.isCurrent?.() !== false;
  const acceptsSuccess = (revision: string) => ownsFeedback() && !(opts.ignoreOlderRevision &&
    latestState?.currentId === projectId && isOlderRevision(revision, latestState.revision));
  const doPost = async (expected: string) => {
    const commandId = newCommandId();
    rememberLocalCommand(projectId, commandId);
    try {
      return await sendCommand(projectId, type, payload, expected, commandId);
    } catch (err) {
      forgetLocalCommand(projectId, commandId);
      throw err;
    }
  };

  const readCommitted = (revision: string) => refreshProject(dispatch, projectId, {
    isCurrent: opts.isCurrent, onRefreshedProject: project => opts.onCommittedProject?.(project, revision),
  });
  dispatch({ type: "SYNC_STATE_SET", syncState: "saving" });
  try {
    const result = await doPost(state.revision);
    if (!acceptsSuccess(result.revision)) return { ok: true, command: result };
    dispatch({ type: "REVISION_SET", revision: result.revision });
    if (!type.startsWith("history.") && result.revision !== state.revision) {
      dispatch({ type: "UNDO_SET", blocked: false });
      dispatch({ type: "REDO_SET", blocked: true });
      dispatch({ type: "HISTORY_HINT", hint: "" });
    }
    await readCommitted(result.revision);
    return { ok: true, command: result };
  } catch (err) {
    if (!ownsFeedback()) return { ok: false, error: err instanceof ApiFailure ? err : new ApiFailure({ status: 0, code: "NETWORK", message: String(err) }) };
    if (opts.retryConflict !== false && isRetryableConflict(err)) {
      // 版本漂移：重新拉取最新 revision 后重试一次
      const fresh = latestState;
      const currentRev = fresh && fresh.currentId === projectId ? fresh.revision : state.revision;
      let snapshot: Project | undefined;
      const refreshed = await refreshProject(dispatch, projectId, { isCurrent: opts.isCurrent,
        onRefreshedProject: project => { snapshot = project; } });
      // Caption drafts may retry only against the actual fetched revision and a
      // verified unchanged target. The React bridge may still carry the old revision.
      const guarded = opts.canRetryWithProject;
      if (refreshed && ownsFeedback() && (!guarded || (snapshot && guarded(snapshot)))) {
        const currentRev2 = guarded ? snapshot!.revision : latestState ? latestState.revision : currentRev;
        try {
          const result = await doPost(currentRev2);
          if (!acceptsSuccess(result.revision)) return { ok: true, command: result };
          dispatch({ type: "REVISION_SET", revision: result.revision });
          if (!type.startsWith("history.") && result.revision !== currentRev2) {
            dispatch({ type: "UNDO_SET", blocked: false });
            dispatch({ type: "REDO_SET", blocked: true });
            dispatch({ type: "HISTORY_HINT", hint: "" });
          }
          await readCommitted(result.revision);
          return { ok: true, command: result };
        } catch (err2) {
          const f2 = err2 instanceof ApiFailure ? err2 : new ApiFailure({ status: 0, code: "NETWORK", message: String(err2) });
          if (!ownsFeedback()) return { ok: false, error: f2 };
          dispatch({ type: "SYNC_STATE_SET", syncState: "error" });
          if (autoShow) showError(dispatch, f2);
          return { ok: false, error: f2 };
        }
      }
    }
    const f = err instanceof ApiFailure ? err : new ApiFailure({ status: 0, code: "NETWORK", message: String(err) });
    if (!ownsFeedback()) return { ok: false, error: f };
    dispatch({ type: "SYNC_STATE_SET", syncState: "error" });
    if (autoShow) showError(dispatch, f);
    return { ok: false, error: f };
  }
}

// ---- track / clip / history 命令 ----

export async function addTrack(
  dispatch: Dispatch<EditorAction>,
  state: EditorState,
  kind: "video" | "audio",
): Promise<ActionResult> {
  const trackId = `track_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const res = await runCommand(dispatch, state, "track.add", { trackId, kind });
  if (res.ok) {
    dispatch({ type: "UNDO_SET", blocked: false });
    dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已添加 {0}轨道", kind === "video" ? msg("视频") : msg("音频")) });
  }
  return res;
}

export async function insertClip(
  dispatch: Dispatch<EditorAction>,
  state: EditorState,
  input: {
    trackId: string;
    sourcePath: string;
    sourceStart: Rational;
    timelineStart: Rational;
    timelineEnd: Rational;
  },
): Promise<ActionResult> {
  const clipId = `clip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const payload = {
    clipId,
    trackId: input.trackId,
    sourcePath: input.sourcePath,
    sourceStart: input.sourceStart,
    timelineStart: input.timelineStart,
    timelineEnd: input.timelineEnd,
  };
  const res = await runCommand(dispatch, state, "clip.insert", payload);
  if (res.ok) {
    dispatch({ type: "UNDO_SET", blocked: false });
    dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已添加片段 {0}", clipId) });
  }
  return res;
}

export async function undo(dispatch: Dispatch<EditorAction>, state: EditorState) {
  if (!await flushPendingEdits()) return { ok: false };
  state = getLatestState() || state;
  const res = await runCommand(dispatch, state, "history.undo", {}, { autoShow: false });
  if (res.ok) {
    dispatch({ type: "UNDO_SET", blocked: false });
    dispatch({ type: "REDO_SET", blocked: false });
    dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已撤销") });
  } else if (res.error?.code === "UNDO_CONFLICT") {
    dispatch({ type: "UNDO_SET", blocked: true });
    dispatch({ type: "HISTORY_HINT", hint: tr("后端无待撤销的历史（UNDO_CONFLICT，非命令缺失）") });
    dispatch({ type: "STATUS_SET", severity: "warn", text: msg("撤销：无可撤销内容") });
  } else if (res.error) {
    showError(dispatch, res.error);
  }
  return res;
}

export async function redo(dispatch: Dispatch<EditorAction>, state: EditorState) {
  if (!await flushPendingEdits()) return { ok: false };
  state = getLatestState() || state;
  const res = await runCommand(dispatch, state, "history.redo", {}, { autoShow: false });
  if (res.ok) {
    dispatch({ type: "REDO_SET", blocked: false });
    dispatch({ type: "UNDO_SET", blocked: false });
    dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已重做") });
  } else if (res.error?.code === "UNDO_CONFLICT") {
    dispatch({ type: "REDO_SET", blocked: true });
    dispatch({ type: "STATUS_SET", severity: "warn", text: msg("重做：无可重做内容") });
  } else if (res.error) {
    showError(dispatch, res.error);
  }
  return res;
}

/** 导出结果（区分排队中 / 完成 / 失败）；提交任务后由调用方轮询状态接口。 */
export interface ExportOutcome {
  ok: boolean;
  result?: ExportResult;
  error?: ApiFailure;
  jobId?: string;
  inFlight?: boolean;
}

export async function doExport(
  dispatch: Dispatch<EditorAction>,
  state: EditorState,
  outPath: string,
  quality: ExportQuality = "high",
  range?: ExportRange,
  options: import("../lib/api").ExportOptions = {},
  selectedRangeGuard?: { revision: string; isCurrent: () => boolean },
): Promise<ExportOutcome> {
  if (!state.currentId) {
    const err = new ApiFailure({ status: 400, code: "NO_PROJECT", message: tr("请先选择工程") });
    showError(dispatch, err);
    return { ok: false, error: err };
  }
  try {
    if (!await flushPendingEdits()) throw new ApiFailure({ status: 409, code: "UNSAVED_EDITS", message: tr("保存失败，请重试") });
    // A range copied from a clip must be queued against the exact reviewed
    // revision. The command uses the same queue and rejects revision conflicts.
    let jobId: string;
    const overwrite = options.versioned !== true;
    if (selectedRangeGuard) {
      if (!selectedRangeGuard.isCurrent()) return { ok: false };
      const result = await sendCommand(state.currentId, "export.enqueue",
        { outPath, quality, overwrite, ...options, ...(range ? { range } : {}) },
        selectedRangeGuard.revision, newCommandId());
      const receipt = (result.changedEntities as Array<{ type: string; jobId?: string }>)
        .find(entity => entity.type === "export_enqueued");
      if (!receipt?.jobId) throw new ApiFailure({ status: 502, code: "INVALID_RESPONSE", message: tr(" 导出失败").trim() });
      jobId = receipt.jobId;
    } else {
      jobId = (await apiEnqueueExport(state.currentId, outPath, quality, range, overwrite, options)).jobId;
    }
    dispatch({ type: "STATUS_SET", severity: "ok", text: msg("导出任务已加入队列，正在等待成片…") });
    return { ok: true, inFlight: true, jobId };
  } catch (err) {
    const f = showError(dispatch, err);
    return { ok: false, error: f };
  }
}

/** 轮询事件：若远端 revision 大于本地 → 后台刷新（检测 Agent 外部修改）。 */
export async function pollEvents(
  dispatch: Dispatch<EditorAction>,
  state: EditorState,
): Promise<void> {
  if (!state.currentId) return;
  const since = state.revision === "" ? "0" : state.revision;
  try {
    const events = await listEvents(state.currentId, since);
    if (events.length) {
      const localCommands = recentLocalCommandIds.get(state.currentId);
      const externalEvents = events.filter((event) => {
        if (!localCommands?.has(event.commandId)) return true;
        localCommands.delete(event.commandId);
        return false;
      });
      if (localCommands?.size === 0) recentLocalCommandIds.delete(state.currentId);
      const maxRev = externalEvents.reduce((m, e) => Math.max(m, Number(e.revision || 0)), 0);
      if (maxRev > Number(state.revision || 0)) {
        await refreshProject(dispatch, state.currentId);
        dispatch({
          type: "STATUS_SET",
          severity: "warn",
          text: msg("检测到其他端已修改该工程，已刷新为最新"),
        });
      } else {
        dispatch({ type: "SYNC" });
      }
    } else {
      dispatch({ type: "SYNC" });
    }
  } catch {
    dispatch({ type: "SVC_UP", up: false });
  }
}

export type { ExportResult, Project };
