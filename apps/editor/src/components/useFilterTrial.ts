import { useEffect, useLayoutEffect, useRef, useState, type Dispatch } from "react";
import { getLatestState, runCommand } from "../store/actions";
import type { EditorAction, EditorState } from "../store/editor";
import { pendingCommands, useInteractionVersion } from "../store/interactive";
import { rationalSeconds } from "./playerUtils";

const effectId = "cutvoke.fx.grayscale";
const params = { strength: 1 };

function scope(state: EditorState, playing: boolean) {
  const { project, currentId, selection, playhead: time } = state;
  if (!currentId || !project || project.revision !== state.revision || !selection?.clipId ||
      state.editLock || state.opening || state.scrubbing || state.syncState === "saving" ||
      playing || pendingCommands(currentId, project.sequence.id).length) return null;
  const track = project.sequence.tracks.find(item => item.id === selection.trackId);
  const clip = track?.clips.find(item => item.id === selection.clipId);
  if (!track || track.kind !== "video" || track.visible === false || track.locked || track.role ||
      !clip || clip.hidden || clip.role || clip.compositing?.matteOnly || clip.nested || clip.sequenceRef || !/\.(?:mp4|m4v|mov|mkv|webm|avi|mpg|mpeg|mts|m2ts|wmv|flv|ogv|ts)$/i.test(clip.assetRef.sourcePath) ||
      clip.effects?.some(effect => effect.effectId === effectId) ||
      time < rationalSeconds(clip.timelineStart) || time >= rationalSeconds(clip.timelineEnd)) return null;
  const sequenceId = project.sequence.id;
  const key = JSON.stringify([currentId, sequenceId, state.revision, track.id, clip.id,
    state.selectionVersion, state.playheadSeekVersion, time]);
  return { key, projectId: currentId, sequenceId, revision: state.revision, clipId: clip.id, time };
}

type Session = { scope: NonNullable<ReturnType<typeof scope>>; abort: AbortController; urls: string[]; timer?: number };
type Frames = { owner: Session; current: string; trial: string };

export function useFilterTrial(state: EditorState, dispatch: Dispatch<EditorAction>, playing: boolean, compareOpen: boolean) {
  useInteractionVersion();
  const eligible = compareOpen ? null : scope(state, playing);
  const trigger = useRef<HTMLButtonElement>(null);
  const active = useRef<Session | null>(null);
  const applyLock = useRef(false);
  const client = useRef("");
  const serial = useRef(0);
  const [session, setSession] = useState<Session | null>(null);
  const [frames, setFrames] = useState<Frames | null>(null);
  const [failed, setFailed] = useState(false);
  const [candidate, setCandidate] = useState(true);

  function dispose(owner: Session) {
    window.clearTimeout(owner.timer);
    owner.abort.abort();
    for (const url of owner.urls) URL.revokeObjectURL(url);
    owner.urls.length = 0;
  }
  function close(restoreFocus = false) {
    if (active.current) dispose(active.current);
    active.current = null;
    setSession(null);
    setFrames(null);
    if (restoreFocus && trigger.current?.isConnected && !getLatestState()?.editLock) trigger.current.focus();
  }

  const valid = session !== null && session.scope.key === eligible?.key;
  const ready = valid && frames?.owner === session ? frames : null;
  useLayoutEffect(() => {
    if (session && !valid) close();
  }, [session, valid]);
  useEffect(() => () => {
    if (active.current) dispose(active.current);
    active.current = null;
  }, []);
  useEffect(() => {
    if (!valid) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !active.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close(true);
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [valid]);

  function start() {
    if (!eligible || scope(getLatestState() || state, playing)?.key !== eligible.key ||
        active.current || applyLock.current) return;
    const owner: Session = { scope: eligible, abort: new AbortController(), urls: [] };
    active.current = owner;
    setSession(owner);
    setFrames(null);
    setFailed(false);
    setCandidate(true);
    client.current ||= crypto.randomUUID();
    owner.timer = window.setTimeout(() => {
      if (active.current === owner) {
        dispose(owner);
        setFailed(true);
      }
    }, 20_000);
    const payload = { clipId: eligible.clipId, effectId, params };
    const fetchFrame = async (side: "current" | "trial") => {
      if (owner.abort.signal.aborted) throw new Error("Cancelled trial");
      const request = ++serial.current;
      const response = await fetch(`/api/v1/projects/${encodeURIComponent(eligible.projectId)}/interactive-frame`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: owner.abort.signal,
        body: JSON.stringify({ t: eligible.time, maximum: 960, bakedTitles: true,
          expectedRevision: eligible.revision, expectedSequenceId: eligible.sequenceId,
          client: `viewer-trial:${client.current}`, serial: request,
          commands: side === "trial" ? [{ type: "effect.add", payload }] : [] }),
      });
      if (response.status !== 200 || !response.headers.get("Content-Type")?.startsWith("image/png")) throw new Error("No trial frame");
      const blob = await response.blob();
      if (owner.abort.signal.aborted) throw new Error("Cancelled trial");
      const url = URL.createObjectURL(blob);
      owner.urls.push(url);
      const image = new Image();
      image.src = url;
      await image.decode();
      return url;
    };
    void (async () => {
      const current = await fetchFrame("current");
      const trial = await fetchFrame("trial");
      if (active.current === owner && !owner.abort.signal.aborted) {
        window.clearTimeout(owner.timer);
        setFrames({ owner, current, trial });
      }
    })().catch(() => {
      if (active.current === owner && !owner.abort.signal.aborted) {
        dispose(owner);
        setFailed(true);
      }
    });
  }

  async function apply() {
    if (!ready || !candidate || active.current !== ready.owner || applyLock.current) return;
    const latest = getLatestState() || state;
    const target = ready.owner.scope;
    if (scope(latest, playing)?.key !== target.key) { close(); return; }
    applyLock.current = true;
    close(true);
    try {
      await runCommand(dispatch, latest, "effect.add", { clipId: target.clipId, effectId, params }, {
        retryConflict: false, ignoreOlderRevision: true,
        isCurrent: () => {
          const current = getLatestState();
          return current?.currentId === target.projectId && current.project?.sequence.id === target.sequenceId;
        },
      });
    } finally { applyLock.current = false; }
  }

  return { available: !!eligible, open: valid, failed, ready: !!ready, candidate, setCandidate,
    url: ready ? (candidate ? ready.trial : ready.current) : null, trigger, start, close, apply };
}
