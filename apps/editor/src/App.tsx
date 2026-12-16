import { msg, tr, useLocale } from "./i18n";
/** CutVoke 编辑器 应用装配层。
    顶层按 store.view 切换两个视图（不用 history 路由，vite.config.ts:10）：
      home   → 工程首页（最近工程 / 新建 / 重命名）
      editor → 剪映式四区工作区（顶部工具栏 / 左素材 / 中预览+时间线 / 右属性 / 状态栏）。 */

import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { EditorProvider, useEditor } from "./store/editor";
import { EditorBridge } from "./components/EditorBridge";
import { getLatestState, redo, undo } from "./store/actions";
import { removeClip, removeEffect } from "./store/clipEdit";
import { TopToolbar } from "./components/TopToolbar";
import { StatusBar } from "./components/StatusBar";
import { ErrorModal } from "./components/ErrorModal";
import { HomeView } from "./components/HomeView";
import { PackageWarning } from "./components/PackageWarning";
import type { PackageWarnings } from "./lib/packageWarnings";
import { TemplateGallery } from "./components/TemplateGallery";
import { ExportDialog } from "./components/ExportDialog";
import { EditLeaseNotice } from "./components/EditLeaseNotice";
import { AgentActivityPanel } from "./components/AgentActivityPanel";
import { QuickApply } from "./components/QuickApply";
import { CompositionNavigator } from "./components/CompositionNavigator";
import { applyWorkspace, savedWorkspaces, type WorkspaceLayout } from "./lib/workspaces";
import { WorkspaceBoundary } from "./components/WorkspaceBoundary";
import { ProjectLoading, useProjectPreparation } from "./components/ProjectLoading";
import { useTimelineClipboardShortcuts, notifyTogglePlay } from "./hooks/useKeyboardShortcuts";
import { LOCATE_PREFLIGHT_ISSUE, type LocatePreflightIssueEvent } from "./lib/preflight";

const Workspace = lazy(() => import("./components/Workspace"));

type PanelMode = "wide" | "medium" | "compact";

function panelModeForWidth(width: number): PanelMode {
  if (width <= 900) return "compact";
  // 中等桌面宽度优先给预览和时间线留空间，素材面板可随时从工具栏打开。
  if (width <= 1280) return "medium";
  return "wide";
}

const SHORTCUT_IGNORE_SELECTOR = [
  "input",
  "textarea",
  "select",
  "dialog",
  "[role='textbox']",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='dialog']",
  "[role='alertdialog']",
].join(", ");

function AppShell() {
  useLocale();
  const { state, dispatch } = useEditor({ subscribeToClock: false });
  useTimelineClipboardShortcuts(state, dispatch);
  const preparation = useProjectPreparation();
  const [packageNotice, setPackageNotice] = useState<({ projectId: string } & PackageWarnings) | null>(null);
  useEffect(() => {
    if (state.view === "home") setPackageNotice(null);
  }, [state.view]);
  const [quickApplyOpen,setQuickApplyOpen] = useState(false);
  useEffect(() => {
    const open = () => {
      const current = getLatestState() || shortcutStateRef.current;
      if(current.view==='editor' && !current.opening && !current.editLock && !current.error && !current.exportOpen && !current.templateOpen && !current.agentPanelOpen)
        setQuickApplyOpen(true);
    };
    const key = (event: KeyboardEvent) => {
      if(event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.shiftKey ||
        !(event.ctrlKey || event.metaKey) || event.key!=='Enter' ||
        (event.target as HTMLElement)?.closest('input,textarea,select,[contenteditable],[role="dialog"],dialog') || document.querySelector('[role="dialog"],dialog[open]')) return;
      event.preventDefault();open();
    };
    window.addEventListener('cutvoke:quick-apply',open);window.addEventListener('keydown',key);
    return()=>{window.removeEventListener('cutvoke:quick-apply',open);window.removeEventListener('keydown',key);};
  },[]);
  const shortcutStateRef = useRef(state);
  shortcutStateRef.current = state;
  const [leftPanelOpen, setLeftPanelOpen] = useState(() =>
    typeof window === "undefined" || panelModeForWidth(window.innerWidth) === "wide",
  );
  const [rightPanelOpen, setRightPanelOpen] = useState(() =>
    typeof window === "undefined" || panelModeForWidth(window.innerWidth) !== "compact",
  );
  const panelPreferencesRef = useRef({ left: true, right: true });
  useEffect(() => {
    const update = (event: Event) => { const layout = (event as CustomEvent<WorkspaceLayout>).detail;
      panelPreferencesRef.current = { left: layout.left, right: layout.right }; setLeftPanelOpen(layout.left); setRightPanelOpen(layout.right); };
    window.addEventListener("cutvoke:workspace", update);
    const active = savedWorkspaces().active;
    if (active && window.innerWidth > 900) applyWorkspace(active);
    return () => window.removeEventListener("cutvoke:workspace", update);
  }, []);
  useEffect(() => {
    const open = () => setLeftPanelOpen(true);
    window.addEventListener("cutvoke:open-creative-domain", open);
    return () => window.removeEventListener("cutvoke:open-creative-domain", open);
  }, []);
  useEffect(() => {
    const open = () => {
      panelPreferencesRef.current.right = true;
      setRightPanelOpen(true);
    };
    window.addEventListener("cutvoke:edit-effect", open);
    return () => window.removeEventListener("cutvoke:edit-effect", open);
  }, []);

  useEffect(() => {
    const locate = (event: Event) => {
      const issue = (event as LocatePreflightIssueEvent).detail;
      if (issue.resourceKind === "media") {
        panelPreferencesRef.current.left = true;
        setLeftPanelOpen(true);
      } else {
        panelPreferencesRef.current.right = true;
        setRightPanelOpen(true);
      }
    };
    window.addEventListener(LOCATE_PREFLIGHT_ISSUE, locate);
    return () => window.removeEventListener(LOCATE_PREFLIGHT_ISSUE, locate);
  }, []);

  // 窄窗口优先留出预览与时间线；中等宽度自动收起素材库，保留属性面板。
  // 手动开关会更新偏好，窗口恢复到桌面宽度后按用户偏好还原。
  useEffect(() => {
    let currentMode = panelModeForWidth(window.innerWidth);
    const handleResize = () => {
      const nextMode = panelModeForWidth(window.innerWidth);
      if (nextMode === currentMode) return;
      currentMode = nextMode;

      if (nextMode === "wide") {
        setLeftPanelOpen(panelPreferencesRef.current.left);
        setRightPanelOpen(panelPreferencesRef.current.right);
      } else if (nextMode === "medium") {
        setLeftPanelOpen(false);
        setRightPanelOpen(panelPreferencesRef.current.right);
      } else {
        setLeftPanelOpen(false);
        setRightPanelOpen(false);
      }
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // 全屏遮罩能拦截鼠标，但不能阻止已经聚焦的按钮响应空格/回车，或全局
  // 快捷键继续派发编辑命令。租约期间在捕获阶段统一吞掉键盘输入，避免
  // 页面“看起来只读”但仍能被键盘改写。
  useEffect(() => {
    if (!state.editLock) return;
    const blockKeyboardEditing = (event: KeyboardEvent) => {
      // Keep keyboard navigation on the lock controls. Never pass editor
      // shortcuts through to the last focused timeline/inspector element.
      const notice = document.querySelector(".agent-edit-lock");
      if (notice && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
        if (event.key === "Tab") {
          const scope = notice.querySelector('[role="alertdialog"]') || notice;
          const controls = Array.from(scope.querySelectorAll<HTMLElement>("button:not(:disabled), summary"));
          const index = controls.indexOf(document.activeElement as HTMLElement);
          const next = event.shiftKey ? (index <= 0 ? controls.length - 1 : index - 1) : (index + 1) % controls.length;
          controls[next]?.focus();
        } else if (event.target instanceof HTMLElement && notice.contains(event.target)) {
          if (event.key === "Escape") return;
          if (!event.repeat && (event.key === "Enter" || event.key === " ") && event.target.closest("button, summary")) {
            event.stopPropagation();
            return;
          }
        }
      }
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", blockKeyboardEditing, true);
    return () => window.removeEventListener("keydown", blockKeyboardEditing, true);
  }, [state.editLock]);

  // 只在编辑器视图注册常用快捷键。输入框/弹窗保留原生键盘行为；
  // Ctrl/Cmd 只接管撤销/重做，其它组合键仍交给浏览器和系统。
  useEffect(() => {
    if (
      state.view !== "editor" ||
      state.opening ||
      state.editLock ||
      state.error ||
      state.exportOpen ||
      state.templateOpen ||
      state.agentPanelOpen
    ) return;
    const handleEditorShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey) return;
      const latest = shortcutStateRef.current;
      if (latest.view !== "editor" || latest.opening || latest.editLock || latest.error || latest.exportOpen || latest.templateOpen || latest.agentPanelOpen) return;

      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.isContentEditable || target.closest(SHORTCUT_IGNORE_SELECTOR)) return;

      const key = event.key.toLowerCase();
      if (event.ctrlKey || event.metaKey) {
        if (key === "z" && event.shiftKey) {
          if (latest.currentId && !latest.redoBlocked && !latest.editLock) {
            event.preventDefault();
            void redo(dispatch, latest);
          }
        } else if (key === "y" && !event.shiftKey) {
          if (latest.currentId && !latest.redoBlocked && !latest.editLock) {
            event.preventDefault();
            void redo(dispatch, latest);
          }
        } else if (key === "z" && !event.shiftKey) {
          if (latest.currentId && !latest.undoBlocked && !latest.editLock) {
            event.preventDefault();
            void undo(dispatch, latest);
          }
        }
        return;
      }
      if (event.shiftKey) return;
      if (key === " " && !target.closest("button, a, summary, [role='button'], video")) {
        event.preventDefault();
        notifyTogglePlay();
      } else if ((key === "delete" || key === "backspace") && latest.selection?.clipId) {
        const selection = latest.selection;
        const clipId = selection.clipId!;
        const track = latest.project?.sequence.tracks.find((item) => item.id === selection.trackId);
        event.preventDefault();
        if (track?.locked) {
          dispatch({ type: "STATUS_SET", severity: "warn", text: msg("轨道已锁定，解锁后才能删除") });
          return;
        }
        const current = getLatestState() || latest;
        const effects = track?.clips.find(clip=>clip.id===clipId)?.effects || [];
        const selectedEffectIndex = selection.effectInstanceId ? effects.findIndex((effect,index)=>(effect.instanceId || `legacy_${index}`)===selection.effectInstanceId) :
          selection.effectIndex ?? effects.findIndex(effect=>effect.effectId===selection.effectId);
        const selectedEffect = effects[selectedEffectIndex];
        if(selection.effectInstanceId && !selectedEffect) return;
        const removal = selection.effectId
          ? removeEffect(dispatch, current, { clipId, effectId: selection.effectId,
            ...(selectedEffect ? {instanceId:selectedEffect.instanceId || `legacy_${selectedEffectIndex}`} : {}) })
          : removeClip(dispatch, current, clipId);
        void removal.then((result) => {
          if (result.ok) dispatch({ type: "SELECTION_SET", selection: null });
        });
      } else if (key === "v" || key === "c") {
        dispatch({ type: "TOOL_MODE_SET", mode: key === "v" ? "select" : "cut" });
      }
    };
    window.addEventListener("keydown", handleEditorShortcut);
    return () => window.removeEventListener("keydown", handleEditorShortcut);
  }, [
    dispatch,
    state.agentPanelOpen,
    state.editLock,
    state.error,
    state.exportOpen,
    state.templateOpen,
    state.view,
    state.opening,
  ]);

  if (state.view === "home") {
    return (
      <>
      <div className="app-shell" inert={state.opening || undefined} aria-hidden={state.opening || undefined}>
        <HomeView onConvertedPackageWarnings={(projectId, result) => setPackageNotice({ projectId, ...result })} />
        <ErrorModal />
        {state.templateOpen ? <TemplateGallery /> : null}
      </div>
      {state.opening ? <ProjectLoading preparation={preparation} /> : null}
      </>
    );
  }
  return (
    <>
    <div className="app-shell" inert={state.opening || undefined} aria-hidden={state.opening || undefined}>
      <CompositionNavigator />
      <TopToolbar
        leftPanelOpen={leftPanelOpen}
        rightPanelOpen={rightPanelOpen}
        onToggleLeftPanel={() => setLeftPanelOpen((open) => {
          const next = !open;
          panelPreferencesRef.current.left = next;
          return next;
        })}
        onToggleRightPanel={() => setRightPanelOpen((open) => {
          const next = !open;
          panelPreferencesRef.current.right = next;
          return next;
        })}
      />
      {/* Playback and save feedback use the status bar, not this import notice. */}
      {packageNotice && state.currentId === packageNotice.projectId && (
        <div className="package-import-notice">
          <ul aria-live="polite">
            {packageNotice.warnings.map((_, index) => <li key={index}><PackageWarning result={packageNotice} index={index} /></li>)}
          </ul>
          <button type="button" className="cv-btn cv-btn--sm" onClick={() => setPackageNotice(null)}>
            {tr("关闭")}
          </button>
        </div>
      )}
      <WorkspaceBoundary onFailure={preparation.repair}>
        <Suspense fallback={<div className="workspace" role="status">{tr("编辑器加载中…")}</div>}>
          <Workspace leftPanelOpen={leftPanelOpen} rightPanelOpen={rightPanelOpen} />
        </Suspense>
      </WorkspaceBoundary>
      <StatusBar />
      {quickApplyOpen ? <QuickApply onClose={()=>setQuickApplyOpen(false)}/> : null}
      <ErrorModal />
      {state.exportOpen ? <ExportDialog /> : null}
      {state.templateOpen ? <TemplateGallery /> : null}
      <AgentActivityPanel />
      {state.editLock && state.currentId ? <EditLeaseNotice key={`${state.currentId}:${state.editLock.leaseId}:${state.editLock.owner}`}
        projectId={state.currentId} lease={state.editLock} /> : null}
    </div>
    {state.opening ? <ProjectLoading preparation={preparation} /> : null}
    </>
  );
}

export default function App() {
  useLocale();
  return (
    <EditorProvider>
      <EditorBridge />
      <AppShell />
    </EditorProvider>
  );
}
