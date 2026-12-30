import { recordAudioClockReset, recordPreviewStop, type AudioClockResetReason, type PreviewStopReason, type PreviewStopSnapshot } from "../lib/previewStopEvidence";
import { InteractionStatus } from "./InteractionStatus";
import { InteractiveScene } from "./InteractiveScene";
import { InteractiveAudio } from "./InteractiveAudio";
import { msg, tr, useLocale } from "../i18n";
/** 播放器/预览面板（中区）：按需播放短时间窗 + 图片轮询降级。
    主路径：<video src=/api/v1/projects/{id}/preview-window>（含音频、空白、效果）。
    播放/暂停/停止操作 video；播放头拖动 → seek；时间码读 video.currentTime。
    降级：preview-media 失败（空工程/渲染失败）→ 回退 preview-frame 图片轮询。 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { Play, Pause, Square, SkipBack, ZoomIn, ZoomOut, ChevronLeft, ChevronRight, Scissors, Repeat, Flag, LoaderCircle } from "lucide-react";
import { useEditor, type AudioPlayheadPublication } from "../store/editor";
import { getLatestState, runCommand } from "../store/actions";
import { splitClip } from "../store/clipEdit";
import { TitleCanvasOverlay } from "./TitleCanvasOverlay";
import { hasLayerGraph } from "../lib/previewPreparation";
import { CaptionCanvasOverlay } from "./CaptionCanvasOverlay";
import { MaskCanvasOverlay } from "./MaskCanvasOverlay";
import { CropCanvasOverlay } from "./CropCanvasOverlay";
import { StickerCanvasOverlay } from "./StickerCanvasOverlay";
import { TransformCanvasOverlay } from "./TransformCanvasOverlay";
import { fpsToStep } from "../hooks/useKeyboardShortcuts";
import { fmtTime, fmtTimePrecise } from "./timeline/util";
import { findClipById, hasVideoCoverageAt, playbackEndSecs, rationalSeconds, secsToRational, PLAYER_RATIOS } from "./playerUtils";
import { RatioIcon } from "./playerIcons";
import { usePreviewFrame } from "./usePreviewFrame";
import { useReviewGuide } from "./useReviewGuide";
import { useFilterTrial } from "./useFilterTrial";
import { usePreviewPoster } from "./usePreviewPoster";
import { useVideoHandoff } from "./useVideoHandoff";
import { previewLoadSeekSite, recordPreviewPhase, seekPreviewVideo } from "../lib/previewSeekEvidence";
import { usePreviewSegments } from "./usePreviewSegments";
import { usePreviewPreload } from "./usePreviewPreload";
import { useTranscriptAudition } from "./useTranscriptAudition";
import { CANCEL_AUDITION_EVENT } from "../lib/transcript";
import { PreviewVideoPool } from "./PreviewVideoPool";
import { getEffectCatalog } from "../lib/effects";
import { fetchPreviewFrame } from "../lib/mediaApi";
import { previewContentKey as projectPreviewKey, type PreparedPreview } from "../lib/previewPreparation";

const FIT = "fit" as const;
type ZoomMode = typeof FIT | number;
type PlayMode = "video" | "image";
const PREVIEW_WINDOW_SECONDS = 2;

function contentToken(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function formatPreviewError(message: string | null): string {
  if (!message) return tr("连续预览和单帧预览都无法使用。请检查素材文件和效果依赖后重试。");
  const missingSource = message.match(/source file missing for clip .+?:\s*(.+)$/i);
  if (missingSource) {
    return tr("素材文件不存在：{0}。请在素材库重新链接该文件后重试。", missingSource[1]);
  }
  const missingLut = message.match(/imported LUT missing:\s*(.+)$/i);
  if (missingLut) {
    return tr("找不到已导入的 LUT 文件：{0}。请重新导入 LUT，或关闭对应效果后重试。", missingLut[1]);
  }
  if (/minterpolate|frame interpolation/i.test(message)) {
    return tr("当前 FFmpeg 不支持运动估算慢动作补帧。请关闭该片段的补帧选项后重试。");
  }
  return tr("预览渲染失败：{0}", message);
}

export function Player() {
  const locale = useLocale();
  const { state, dispatch } = useEditor();
  const { project, currentId, playhead } = state;
  const [mode, setMode] = useState<PlayMode>("video");
  const [nativeReady, setNativeReady] = useState(false);
  const [nativeAudioReady, setNativeAudioReady] = useState(false);
  const nativeAudioRef = useRef(false);
  nativeAudioRef.current = nativeAudioReady;
  const [playing, setPlaying] = useState(false);
  const [videoTime, setVideoTime] = useState(0);
  const [zoom, setZoom] = useState<ZoomMode>(FIT);
  const [ratio, setRatio] = useState<[number, number]>([16, 9]);
  const [buffering, setBuffering] = useState(false);
  const bufferingRef = useRef(buffering);
  bufferingRef.current = buffering;
  const [readyVideoUrl, setReadyVideoUrl] = useState<string | null>(null);
  const [frameGate, setFrameGate] = useState("");
  const [stageSize, setStageSize] = useState({ width: 640, height: 360 });
  const [loopEnabled, setLoopEnabled] = useState(false);
  const [showTitleSafeArea, setShowTitleSafeArea] = useState(false);
  const [showColorBefore, setShowColorBefore] = useState(false);
  const [backgroundPickerOpen, setBackgroundPickerOpen] = useState(false);
  const [backgroundDraft, setBackgroundDraft] = useState("#000000");
  const [backgroundSaving, setBackgroundSaving] = useState(false);
  const [sourceRestoreRevision, setSourceRestoreRevision] = useState(0);
  const [colorEffectIds, setColorEffectIds] = useState<Set<string>>(new Set());
  const [colorBeforeUrl, setColorBeforeUrl] = useState<string | null>(null);
  const [colorBeforeState, setColorBeforeState] = useState<"idle" | "loading" | "ok" | "error">("idle");
  const colorBeforeUrlRef = useRef<string | null>(null);
  const filterTrial = useFilterTrial(state, dispatch, playing, showColorBefore);
  const filterTrialGroup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (filterTrial.open) filterTrialGroup.current?.focus();
  }, [filterTrial.open]);
  const [loopIn, setLoopIn] = useState<number | null>(null);
  const [loopOut, setLoopOut] = useState<number | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const ordinaryPlayIntent = useRef(false);
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const nativeAudioClockRef = useRef<(() => number) | null>(null);
  const nativeAudioPositionRef = useRef<(() => number | null) | null>(null);
  const onNativeAudioPosition = useCallback((position: (() => number | null) | null) => { nativeAudioPositionRef.current = position; }, []);
  const onNativeAudioClock = useCallback((clock: (() => number) | null) => { nativeAudioClockRef.current = clock; }, []);
  const audioTransportRef = useRef({ active: false, time: 0, started: 0, clock: null as (() => number) | null, epoch: {} });
  const lastAudioPublication = useRef<{
    stamp: AudioPlayheadPublication; clockEpoch: object;
    scope: { projectId: string | null; source: string; mediaUrl: string; mode: PlayMode; previewIdentity: string; seekVersion: number };
    video: HTMLVideoElement; mediaSource: string; time: number;
  } | null>(null);
  // Native audio can consume a genuine composed-video ended event before
  // the mixer loses ownership. Retain the exact provenance for that fallback.
  const pendingNativeEnd = useRef<{
    video: HTMLVideoElement; mediaSource: string; source: string; start: number; end: number;
    seekVersion: number; transportEpoch: object; scope: object;
  } | null>(null);
  const recoverNativeEnd = useRef<(ownedPrepared?: boolean) => void>(() => {});
  const playheadSeekVersionRef = useRef(state.playheadSeekVersion);
  playheadSeekVersionRef.current = state.playheadSeekVersion;
  const scrubbingRef = useRef(state.scrubbing);
  scrubbingRef.current = state.scrubbing;
  const scrubPausedVideoRef = useRef<HTMLVideoElement | null>(null);
  const playheadRef = useRef(playhead);
  playheadRef.current = playhead;
  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;
  const pauseStatusRef = useRef(tr("已暂停"));
  const suppressSeek = useRef(false);
  const reportedVideoTimeRef = useRef(0);
  const loopRef = useRef({ enabled: false, in: null as number | null, out: null as number | null });
  loopRef.current = { enabled: loopEnabled, in: loopIn, out: loopOut };

  const tracks = project?.sequence.tracks || [];
  const selectedTrackLocked = !!tracks.find((track) => track.id === state.selection?.trackId)?.locked;
  const mediaEndSecs = useMemo(() => playbackEndSecs(tracks), [tracks, locale]);
  // 基础预览视频不包含字幕：字幕修改只更新 Canvas 叠层，不能因 revision
  // 改变而重新挂载 <video>、打断当前播放。画面/音频轨道变化才换 key 重载视频。
  const priorPreviewKey = useRef<{ visual: string; key: string } | null>(null);
  const previewContentKey = useMemo(() => {
    if (!project) return projectPreviewKey(project);
    const base = structuredClone(project);
    for (const sequence of [base.sequence, ...(base.sequences || [])]) for (const track of sequence.tracks)
      for (const clip of track.clips) { clip.volume = { num: "1", den: "1" }; clip.fadeIn = clip.fadeOut = { num: "0", den: "1" }; }
    const visual = projectPreviewKey(base), actual = projectPreviewKey(project);
    const key = nativeAudioReady && priorPreviewKey.current?.visual === visual ? priorPreviewKey.current.key : actual;
    priorPreviewKey.current = { visual, key };
    return key;
  }, [project, locale, nativeAudioReady]);
  const previewTimelineToken = useMemo(() => contentToken(previewContentKey), [previewContentKey, locale]);
  // A live gain edit keeps the same visual key, but the background preparer
  // clears/replaces its audio-bearing result. Retain the matching decoded
  // immutable media instead of needlessly dropping playback back to windows.
  const decodedPrepared = useRef<PreparedPreview | null>(null);
  const offered = state.preparedPreview;
  const offeredMatches = offered?.projectId === currentId && offered.contentKey === previewContentKey && sourceRestoreRevision === 0;
  if (offeredMatches && readyVideoUrl === offered.url) decodedPrepared.current = offered;
  const retained = decodedPrepared.current;
  const retainPrepared = nativeAudioReady && sourceRestoreRevision === 0 &&
    retained?.projectId === currentId && retained.contentKey === previewContentKey;
  if (!offeredMatches && !retainPrepared) decodedPrepared.current = null;
  const prepared = retainPrepared ? retained : offered;
  const usePrepared = !!prepared && prepared.projectId === currentId &&
    prepared.contentKey === previewContentKey && sourceRestoreRevision === 0;
  useEffect(() => {
    if (!usePrepared || !prepared || prepared.url === offered?.url) return;
    const job = prepared.url.match(/\/preview-jobs\/([^/]+)\/media$/)?.[1];
    if (!job) return;
    const refresh = () => void fetch(`/api/v1/preview-jobs/${job}/keepalive`, { method: "POST" }).catch(() => {});
    refresh(); const timer = window.setInterval(refresh, 10000);
    return () => clearInterval(timer);
  }, [usePrepared, prepared?.url, offered?.url]);
  const [settledSeek, setSettledSeek] = useState(playhead);
  useEffect(() => {
    if (playingRef.current && !state.scrubbing) return;
    if (!state.scrubbing || usePrepared) {
      setSettledSeek(playhead);
      return;
    }
    // Moving the ruler stays immediate; expensive segment loads wait briefly
    // for the pointer to settle. Pointer release flushes the exact final time.
    const timer = window.setTimeout(() => setSettledSeek(playhead), 80);
    return () => window.clearTimeout(timer);
  }, [playhead, state.scrubbing, usePrepared]);
  const decodePlayhead = state.scrubbing && !usePrepared ? settledSeek : playhead;
  const decodePlayheadRef = useRef(decodePlayhead);
  decodePlayheadRef.current = decodePlayhead;
  const windowIndex = Math.floor(Math.min(Math.max(0, decodePlayhead), Math.max(0, mediaEndSecs - 0.001)) / PREVIEW_WINDOW_SECONDS);
  const windowStart = usePrepared ? 0 : windowIndex * PREVIEW_WINDOW_SECONDS;
  const windowEnd = usePrepared ? mediaEndSecs : Math.min(mediaEndSecs, windowStart + PREVIEW_WINDOW_SECONDS);
  const hasVideoMedia = tracks.some(
    (t) => (t.kind === "video" || t.kind === "text") && t.visible !== false && (t.clips || []).some((c) => !c.hidden),
  );
  const hasAudioMedia = tracks.some(
    (t) => t.kind === "audio" && t.visible !== false && !t.muted && (t.clips || []).some((c) => !c.hidden),
  );
  const hasRenderable = hasVideoMedia || hasAudioMedia;
  const videoUrl =
    usePrepared ? prepared.url : !state.opening && currentId && state.revision && hasRenderable
      ? `/api/v1/projects/${encodeURIComponent(currentId)}/preview-window?editorTitles=1&index=${windowIndex}&timeline=${previewTimelineToken}&restore=${sourceRestoreRevision}`
      : "";
  const previewIdentity = `${currentId}:${previewTimelineToken}:${sourceRestoreRevision}`;
  const cacheScope = `${currentId}:${previewContentKey}:${sourceRestoreRevision}`;
  const segments = usePreviewSegments(cacheScope, videoUrl, mode === "video" && !usePrepared,
    state.scrubbing || (hasVideoMedia && !playing && frameGate !== videoUrl));
  const mediaUrl = usePrepared ? videoUrl : segments.media?.url || "";
  const videoReady = readyVideoUrl === videoUrl;
  const preparing = !!videoUrl && mode === "video" && !videoReady;
  const noticeToken = useMemo(() => ({}), [videoUrl, preparing, buffering, locale]);
  const [loadingNotice, setLoadingNotice] = useState<object | null>(null);
  useEffect(() => {
    if (!preparing && !buffering) { setLoadingNotice(null); return; }
    const timer = window.setTimeout(() => setLoadingNotice(noticeToken), 200);
    return () => window.clearTimeout(timer);
  }, [preparing, buffering, noticeToken]);
  const showLoadingNotice = !nativeReady && (preparing || buffering) && loadingNotice === noticeToken;
  const { canvasRef: handoffCanvasRef, bindVideo, confirmFrame, holding } = useVideoHandoff({
    videoRef, identity: previewIdentity,
    source: videoUrl, active: mode === "video", playing,
    firstPresentationOnly: () => ownsNativePreparedHandoff(),
    canPresent: (video, mediaTime) => {
      if (!ownsNativePreparedHandoff()) return true;
      const transport = audioTransportRef.current;
      const target = Math.min(mediaEndSecs, transport.time + Math.max(0, transport.clock!() - transport.started));
      // Retain the outgoing picture until the new prepared decoder has
      // submitted an aligned frame, not merely a decoded time-zero frame.
      return video.dataset.previewSource === videoUrl && !video.seeking &&
        Math.abs(video.currentTime - target) <= .25 &&
        (mediaTime === undefined || Math.abs(mediaTime - target) <= .25);
    },
    onPresented: (source) => {
      setReadyVideoUrl(source);
      recordPreviewPhase("presented", videoRef.current, () => readSeekEvidence(videoRef.current));
      if (state.opening && usePrepared && source === prepared?.url && currentId &&
          (videoRef.current?.readyState || 0) >= 3) {
        dispatch({ type: "PROJECT_OPEN_READY", projectId: currentId });
      }
    },
  });
  const windowBoundsRef = useRef({ start: windowStart, end: windowEnd, source: videoUrl });
  windowBoundsRef.current = { start: windowStart, end: windowEnd, source: videoUrl };
  const publicationScope = useRef({
    projectId: currentId, source: videoUrl, mediaUrl, start: windowStart, end: windowEnd, mode, playing, scrubbing: state.scrubbing,
    previewIdentity, seekVersion: playheadSeekVersionRef.current,
  });
  const previousPublicationScope = publicationScope.current;
  const nativePreparedHandoff = useRef<{
    projectId: string; source: string; previewIdentity: string; clockEpoch: object; clock: () => number; seekVersion: number;
  } | null>(null);
  const preparedSeekResetEpoch = useRef<object | null>(null);
  // A same-project prepared source may replace a ready bounded decoder while
  // the native transport keeps running. The intervening React render no longer
  // has the old video publication scope, but it is not an explicit seek.
  if (previousPublicationScope.source !== videoUrl) {
    const transport = audioTransportRef.current, outgoing = videoRef.current;
    const eligible = currentId && usePrepared && ordinaryPlayIntent.current &&
      previousPublicationScope.projectId === currentId && previousPublicationScope.source.includes("/preview-window?") &&
      previousPublicationScope.mode === "video" && previousPublicationScope.playing &&
      previousPublicationScope.scrubbing === false && mode === "video" && playing && !state.scrubbing &&
      !loopRef.current.enabled && transport.active && transport.clock && nativeAudioRef.current &&
      transport.clock === nativeAudioClockRef.current && outgoing?.dataset.previewSource === previousPublicationScope.source &&
      outgoing.currentSrc;
    const sameSeek = previousPublicationScope.seekVersion === playheadSeekVersionRef.current;
    // A new prepared bind can report the explicit seek target before layout,
    // concealing its discontinuity from the old audio clock.
    if (eligible && !sameSeek) preparedSeekResetEpoch.current = transport.epoch;
    nativePreparedHandoff.current = eligible && sameSeek && transport.clock &&
      previousPublicationScope.previewIdentity === previewIdentity
      ? { projectId: currentId, source: videoUrl, previewIdentity, clockEpoch: transport.epoch,
        clock: transport.clock, seekVersion: playheadSeekVersionRef.current } : null;
  }
  const handoff = nativePreparedHandoff.current;
  if (handoff && (!ordinaryPlayIntent.current || !playing || state.scrubbing || loopRef.current.enabled ||
      handoff.projectId !== currentId || handoff.source !== videoUrl || handoff.previewIdentity !== previewIdentity ||
      handoff.seekVersion !== playheadSeekVersionRef.current ||
      handoff.clockEpoch !== audioTransportRef.current.epoch || handoff.clock !== nativeAudioClockRef.current ||
      !audioTransportRef.current.active || mode !== "video")) nativePreparedHandoff.current = null;
  if (previousPublicationScope.projectId !== currentId || previousPublicationScope.source !== videoUrl ||
      previousPublicationScope.mediaUrl !== mediaUrl || previousPublicationScope.start !== windowStart ||
      previousPublicationScope.end !== windowEnd || previousPublicationScope.mode !== mode ||
      previousPublicationScope.playing !== playing || previousPublicationScope.scrubbing !== state.scrubbing ||
      previousPublicationScope.previewIdentity !== previewIdentity || previousPublicationScope.seekVersion !== playheadSeekVersionRef.current) {
    publicationScope.current = {
      projectId: currentId, source: videoUrl, mediaUrl, start: windowStart, end: windowEnd, mode, playing, scrubbing: state.scrubbing,
      previewIdentity, seekVersion: playheadSeekVersionRef.current,
    };
  }
  const ownsNativePreparedHandoff = useCallback((allowEndpointWithoutReady = false) => {
    const hold = nativePreparedHandoff.current, transport = audioTransportRef.current, scope = publicationScope.current;
    return !!hold && ordinaryPlayIntent.current && playingRef.current && !scrubbingRef.current &&
      !loopRef.current.enabled && transport.active && (nativeAudioRef.current || allowEndpointWithoutReady) &&
      transport.epoch === hold.clockEpoch && transport.clock === hold.clock && nativeAudioClockRef.current === hold.clock &&
      playheadSeekVersionRef.current === hold.seekVersion && scope.mode === "video" &&
      scope.projectId === hold.projectId && scope.previewIdentity === hold.previewIdentity &&
      scope.source === hold.source && scope.mediaUrl === hold.source;
  }, []);
  const preparedEvidence = useRef(usePrepared);
  preparedEvidence.current = usePrepared;
  const readSeekEvidence = useCallback((video: HTMLVideoElement | null) => ({
    prepared: preparedEvidence.current, nativeAudioReady: nativeAudioRef.current,
    audioActive: audioTransportRef.current.active, playing: playingRef.current,
    audioAnchor: audioTransportRef.current.time, playhead: playheadRef.current,
    decodeTime: decodePlayheadRef.current, reportedTime: reportedVideoTimeRef.current,
    windowStart: windowBoundsRef.current.start, windowEnd: windowBoundsRef.current.end,
    sourceMatches: !!video && video.dataset.previewSource === windowBoundsRef.current.source,
  }), []);
  const hasOffer = !!offered;
  const warmedOffer = !!offeredMatches && readyVideoUrl === offered?.url;
  useEffect(() => {
    recordPreviewPhase("selection", videoRef.current, () => ({
      ...readSeekEvidence(videoRef.current), offered: hasOffer, matching: !!offeredMatches,
      retained: !!retainPrepared, warmedOffer, ready: videoReady, holding,
    }));
  }, [readSeekEvidence, hasOffer, offeredMatches, retainPrepared, warmedOffer, usePrepared, videoReady, holding, nativeAudioReady, playing, videoUrl]);
  // A visual-only fallback can keep the already committed native mix and
  // clock. A new image-mode play still uses the existing wall-clock path.
  const imageClockSequence = useRef(project?.sequence.id);
  imageClockSequence.current = project?.sequence.id;
  const imageClockOwner = useRef<{ projectId: string; sequenceId: string; epoch: object; clock: () => number; seekVersion: number } | null>(null);
  const ownsImageClock = useCallback(() => {
    const owner = imageClockOwner.current, transport = audioTransportRef.current;
    return !!owner && transport.active && transport.epoch === owner.epoch &&
      transport.clock === owner.clock && nativeAudioClockRef.current === owner.clock &&
      publicationScope.current.projectId === owner.projectId &&
      imageClockSequence.current === owner.sequenceId && playheadSeekVersionRef.current === owner.seekVersion &&
      playingRef.current && !scrubbingRef.current && !loopRef.current.enabled;
  }, []);
  const enterImageFallback = useCallback(() => {
    const transport = audioTransportRef.current, scope = publicationScope.current;
    if (scope.mode !== "video") return; // repeated decoder errors cannot retire the retained owner
    imageClockOwner.current = scope.projectId && imageClockSequence.current && transport.active &&
      transport.clock && transport.clock === nativeAudioClockRef.current && nativeAudioRef.current &&
      playingRef.current && !scrubbingRef.current && !loopRef.current.enabled
      ? { projectId: scope.projectId, sequenceId: imageClockSequence.current, epoch: transport.epoch, clock: transport.clock, seekVersion: playheadSeekVersionRef.current }
      : null;
    setMode("image");
  }, []);
  const auditionBoundary = useRef<(time: number) => number | null>(() => null);
  const resetAudioClock = useCallback((reason: AudioClockResetReason) => {
    const transport = audioTransportRef.current;
    const wasActive = transport.active;
    const mixerFailed = reason === "mixer-disabled" || reason === "startup-failed";
    const ownedPrepared = wasActive && mixerFailed && ownsNativePreparedHandoff(true);
    transport.active = false;
    if (wasActive) recordAudioClockReset(reason, () => ({
      anchor: transport.time, playhead: playheadRef.current, reportedTime: reportedVideoTimeRef.current,
      playing: playingRef.current, nativeReady: nativeAudioRef.current, scrubbing: scrubbingRef.current,
    }));
    if (wasActive) {
      if (mixerFailed) recoverNativeEnd.current(ownedPrepared);
      else pendingNativeEnd.current = null;
    }
  }, [ownsNativePreparedHandoff]);
  const audioPlaybackClock = useCallback((initialize = false, reset?: AudioClockResetReason) => {
    if (reset) { resetAudioClock(reset); return { time: playheadRef.current, playing: false }; }
    const bounded = (time: number, running: boolean) => {
      const end = auditionBoundary.current(time);
      return end === null ? { time, playing: running } : { time: end, playing: false };
    };
    // Deadline observation must consider eligible native media cursors as well as the
    // graph clock. They can differ across native media elements under load.
    const audibleTime = playingRef.current ? nativeAudioPositionRef.current?.() : null;
    if (audibleTime != null) {
      const end = auditionBoundary.current(audibleTime);
      if (end !== null) return { time: end, playing: false };
    }
    // With a ready native mix, audio owns the transport. Video decoding and
    // segment handoffs must not pause or rewind a healthy sound stream.
    if ((mode === "video" || ownsImageClock()) && (nativeAudioRef.current || audioTransportRef.current.active || (initialize && nativeAudioClockRef.current)) && playingRef.current && !scrubbingRef.current) {
      const transport = audioTransportRef.current;
      const source = nativeAudioClockRef.current;
      const now = source?.() ?? performance.now() / 1000;
      // Observers (publication, video and audition) must not start this clock before the
      // native-audio update gets its first frame and actually starts voices.
      if (!transport.active && !initialize) return { time: playheadRef.current, playing: false };
      if (!transport.active || transport.clock !== source) {
        const prior = transport.clock?.() ?? performance.now() / 1000;
        transport.time = transport.active ? transport.time + Math.max(0, prior - transport.started) : playheadRef.current;
        transport.active = true; transport.clock = source; transport.started = now; transport.epoch = {};
      }
      // Wall time can outrun the actual audio device under load. Use the
      // graph's clock so healthy voices are never repeatedly seeked forward.
      return bounded(Math.min(mediaEndSecs, transport.time + now - transport.started), true);
    }
    resetAudioClock("clock-fallback");
    if (scrubbingRef.current) return { time: playheadRef.current, playing: false };
    if (mode !== "video") return null;
    if (!playingRef.current) return { time: playheadRef.current, playing: false };
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.dataset.previewSource !== windowBoundsRef.current.source)
      return { time: playheadRef.current, playing: false };
    return bounded(windowBoundsRef.current.start + video.currentTime,
      !video.paused && !video.seeking && !bufferingRef.current && video.readyState >= 3);
  }, [mode, mediaEndSecs, resetAudioClock, ownsImageClock]);
  useEffect(() => {
    let frame = 0;
    const publish = () => {
      const clock = audioPlaybackClock();
      window.dispatchEvent(new CustomEvent("cutvoke:transport-clock", { detail: {
        time: clock?.time ?? playheadRef.current,
        playing: clock?.playing ?? false, end: mediaEndSecs,
      } }));
      frame = requestAnimationFrame(publish);
    };
    frame = requestAnimationFrame(publish);
    return () => cancelAnimationFrame(frame);
  }, [audioPlaybackClock, mediaEndSecs]);
  // Bounded decoder metadata/ref callbacks may arrive after a newer native
  // clock publication, while their React decode cursor is still stale. The
  // decoder is only a picture consumer in that committed native generation.
  // Do not extend this authority to an explicit seek or a different timeline.
  const nativeBoundedClockTime = useCallback((): number | null => {
    const latest = lastAudioPublication.current, transport = audioTransportRef.current, scope = publicationScope.current;
    if (!latest || !scope.projectId || !scope.mediaUrl || scope.mode !== "video" ||
        !scope.source.includes("/preview-window?") || !latest.scope.source.includes("/preview-window?") ||
        latest.scope.projectId !== scope.projectId || latest.scope.previewIdentity !== scope.previewIdentity ||
        latest.scope.mode !== "video" || latest.scope.seekVersion !== scope.seekVersion ||
        scope.seekVersion !== playheadSeekVersionRef.current || latest.stamp.seekVersion !== scope.seekVersion ||
        !playingRef.current || scrubbingRef.current || loopRef.current.enabled || !nativeAudioRef.current ||
        !transport.active || !transport.clock || transport.clock !== nativeAudioClockRef.current ||
        latest.clockEpoch !== transport.epoch || latest.time !== reportedVideoTimeRef.current ||
        !latest.scope.mediaUrl || latest.mediaSource !== new URL(latest.scope.mediaUrl, document.baseURI).href) return null;
    return latest.time;
  }, []);
  // The video pool can bind the previous blob before React commits its new
  // src. Native transport authority does not authorize seeking that decoder.
  const matchesBoundedDecoder = useCallback((video: HTMLVideoElement | null): boolean => {
    const scope = publicationScope.current;
    return !!video && !!scope.mediaUrl && video.dataset.previewSource === scope.source &&
      video.dataset.previewIdentity === scope.previewIdentity &&
      video.currentSrc === new URL(scope.mediaUrl, document.baseURI).href;
  }, []);
  // React can commit an older audio publication after the RAF has already
  // advanced the same clock. Provenance distinguishes that from seek intent.
  const isSupersededAudioPublication = useCallback((shown: AudioPlayheadPublication | undefined) => {
    const latest = lastAudioPublication.current, transport = audioTransportRef.current;
    return !!shown && !!latest && playingRef.current && !scrubbingRef.current && transport.active &&
      transport.clock === nativeAudioClockRef.current && transport.epoch === latest.clockEpoch &&
      ((latest.scope === publicationScope.current && latest.video === videoRef.current &&
        latest.video.dataset.previewSource === windowBoundsRef.current.source && latest.mediaSource === latest.video.currentSrc &&
        latest.time === reportedVideoTimeRef.current) || nativeBoundedClockTime() !== null) &&
      shown.seekVersion === playheadSeekVersionRef.current && shown.seekVersion === latest.stamp.seekVersion &&
      shown.epoch === latest.stamp.epoch && shown.ordinal < latest.stamp.ordinal;
  }, [nativeBoundedClockTime]);
  useLayoutEffect(() => {
    const resetEpoch = preparedSeekResetEpoch.current;
    preparedSeekResetEpoch.current = null;
    if (resetEpoch && audioTransportRef.current.epoch === resetEpoch) {
      resetAudioClock("playhead-layout");
      return;
    }
    if (mode === "video" && (isSupersededAudioPublication(state.audioPlayheadPublication) || ownsNativePreparedHandoff())) return;
    if (audioTransportRef.current.active && Math.abs(playhead - reportedVideoTimeRef.current) > .25)
      resetAudioClock("playhead-layout");
  }, [playhead, state.playheadSeekVersion, videoUrl, resetAudioClock, ownsNativePreparedHandoff]);
  const bindPreviewVideo = useCallback((video: HTMLVideoElement | null) => {
    if (video) video.muted = nativeAudioRef.current;
    if (video && video.readyState >= 1 && !ownsNativePreparedHandoff()) {
      const { start, end } = windowBoundsRef.current;
      const nativeTime = nativeBoundedClockTime();
      const target = nativeTime ?? Math.min(end, Math.max(start, decodePlayheadRef.current));
      if ((nativeTime === null || matchesBoundedDecoder(video)) && target >= start && target <= end && Math.abs(video.currentTime - (target - start)) > 0.03)
        seekPreviewVideo(video, target - start, "bind", () => readSeekEvidence(video));
      if (nativeTime === null) reportedVideoTimeRef.current = target;
    }
    bindVideo(video);
    if (video) recordPreviewPhase("bound", video, () => readSeekEvidence(video));
  }, [bindVideo, readSeekEvidence, ownsNativePreparedHandoff, nativeBoundedClockTime, matchesBoundedDecoder]);
  useEffect(() => { if (videoRef.current) videoRef.current.muted = nativeAudioReady; }, [nativeAudioReady]);
  useEffect(() => {
    const pause = () => { playingRef.current = false; setPlaying(false); videoRef.current?.pause(); };
    window.addEventListener("cutvoke:pause-for-edit", pause);
    return () => window.removeEventListener("cutvoke:pause-for-edit", pause);
  }, []);
  const previewTime = mode === "video" && playing && videoReady ? videoTime : playhead;
  const hasVideoCoverage = hasVideoCoverageAt(tracks, previewTime);
  const selectedClip = state.selection?.clipId ? findClipById(state, state.selection.clipId) : null;
  const selectedTrackVisible = tracks.find((track) => track.id === state.selection?.trackId)?.visible !== false;
  const selectedHasColor = !!selectedClip?.effects?.some(
    (effect) => effect.enabled !== false && colorEffectIds.has(effect.effectId),
  );
  const colorCompareAvailable = !!selectedClip && !selectedClip.hidden &&
    selectedTrackVisible && selectedHasColor &&
    previewTime >= rationalSeconds(selectedClip.timelineStart) &&
    previewTime < rationalSeconds(selectedClip.timelineEnd);
  const poster = usePreviewPoster({
    projectId: currentId, identity: videoUrl, scope: previewIdentity, time: playhead,
    aspect: (project?.sequence.width || 1920) / (project?.sequence.height || 1080),
    enabled: (preparing || state.scrubbing) && !usePrepared && hasVideoMedia && !state.opening,
    draft: state.scrubbing,
    onSettled: setFrameGate,
  });
  const posterUrl = poster?.url;
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => {
      const width = stage.clientWidth, height = stage.clientHeight;
      setStageSize((previous) => previous.width === width && previous.height === height
        ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    setReadyVideoUrl(null);
    setBuffering(false);
  }, [videoUrl]);
  // A ready native mixer owns the selected start even while its voices
  // are committing. Keep a decoded, paused video at that anchor rather
  // than playing and repeatedly seeking it back while the audio is pending.
  const nativeStartupHoldIntent = useRef<{
    video: HTMLVideoElement; source: string; mediaSource: string;
  } | null>(null);
  const startupHeldVideo = useRef<{
    video: HTMLVideoElement; source: string; mediaSource: string; seekVersion: number;
  } | null>(null);
  const requestVideoPlay = useCallback((video: HTMLVideoElement) => {
    const source = windowBoundsRef.current.source, intent = nativeStartupHoldIntent.current;
    if (video === videoRef.current && video.dataset.previewSource === source && video.currentSrc &&
        video.paused && video.readyState >= 2 && playingRef.current && !scrubbingRef.current &&
        intent?.video === video && intent.source === source && intent.mediaSource === video.currentSrc &&
        nativeAudioRef.current && !audioTransportRef.current.active) {
      startupHeldVideo.current = { video, source, mediaSource: video.currentSrc,
        seekVersion: playheadSeekVersionRef.current };
      return;
    }
    if (video === videoRef.current) nativeStartupHoldIntent.current = null;
    if (startupHeldVideo.current?.video === video) startupHeldVideo.current = null;
    void video.play().catch((error: unknown) => {
      // Pause/source changes abort pending play; decode failures use the image fallback.
      if (video !== videoRef.current || !(error instanceof DOMException) || error.name !== "NotAllowedError") return;
      playingRef.current = false;
      setPlaying(false);
      dispatchRef.current({ type: "STATUS_SET", severity: "warn",
        text: msg("浏览器尚未开始播放，请再点击播放") });
    });
  }, []);
  useEffect(() => {
    const held = startupHeldVideo.current, video = videoRef.current;
    if (!held) return;
    // A failed mixer must return the still-requested play to the decoder,
    // but never resurrect an obsolete request after source/seek/pause.
    if (!playingRef.current || scrubbingRef.current || mode !== "video" ||
        !video || video !== held.video || video.dataset.previewSource !== held.source ||
        windowBoundsRef.current.source !== held.source || video.currentSrc !== held.mediaSource ||
        held.seekVersion !== playheadSeekVersionRef.current) {
      startupHeldVideo.current = null;
      if (!playingRef.current || mode !== "video" || video !== held.video ||
          video.dataset.previewSource !== held.source || windowBoundsRef.current.source !== held.source ||
          video.currentSrc !== held.mediaSource) nativeStartupHoldIntent.current = null;
      return;
    }
    if (!nativeAudioReady && !audioTransportRef.current.active) requestVideoPlay(video);
  }, [playing, nativeAudioReady, mode, state.scrubbing, state.playheadSeekVersion, videoUrl, mediaUrl, requestVideoPlay]);
  const endPlay = useCallback(() => {
    ordinaryPlayIntent.current = false;
    nativePreparedHandoff.current = null;
    nativeStartupHoldIntent.current = null;
    startupHeldVideo.current = null;
    playingRef.current = false;
    setPlaying(false);
    setBuffering(false);
    pauseStatusRef.current = tr("播放结束");
    dispatchRef.current({ type: "STATUS_SET", severity: "ok", text: msg("播放结束") });
  }, []);

  // Read refs only when explicitly enabled by the acceptance observer. Never
  // invoke audioPlaybackClock here: reading it can initialize/stop transport.
  const stopEvidenceScope = useRef({ end: mediaEndSecs, prepared: usePrepared });
  stopEvidenceScope.current = { end: mediaEndSecs, prepared: usePrepared };
  const endPlayWithEvidence = useCallback((reason: PreviewStopReason,
    decision: () => Pick<PreviewStopSnapshot, "observedTime" | "decisionEnd" | "decisionWindowStart" | "decisionWindowEnd">) => {
    recordPreviewStop(reason, () => ({
      ...decision(), ...stopEvidenceScope.current, playhead: playheadRef.current,
      reportedVideoTime: reportedVideoTimeRef.current,
      windowStart: windowBoundsRef.current.start, windowEnd: windowBoundsRef.current.end,
      audioActive: audioTransportRef.current.active, audioAnchorTime: audioTransportRef.current.time,
      nativeAudioReady: nativeAudioRef.current, playing: playingRef.current,
    }));
    endPlay();
  }, [endPlay]);
  const onImageEnded = useCallback(() => endPlayWithEvidence("image-end", () => ({
    observedTime: null, decisionEnd: null, decisionWindowStart: null, decisionWindowEnd: null,
  })), [endPlayWithEvidence]);

  const retainedImagePlaybackClock = useCallback(() => {
    if (!ownsImageClock()) return null;
    const clock = audioPlaybackClock();
    if (clock?.playing) reportedVideoTimeRef.current = clock.time;
    return clock;
  }, [ownsImageClock, audioPlaybackClock]);

  const { frameUrl, frameState, frameError, scheduleFrame, reset: resetFrames } = usePreviewFrame({
    aspect: (project?.sequence.width || 1920) / (project?.sequence.height || 1080),
    projectId: currentId,
    active: mode === "image",
    playing: playing && !state.scrubbing,
    totalSecs: mediaEndSecs,
    playheadRef,
    dispatchRef,
    onEnded: onImageEnded,
    playbackClock: retainedImagePlaybackClock,
  });
  useEffect(() => {
    if (mode === "image" && currentId) scheduleFrame(decodePlayhead);
  }, [mode, currentId, decodePlayhead, scheduleFrame]);
  useEffect(() => {
    if (!segments.error || mode !== "video") return;
    recordPreviewPhase("fallback-segment", videoRef.current, () => readSeekEvidence(videoRef.current));
    enterImageFallback();
    dispatchRef.current({ type: "STATUS_SET", severity: "warn",
      text: msg("连续预览失败，已切换到单帧预览") });
  }, [segments.error, mode, readSeekEvidence, enterImageFallback]);

  useEffect(() => {
    const onAssetRestored = (event: Event) => {
      const path = (event as CustomEvent<{ path?: string }>).detail?.path;
      const isUsed = Boolean(path && project?.sequence.tracks.some((track) =>
        track.clips.some((clip) => clip.assetRef.sourcePath === path)));
      if (!isUsed) return;
      videoRef.current?.pause();
      setPlaying(false);
      setMode("video");
      resetFrames();
      // Force a new media element request after the original path becomes
      // available again; the project structure and its content token stay put.
      setSourceRestoreRevision((value) => value + 1);
      dispatchRef.current({ type: "PREPARED_PREVIEW_SET", preview: null });
      dispatchRef.current({ type: "STATUS_SET", severity: "ok",
        text: msg("素材已恢复，正在重新加载预览") });
    };
    window.addEventListener("cutvoke:asset-restored", onAssetRestored);
    return () => window.removeEventListener("cutvoke:asset-restored", onAssetRestored);
  }, [project, resetFrames]);

  useEffect(() => {
    let cancelled = false;
    void getEffectCatalog().then((specs) => {
      if (!cancelled) setColorEffectIds(new Set(specs.filter(
        (spec) => spec.browseCategory === "filter" || spec.browseCategory === "color",
      ).map((spec) => spec.effectId)));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const previous = colorBeforeUrlRef.current;
    if (previous) URL.revokeObjectURL(previous);
    colorBeforeUrlRef.current = null;
    setColorBeforeUrl(null);
    if (!showColorBefore || !colorCompareAvailable || !currentId || !selectedClip) {
      setColorBeforeState("idle");
      return;
    }
    let cancelled = false;
    setColorBeforeState("loading");
    void fetchPreviewFrame({
      projectId: currentId, t: previewTime, width: 960, height: 540,
      compareClipId: selectedClip.id,
    }).then((result) => {
      if (cancelled) {
        if (result.kind === "frame") URL.revokeObjectURL(result.url);
        return;
      }
      if (result.kind === "frame") {
        colorBeforeUrlRef.current = result.url;
        setColorBeforeUrl(result.url);
        setColorBeforeState("ok");
      } else {
        setColorBeforeState("error");
      }
    });
    return () => { cancelled = true; };
  }, [showColorBefore, colorCompareAvailable, currentId, selectedClip?.id,
      previewTime, state.revision]);

  useEffect(() => () => {
    if (colorBeforeUrlRef.current) URL.revokeObjectURL(colorBeforeUrlRef.current);
  }, []);

  // video 就绪 / 失败 → 切换主/降级模式
  const onVideoLoaded = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    if (event.currentTarget !== videoRef.current) return;
    // A queued seeked event can arrive after a newer seek has started.
    // While audio owns playback, don't rewind the pending seek to a stale render playhead.
    if (event.type === "seeked" && event.currentTarget.seeking && audioTransportRef.current.active &&
        playingRef.current && !scrubbingRef.current) return;
    const loop = loopRef.current, decoder = event.currentTarget;
    const validLoop = loop.enabled && loop.in != null && loop.out != null && loop.out > loop.in;
    // A late seeked/load event can arrive at the actual decoded extent
    // before the queued ended event. Never seek/play that exhausted decoder
    // while native audio owns a normal (non-loop) pass.
    if (!validLoop && audioTransportRef.current.active && playingRef.current && !scrubbingRef.current &&
        (decoder.ended || (Number.isFinite(decoder.duration) && decoder.duration > 0 &&
          decoder.currentTime >= decoder.duration - .001))) return;
    // The committed audio tick is the only cursor authority during this
    // handoff. Metadata/seek notifications can carry an older render position;
    // writing it here can both rewind video and reset a healthy native clock.
    if (ownsNativePreparedHandoff() && decoder.dataset.previewSource === windowBoundsRef.current.source) {
      if (decoder.readyState >= 2 && !decoder.seeking) confirmFrame(decoder);
      return;
    }
    setMode("video");
    const v = videoRef.current;
    if (!v || Number.isNaN(v.duration) || v.duration <= 0) return;
    const nativeTime = nativeBoundedClockTime();
    if (nativeTime !== null && !matchesBoundedDecoder(v)) return;
    const target = nativeTime ?? Math.min(windowEnd, Math.max(windowStart, decodePlayheadRef.current));
    if (target < windowStart || target > windowEnd) return;
    const localTarget = Math.max(0, target - windowStart);
    if (Math.abs(v.currentTime - localTarget) > 0.03) {
      try {
        seekPreviewVideo(v, localTarget, previewLoadSeekSite(event.type), () => readSeekEvidence(v));
      } catch {
        /* keep the decoded position if the browser rejects an early metadata seek */
      }
    }
    setVideoTime(target);
    if (nativeTime === null) reportedVideoTimeRef.current = target;
    if (v.readyState >= 2 && !v.seeking) confirmFrame(v);
    if (playingRef.current && !scrubbingRef.current && v.paused && target < mediaEndSecs - 0.01) requestVideoPlay(v);
  }, [mediaEndSecs, windowStart, windowEnd, requestVideoPlay, confirmFrame, readSeekEvidence, ownsNativePreparedHandoff, nativeBoundedClockTime, matchesBoundedDecoder]);
  const onVideoError = useCallback((video: HTMLVideoElement) => {
    if (video !== videoRef.current || video.dataset.previewSource !== videoUrl ||
        !video.error || video.error.code === 1) return;
    decodedPrepared.current = null;
    setReadyVideoUrl(null);
    if (state.opening && usePrepared) {
      recordPreviewPhase("fallback-open", video, () => readSeekEvidence(video));
      window.dispatchEvent(new CustomEvent("cutvoke:prepared-preview-error", { detail: { projectId: currentId } }));
      return;
    }
    recordPreviewPhase("fallback-video", video, () => readSeekEvidence(video));
    enterImageFallback();
    dispatchRef.current({ type: "STATUS_SET", severity: "warn",
      text: msg("连续预览失败，已切换到单帧预览") });
    scheduleFrame(playheadRef.current);
  }, [scheduleFrame, state.opening, usePrepared, currentId, videoUrl, readSeekEvidence, enterImageFallback]);
  const completeVideoEnd = useCallback((video: HTMLVideoElement) => {
    if (windowEnd < mediaEndSecs - 0.01) {
      setVideoTime(windowEnd);
      dispatchRef.current({ type: "PLAYHEAD_SET", source: "transport", t: windowEnd });
      return;
    }
    setVideoTime(mediaEndSecs);
    dispatchRef.current({ type: "PLAYHEAD_SET", source: "transport", t: mediaEndSecs });
    endPlayWithEvidence("video-ended", () => ({ observedTime: windowStart + video.currentTime,
      decisionEnd: mediaEndSecs, decisionWindowStart: windowStart, decisionWindowEnd: windowEnd }));
  }, [endPlayWithEvidence, mediaEndSecs, windowStart, windowEnd]);
  const onVideoEnded = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget, transport = audioTransportRef.current, bounds = windowBoundsRef.current;
    if (video !== videoRef.current || scrubbingRef.current) return;
    if (transport.active && playingRef.current) {
      if (video.ended && !video.seeking && video.currentSrc && video.dataset.previewSource === bounds.source)
        pendingNativeEnd.current = { video, mediaSource: video.currentSrc, source: bounds.source,
          start: bounds.start, end: bounds.end, seekVersion: playheadSeekVersionRef.current,
          transportEpoch: transport.epoch, scope: publicationScope.current };
      return;
    }
    pendingNativeEnd.current = null;
    completeVideoEnd(video);
  }, [completeVideoEnd]);
  recoverNativeEnd.current = (ownedPrepared = false) => {
    const pending = pendingNativeEnd.current;
    pendingNativeEnd.current = null; // One failure can consume only one ended transition.
    const video = videoRef.current, bounds = windowBoundsRef.current, transport = audioTransportRef.current;
    if (!playingRef.current || scrubbingRef.current || !video || mode !== "video") return;
    const witnessedEnd = !!pending && video === pending.video && pending.scope === publicationScope.current &&
      video.currentSrc === pending.mediaSource && video.dataset.previewSource === bounds.source &&
      pending.source === bounds.source && pending.start === bounds.start && pending.end === bounds.end &&
      pending.seekVersion === playheadSeekVersionRef.current && pending.transportEpoch === transport.epoch;
    const retainedPreparedEnd = ownedPrepared && handoffCanvasRef.current?.style.visibility === "visible" &&
      video.dataset.previewSource === bounds.source && video.dataset.previewIdentity === publicationScope.current.previewIdentity &&
      video.currentSrc === new URL(bounds.source, document.baseURI).href &&
      video.readyState >= 2 && video.paused && !video.seeking && video.ended &&
      Math.abs(bounds.start + video.currentTime - bounds.end) <= .25 && bounds.end >= mediaEndSecs - .01;
    if (!witnessedEnd) {
      if (!retainedPreparedEnd) return;
      // A prepared decoder can already be paused at EOF without emitting an
      // ended event. A failed native clock must return playback at the selected
      // cursor, not display the terminal frame or leave the old hold stranded.
      const target = Math.min(bounds.end, Math.max(bounds.start, decodePlayheadRef.current));
      nativePreparedHandoff.current = null;
      if (target < bounds.end - .03) {
        try { seekPreviewVideo(video, target - bounds.start, "external-sync", () => readSeekEvidence(video)); }
        catch { /* keep the retained picture until the decoder can seek */ }
        return; // Let the real seek/load event reveal and resume the fallback.
      }
    }
    // Preserve the legitimate witnessed logical end (or an already aligned
    // prepared endpoint) before the video clock can pull it backwards.
    playheadRef.current = reportedVideoTimeRef.current = bounds.end;
    completeVideoEnd(video);
    if (retainedPreparedEnd) confirmFrame(video);
  };
  useEffect(() => {
    const pending = pendingNativeEnd.current;
    if (pending && (pending.scope !== publicationScope.current ||
        pending.seekVersion !== playheadSeekVersionRef.current)) pendingNativeEnd.current = null;
  }, [playing, mode, state.scrubbing, state.playheadSeekVersion, videoUrl, mediaUrl, windowStart, windowEnd]);

  const onTimeUpdate = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    const v = event.currentTarget;
    if (v !== videoRef.current) return;
    if (scrubbingRef.current) return;
    // A ready native mix owns the start even before its asynchronous startup
    // commits. Preview video can already advance while the audio RAF is delayed.
    if ((nativeAudioRef.current || audioTransportRef.current.active) && playingRef.current) return;
    const absoluteTime = windowStart + v.currentTime;
    // A native preview can be stale or longer than the current editable sequence.
    // The editor's content boundary is authoritative for both playback and scrubbing.
    const lp = loopRef.current;
    // 循环区间：播放越过出点 → 回跳到入点（仅时视频主路径）
    const loopEnd = lp.in != null && lp.out != null
      ? Math.min(lp.out, mediaEndSecs)
      : null;
    if (mode === "video" && !v.paused && lp.enabled && lp.in != null && loopEnd != null && loopEnd > lp.in) {
      if (absoluteTime >= loopEnd) {
        if (lp.in >= windowStart && lp.in < windowEnd) seekPreviewVideo(v, lp.in - windowStart, "video-loop", () => readSeekEvidence(v));
        reportedVideoTimeRef.current = lp.in;
        setVideoTime(lp.in);
        dispatchRef.current({ type: "PLAYHEAD_SET", source: "transport", t: lp.in });
        return;
      }
    }
    if (!usePrepared && !v.paused && mediaEndSecs > 0 && absoluteTime >= mediaEndSecs - 0.01) {
      try {
        seekPreviewVideo(v, mediaEndSecs - windowStart, "video-end", () => readSeekEvidence(v));
      } catch {
        /* keep the current decoded frame if the media element rejects the exact end */
      }
      setVideoTime(mediaEndSecs);
      dispatchRef.current({ type: "PLAYHEAD_SET", source: "transport", t: mediaEndSecs });
      pauseStatusRef.current = tr("播放结束");
      v.pause();
      endPlayWithEvidence("video-time-end", () => ({ observedTime: absoluteTime,
        decisionEnd: mediaEndSecs, decisionWindowStart: windowStart, decisionWindowEnd: windowEnd }));
      return;
    }
    const boundedTime = Math.min(mediaEndSecs, Math.max(0, absoluteTime));
    setVideoTime(boundedTime);
    if (playingRef.current && Math.abs(playheadRef.current - reportedVideoTimeRef.current) > 0.25) return;
    reportedVideoTimeRef.current = boundedTime;
    if (playingRef.current || Math.abs(boundedTime - playheadRef.current) > 0.5) {
      suppressSeek.current = true;
      dispatchRef.current({ type: "PLAYHEAD_SET", source: "transport", t: boundedTime });
      suppressSeek.current = false;
    }
  }, [endPlayWithEvidence, mediaEndSecs, mode, windowStart, windowEnd, usePrepared, readSeekEvidence]);
  const onPlay = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    if (event.currentTarget !== videoRef.current) return;
    setShowColorBefore(false);
    pauseStatusRef.current = tr("已暂停");
    setPlaying(true);
    playingRef.current = true;
    if (event.currentTarget.readyState < 3) {
      setBuffering(true);
      dispatchRef.current({ type: "STATUS_SET", severity: "ok", text: msg("正在准备播放，请稍等…") });
    }
  }, []);
  const onPlaying = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    if (event.currentTarget !== videoRef.current) return;
    setBuffering(false);
    confirmFrame(event.currentTarget);
    dispatchRef.current({ type: "STATUS_SET", severity: "ok", text: msg("播放中") });
  }, [confirmFrame]);
  const onPause = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    if (event.currentTarget !== videoRef.current) return;
    if (audioTransportRef.current.active && playingRef.current) return;
    if (scrubPausedVideoRef.current === event.currentTarget) {
      scrubPausedVideoRef.current = null;
      return;
    }
    if (scrubbingRef.current) return;
    if (videoRef.current?.ended && windowEnd < mediaEndSecs - 0.01) return;
    setPlaying(false);
    playingRef.current = false;
    dispatchRef.current({ type: "STATUS_SET", severity: "ok", text: pauseStatusRef.current });
    pauseStatusRef.current = tr("已暂停");
  }, [windowEnd, mediaEndSecs]);
  const onWaiting = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    if (event.currentTarget !== videoRef.current) return;
    if (scrubbingRef.current) return;
    if (!playingRef.current || event.currentTarget.ended) { setBuffering(false); return; }
    setBuffering(true);
    dispatchRef.current({ type: "STATUS_SET", severity: "ok",
      text: event.currentTarget.readyState < 2 ? msg("正在准备播放，请稍等…") : msg("正在缓冲，请稍等…") });
  }, []);
  const onCanPlay = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    if (event.currentTarget !== videoRef.current) return;
    setBuffering(false);
    if (event.currentTarget.readyState >= 2 && !event.currentTarget.seeking) confirmFrame(event.currentTarget);
  }, [confirmFrame]);

  // 外部播放头变化（时间线拖动/逐帧）→ seek video
  useEffect(() => {
    const boundedPlayhead = Math.min(mediaEndSecs, Math.max(0, playhead));
    if (Math.abs(boundedPlayhead - playhead) > 0.001) {
      dispatchRef.current({ type: "PLAYHEAD_SET", source: "transport", t: boundedPlayhead });
    }
  }, [playhead, mediaEndSecs]);

  useEffect(() => {
    const v = videoRef.current;
    if (mode !== "video" || !v || suppressSeek.current) return;
    if (isSupersededAudioPublication(state.audioPlayheadPublication) || ownsNativePreparedHandoff()) return;
    const boundedPlayhead = Math.min(mediaEndSecs, Math.max(0, decodePlayhead));
    if (state.scrubbing && !usePrepared && decodePlayhead !== playhead) return;
    setVideoTime(boundedPlayhead);
    const externalSeek = Math.abs(boundedPlayhead - reportedVideoTimeRef.current) > 0.25;
    if ((!playingRef.current || externalSeek) &&
        boundedPlayhead >= windowStart && boundedPlayhead <= windowEnd) {
      try {
        if (Math.abs(v.currentTime - (boundedPlayhead - windowStart)) > 0.03) {
          seekPreviewVideo(v, Math.max(0, boundedPlayhead - windowStart), "external-sync", () => readSeekEvidence(v));
        }
        // An action may already have positioned the native video. Accept that
        // seek too, otherwise the playback guard rejects every subsequent tick.
        reportedVideoTimeRef.current = boundedPlayhead;
      } catch {
        /* ignore */
      }
    }
  }, [decodePlayhead, playhead, state.scrubbing, usePrepared, mediaEndSecs, mode, windowStart, windowEnd, readSeekEvidence, ownsNativePreparedHandoff]);

  // Publish once per decoded frame, rather than repainting the editor at the
  // display's 60/144Hz rate while a 30fps video is still showing the same frame.
  useEffect(() => {
    if (!playing || mode !== "video" || state.scrubbing || nativeAudioReady || audioTransportRef.current.active) return;
    const video = videoRef.current;
    if (!video) return;
    let frameId = 0;
    let stopped = false;
    let lastPublished = -Infinity;
    const hasFrameCallback = typeof video.requestVideoFrameCallback === "function";
    const schedule = () => {
      frameId = hasFrameCallback ? video.requestVideoFrameCallback(sync)
        : window.requestAnimationFrame(sync);
    };
    const sync = (now: number) => {
      if (stopped || video !== videoRef.current || video.paused) return;
      const current = Math.min(mediaEndSecs, Math.max(0, windowStart + video.currentTime));
      if (Math.abs(playheadRef.current - reportedVideoTimeRef.current) <= 0.25 &&
          (hasFrameCallback || now - lastPublished >= 1000 / 30)) {
        lastPublished = now;
        reportedVideoTimeRef.current = current;
        setVideoTime(current);
        if (Math.abs(current - playheadRef.current) > 1 / 240)
          dispatchRef.current({ type: "PLAYHEAD_SET", source: "transport", t: current });
      }
      schedule();
    };
    schedule();
    return () => {
      stopped = true;
      if (hasFrameCallback) video.cancelVideoFrameCallback(frameId);
      else window.cancelAnimationFrame(frameId);
    };
  }, [playing, mode, mediaEndSecs, windowStart, state.scrubbing, videoUrl, nativeAudioReady]);

  useEffect(() => {
    if (!playing || (!nativeAudioReady && !audioTransportRef.current.active) || state.scrubbing || mode !== "video") return;
    let frame = 0, lastPublished = -Infinity;
    const tick = (now: number) => {
      const clock = audioPlaybackClock();
      if (!playingRef.current) return; // A boundary/cancel may stop us inside the clock read.
      if (clock && now - lastPublished >= 1000 / 30) {
        lastPublished = now;
        let time = clock.time;
        const loop = loopRef.current;
        const validLoop = loop.enabled && loop.in != null && loop.out != null && loop.out > loop.in;
        if (validLoop && loop.in != null && loop.out != null && time >= Math.min(loop.out, mediaEndSecs)) {
          pendingNativeEnd.current = null;
          time = loop.in;
          const source = nativeAudioClockRef.current;
          audioTransportRef.current = { active: true, time, started: source?.() ?? performance.now() / 1000, clock: source, epoch: {} };
        }
        const video = videoRef.current, bounds = windowBoundsRef.current;
        let audioPublication: AudioPlayheadPublication | undefined;
        const transport = audioTransportRef.current;
        const prior = lastAudioPublication.current;
        const boundedNative = nativeBoundedClockTime() !== null;
        const decoderMatches = !boundedNative || matchesBoundedDecoder(video);
        if (clock.playing && transport.active && boundedNative && prior && !decoderMatches) {
          // A real native publication already established this generation.
          // Keep its proven decoder provenance while the replacement loads.
          audioPublication = { ...prior.stamp, ordinal: prior.stamp.ordinal + 1 };
          lastAudioPublication.current = { ...prior, stamp: audioPublication, time };
        } else if (clock.playing && transport.active && video && video.dataset.previewSource === bounds.source && video.currentSrc) {
          const scope = publicationScope.current, mediaSource = video.currentSrc;
          const previous = prior && (boundedNative || (prior.clockEpoch === transport.epoch && prior.scope === scope &&
            prior.video === video && prior.mediaSource === mediaSource)) ? prior.stamp : null;
          audioPublication = {
            epoch: previous?.epoch ?? {}, seekVersion: playheadSeekVersionRef.current,
            ordinal: (previous?.ordinal ?? 0) + 1,
          };
          lastAudioPublication.current = { stamp: audioPublication, clockEpoch: transport.epoch, scope, video, mediaSource, time };
        }
        reportedVideoTimeRef.current = time;
        setVideoTime(time);
        dispatchRef.current({ type: "PLAYHEAD_SET", source: "transport", t: time, audioPublication });
        const holdDecodedEnd = video && transport.active && !validLoop && (video.ended ||
          (Number.isFinite(video.duration) && video.duration > 0 && video.currentTime >= video.duration - .001));
        if (video && decoderMatches && !holdDecodedEnd && video.dataset.previewSource === bounds.source && video.readyState >= 2 && time >= bounds.start && time < bounds.end) {
          if (!video.seeking && Math.abs(video.currentTime - (time - bounds.start)) > .15)
            seekPreviewVideo(video, time - bounds.start, "audio-tick", () => readSeekEvidence(video));
          if (video.paused) requestVideoPlay(video);
          if (ownsNativePreparedHandoff() && !video.seeking) confirmFrame(video);
        }
        if (time >= mediaEndSecs) {
          // The prepared decoder can already be paused at EOF with no new
          // media event to release the retained picture. The last native
          // voice may have disappeared, but this transport epoch still owns
          // the endpoint. Retry only its aligned, currently bound decoder.
          const revealEndpoint = !!video && holdDecodedEnd &&
            ownsNativePreparedHandoff(true) && handoffCanvasRef.current?.style.visibility === "visible" &&
            video.dataset.previewSource === bounds.source &&
            video.dataset.previewIdentity === publicationScope.current.previewIdentity &&
            video.currentSrc === new URL(bounds.source, document.baseURI).href &&
            video.readyState >= 2 && !video.seeking && Math.abs(bounds.start + video.currentTime - time) <= .25;
          video?.pause();
          endPlayWithEvidence("audio-clock-end", () => ({ observedTime: time,
            decisionEnd: mediaEndSecs, decisionWindowStart: bounds.start, decisionWindowEnd: bounds.end }));
          if (revealEndpoint && video) confirmFrame(video);
          return;
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, nativeAudioReady, state.scrubbing, mode, audioPlaybackClock, mediaEndSecs, requestVideoPlay, endPlayWithEvidence, readSeekEvidence, ownsNativePreparedHandoff, confirmFrame, nativeBoundedClockTime, matchesBoundedDecoder]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || mode !== "video") return;
    if (state.scrubbing) {
      if (!video.paused) {
        scrubPausedVideoRef.current = video;
        video.pause();
      }
    } else if (playingRef.current && video.paused) requestVideoPlay(video);
  }, [state.scrubbing, videoUrl, mode, requestVideoPlay]);

  usePreviewPreload({
    cache: segments.cache, source: videoUrl, index: windowIndex,
    total: Math.ceil(mediaEndSecs / PREVIEW_WINDOW_SECONDS), playing,
    enabled: !usePrepared && mode === "video" && !state.scrubbing && !state.opening &&
      hasRenderable && (playing || nativeReady || videoReady || frameGate === videoUrl),
  });

  // 空格快捷键 → 播放/暂停
  const togglePlayRef = useRef<() => void>(() => {});
  useEffect(() => {
    const onToggle = () => togglePlayRef.current();
    const onPause = () => { if (playingRef.current) togglePlayRef.current(); };
    window.addEventListener("cutvoke:toggle-play", onToggle);
    window.addEventListener("cutvoke:pause-play", onPause);
    return () => {
      window.removeEventListener("cutvoke:toggle-play", onToggle);
      window.removeEventListener("cutvoke:pause-play", onPause);
    };
  }, []);

  // 切工程：重置状态与 video
  useEffect(() => {
    ordinaryPlayIntent.current = false;
    nativePreparedHandoff.current = null;
    nativeStartupHoldIntent.current = null;
    startupHeldVideo.current = null;
    setMode("video");
    setShowColorBefore(false);
    resetFrames();
    setPlaying(false);
    playingRef.current = false;
    setVideoTime(0);
    setSourceRestoreRevision(0);
    const v = videoRef.current;
    if (v) {
      v.pause();
      seekPreviewVideo(v, 0, "project-reset", () => readSeekEvidence(v));
    }
  }, [currentId, resetFrames, readSeekEvidence]);

  // 基础画面变化后重新尝试 video 模式；字幕更新不应让已降级的预览反复重试。
  useEffect(() => {
    setMode("video");
  }, [currentId, previewContentKey, sourceRestoreRevision]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const handleError = () => onVideoError(video);
    video.addEventListener("error", handleError);
    // A fast 4xx can fail the media request before React attaches its JSX event
    // handler. Check after the mode reset so an early error is not overwritten.
    if (video.error) handleError();
    return () => video.removeEventListener("error", handleError);
  }, [onVideoError, videoUrl, mode]);

  const togglePlay = (holdNativeStartup = false) => {
    if (!currentId || !project) return;
    if (!hasRenderable) {
      dispatch({
        type: "STATUS_SET",
        severity: "warn",
        text: msg("请先将视频、图片或音频素材放入可见轨道"),
      });
      return;
    }
    const v = videoRef.current;
    const bounds = windowBoundsRef.current;
    const pausePreparedHandoff = !!v && ownsNativePreparedHandoff() &&
      handoffCanvasRef.current?.style.visibility === "visible" &&
      v.dataset.previewSource === bounds.source &&
      v.dataset.previewIdentity === publicationScope.current.previewIdentity &&
      v.currentSrc === new URL(bounds.source, document.baseURI).href &&
      v.readyState >= 2 && !v.seeking;
    ordinaryPlayIntent.current = !playingRef.current && holdNativeStartup;
    nativePreparedHandoff.current = null;
    nativeStartupHoldIntent.current = null;
    startupHeldVideo.current = null;
    if (playingRef.current) {
      playingRef.current = false;
      audioTransportRef.current.active = false;
      setPlaying(false);
      v?.pause();
      // A previously exhausted or already-aligned prepared decoder may not
      // emit another load/seek event on pause. Reveal only this paused
      // handoff's decoded frame at the selected cursor.
      if (pausePreparedHandoff && v) {
        const target = Math.min(bounds.end, Math.max(bounds.start, decodePlayheadRef.current)) - bounds.start;
        try {
          if (Math.abs(v.currentTime - target) > .03)
            seekPreviewVideo(v, target, "external-sync", () => readSeekEvidence(v));
          if (!v.seeking && v.readyState >= 2 && Math.abs(v.currentTime - target) <= .03)
            confirmFrame(v);
        } catch {
          /* keep the retained picture until the decoder can seek */
        }
      }
      dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已暂停") });
      return;
    }
    // A known failed fallback with no usable frame is not a pending decode.
    // Keep the explicit retry available; it must not inherit a play request.
    if (mode === "image" && frameState === "error" && !frameUrl) {
      dispatch({ type: "STATUS_SET", severity: "warn", text: msg("预览不可用") });
      return;
    }
    if (mode === "video" && v) {
      if (v.paused) {
        if (mediaEndSecs <= 0) return;
        // Explicit seeks update the timeline before the decoder catches up.
        // A stale video cursor at its old endpoint must not restart from zero.
        if (playhead >= mediaEndSecs - 0.01) {
          if (windowStart === 0) seekPreviewVideo(v, 0, "play-restart", () => readSeekEvidence(v));
          reportedVideoTimeRef.current = 0;
          setVideoTime(0);
          dispatch({ type: "PLAYHEAD_SET", t: 0 });
          if (windowStart !== 0) {
            setPlaying(true);
            return;
          }
        }
        if (holdNativeStartup && v.readyState >= 2 && v.currentSrc &&
            v.dataset.previewSource === windowBoundsRef.current.source && nativeAudioRef.current &&
            !audioTransportRef.current.active) nativeStartupHoldIntent.current = {
          video: v, source: windowBoundsRef.current.source, mediaSource: v.currentSrc,
        };
        playingRef.current = true;
        setPlaying(true);
        requestVideoPlay(v);
      } else {
        pauseStatusRef.current = tr("已暂停");
        v.pause();
      }
      return;
    }
    if (playing) {
      setPlaying(false);
      dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已暂停") });
    }
    else {
      if (mediaEndSecs <= 0) return;
      if (playhead >= mediaEndSecs - 0.01) dispatch({ type: "PLAYHEAD_SET", t: 0 });
      setPlaying(true);
      dispatch({ type: "STATUS_SET", severity: "ok", text: msg("播放中") });
    }
  };
  togglePlayRef.current = () => {
    const wasPlaying = playingRef.current;
    if (!wasPlaying && filterTrial.open) filterTrial.close();
    window.dispatchEvent(new Event(CANCEL_AUDITION_EVENT));
    // Cancelling an active audition has already performed the requested pause.
    if (wasPlaying && !playingRef.current) {
      dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已暂停") });
      return;
    }
    togglePlay(true);
  };

  auditionBoundary.current = useTranscriptAudition({
    projectId: currentId, sequenceId: project?.sequence.id, revision: state.revision,
    end: mediaEndSecs, playhead, scrubbing: state.scrubbing, video: videoRef,
    windowStart, clock: audioPlaybackClock, deadlinePosition: () => playingRef.current ? nativeAudioPositionRef.current?.() ?? null : null, seekVersion: state.playheadSeekVersion,
    play: () => {
      // An audition is one bounded pass, including when a shorter transport
      // loop was already enabled. Update the ref before the next clock tick.
      loopRef.current.enabled = false;
      setLoopEnabled(false);
      togglePlay();
    },
    pause: () => {
      playingRef.current = false;
      audioTransportRef.current.active = false;
      setPlaying(false);
      videoRef.current?.pause();
    },
    seek: time => {
      playheadRef.current = time;
      reportedVideoTimeRef.current = time;
      setVideoTime(time);
      const video = videoRef.current;
      if (video && time >= windowStart && time <= windowEnd)
        seekPreviewVideo(video, time - windowStart, "audition", () => readSeekEvidence(video));
      dispatchRef.current({ type: "PLAYHEAD_SET", source: "transport", t: time });
    },
    onEnd: () => dispatchRef.current({ type: "STATUS_SET", severity: "ok", text: msg("已暂停") }),
  });

  const stop = () => {
    window.dispatchEvent(new Event(CANCEL_AUDITION_EVENT));
    playingRef.current = false;
    setPlaying(false);
    reportedVideoTimeRef.current = 0;
    const v = videoRef.current;
    if (mode === "video" && v) {
      if (!v.paused) pauseStatusRef.current = tr("已回到开头");
      v.pause();
      seekPreviewVideo(v, 0, "stop", () => readSeekEvidence(v));
    }
    dispatch({ type: "PLAYHEAD_SET", t: 0 });
    dispatch({ type: "STATUS_SET", severity: "ok", text: msg("已回到开头") });
  };

  const stepFrame = (dir: -1 | 1) => {
    window.dispatchEvent(new Event(CANCEL_AUDITION_EVENT));
    if (!currentId) return;
    playingRef.current = false;
    setPlaying(false);
    const step = fpsToStep(project?.sequence.fps);
    const next = Math.min(mediaEndSecs, Math.max(0, playhead + dir * step));
    dispatch({ type: "PLAYHEAD_SET", t: next });
    const v = videoRef.current;
    if (mode === "video" && v) {
      if (!v.paused) pauseStatusRef.current = tr("单帧预览");
      v.pause();
      setVideoTime(next);
      if (next >= windowStart && next < windowEnd) {
        try {
          seekPreviewVideo(v, next - windowStart, "frame-step", () => readSeekEvidence(v));
        } catch {
          /* ignore */
        }
      }
    }
    dispatch({ type: "STATUS_SET", severity: "ok", text: msg("单帧预览") });
  };

  const handleSplit = () => {
    if (state.editLock) return;
    const clipId = state.selection?.clipId;
    if (!currentId || !clipId) {
      dispatch({ type: "STATUS_SET", severity: "warn", text: msg("请先选中要分割的片段") });
      return;
    }
    if (selectedTrackLocked) {
      dispatch({ type: "STATUS_SET", severity: "warn", text: msg("所选片段所在轨道已锁定，解锁后才能分割") });
      return;
    }
    const clip = findClipById(state, clipId);
    if (!clip) return;
    const cs = rationalSeconds(clip.timelineStart);
    const ce = rationalSeconds(clip.timelineEnd);
    const at = previewTime;
    if (at > cs + 0.01 && at < ce - 0.01) {
      void splitClip(dispatch, state, { clipId, time: secsToRational(at) });
    } else {
      dispatch({ type: "STATUS_SET", severity: "warn", text: msg("播放头需在片段内部才能分割") });
    }
  };

  const cycleRatio = () =>
    setRatio((r) => {
      const idx = PLAYER_RATIOS.findIndex((x) => x.wh[0] === r[0] && x.wh[1] === r[1]);
      return PLAYER_RATIOS[(idx + 1) % PLAYER_RATIOS.length].wh;
    });

  const fittedWidth = Math.min(Math.max(1, stageSize.width - 16),
    Math.max(1, stageSize.height - 16) * ratio[0] / ratio[1]);
  const frameStyle: React.CSSProperties =
    zoom === FIT
      ? { width: fittedWidth, height: fittedWidth * ratio[1] / ratio[0] }
      : { width: `${640 * zoom}px`, height: `${360 * zoom}px`, aspectRatio: "auto" };

  const shownTime = previewTime;
  const totalDisplay = mediaEndSecs;
  const ratioLabel = PLAYER_RATIOS.find((x) => x.wh[0] === ratio[0] && x.wh[1] === ratio[1])?.label || "16:9";
  const canvasWidth = project?.sequence.width || 1920;
  const canvasHeight = project?.sequence.height || 1080;
  const [reviewGuideOpen, setReviewGuideOpen] = useState(false);
  const review = useReviewGuide(currentId || undefined, project?.sequence.id, project?.revision,
                                canvasWidth, canvasHeight);
  const canvasBackground = project?.sequence.backgroundColor || "#000000";
  const backgroundSwatches = [
    { name: tr("黑色"), color: "#000000" },
    { name: tr("白色"), color: "#FFFFFF" },
    { name: tr("深蓝灰"), color: "#29364A" },
    { name: tr("暖米白"), color: "#EFE7D8" },
    { name: tr("浅粉"), color: "#F1DDE3" },
  ];

  const saveCanvasBackground = async () => {
    if (backgroundSaving || !currentId || state.editLock) return;
    const latest = getLatestState() || state;
    setBackgroundSaving(true);
    try {
      const result = await runCommand(dispatch, latest, "sequence.background", {
        color: backgroundDraft.toUpperCase(),
      });
      if (result.ok) setBackgroundPickerOpen(false);
    } finally {
      setBackgroundSaving(false);
    }
  };

  return (
    <section className="player" data-native-preview={nativeReady}>
      <div className="player__stage" ref={stageRef}>
        <div className="player__canvas-frame" style={{ ...frameStyle, backgroundColor: canvasBackground }} aria-label={tr("预览画面")} aria-busy={preparing || buffering}>
          <canvas ref={handoffCanvasRef} className="player__continuity-frame" aria-hidden="true" />
          {!videoUrl ? (
            <div className="player__placeholder">{tr("暂无可播放片段：导入素材并拖到时间线后此处显示预览")}</div>
          ) : mode === "video" ? (
            <>
              <PreviewVideoPool key={cacheScope} source={videoUrl} src={mediaUrl}
                bytes={usePrepared ? 0 : segments.media?.bytes || 0} identity={previewIdentity}
                visible={hasVideoCoverage} bindVideo={bindPreviewVideo}
                events={{ onLoadedMetadata: onVideoLoaded, onLoadedData: onVideoLoaded,
                  onTimeUpdate, onPlay, onPlaying, onPause, onEnded: onVideoEnded,
                  onWaiting, onCanPlay, onSeeked: onVideoLoaded,
                  onError: event => onVideoError(event.currentTarget) }} />
              {(preparing || state.scrubbing) && posterUrl ? (
                <img className="player__poster" data-preview-time={poster?.time} src={posterUrl} alt={tr("预览首帧")} draggable={false} />
              ) : null}
              {!hasVideoMedia ? <div className="player__placeholder">{tr("仅音频工程 · 画面为空")}</div> : null}
              {showLoadingNotice ? (
                <div className="player__loading-notice" role="status" aria-live="polite" aria-atomic="true">
                  <LoaderCircle className="player__loading-spinner" size={18} aria-hidden="true" />
                  <div className="player__loading-copy">
                    <strong>{preparing ? tr("正在准备预览…") : tr("播放缓冲中…")}</strong>
                    <span>{preparing
                      ? tr("{0}{1}", holding ? tr("已保留当前画面，正在加载目标位置。") : posterUrl ? tr("首帧已显示，正在准备连续预览。") : tr("正在加载当前位置的画面，请稍等。"), playing ? tr("准备完成后自动播放。") : tr("准备完成后即可播放。"))
                      : tr("正在加载后续画面，请稍等。")}</span>
                  </div>
                  {preparing && playing ? (
                    <button type="button" className="tool-btn player__loading-cancel" aria-label={tr("取消等待播放")}
                      onClick={() => {
                        playingRef.current = false;
                        setPlaying(false);
                        videoRef.current?.pause();
                        dispatchRef.current({ type: "STATUS_SET", severity: "ok", text: msg("已取消自动播放") });
                      }}>{tr("取消")}</button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : frameUrl && frameState !== "empty" ? (
            <>
              <img src={frameUrl} alt={tr("时间线预览帧")} draggable={false} />
              {frameState === "error" ? (
                <div className="player__loading-notice" role="alert">
                  <span>{formatPreviewError(frameError)}</span>
                  <button type="button" className="tool-btn" onClick={() => {
                    resetFrames(); scheduleFrame(playheadRef.current);
                  }}>{tr("重试预览")}</button>
                </div>
              ) : null}
            </>
          ) : frameState === "empty" ? (
            <div className="player__placeholder">{tr("该时刻无片段（黑帧）")}</div>
          ) : frameState === "loading" ? (
            <div className="cv-loading">{tr("加载预览…")}</div>
          ) : (
            <div className="player__preview-error" role="alert">
              <strong>{tr("预览不可用")}</strong>
              <span>{formatPreviewError(frameError)}</span>
              <button type="button" className="tool-btn"
                onClick={() => {
                  resetFrames();
                  scheduleFrame(playheadRef.current);
                }}>{tr("重试预览")}</button>
            </div>
          )}
          {videoUrl && mode !== "video" ? <span className="player__mode-badge">{tr("预览降级：图片")}</span> : null}
          {showColorBefore && colorBeforeState === "ok" && colorBeforeUrl ? (
            <>
              <img className="player__compare-frame" src={colorBeforeUrl}
                alt={tr("所选片段调色前画面")} draggable={false} />
              <span className="player__compare-label">{tr("调色前")}</span>
            </>
          ) : null}
          {showColorBefore && colorBeforeState === "loading" ? (
            <span className="player__compare-label">{tr("正在生成调色前画面…")}</span>
          ) : null}
          {!state.opening && currentId && !showColorBefore && mode === "video" ? <InteractiveScene playing={playing} onReady={setNativeReady} /> : null}
          {!state.opening && currentId ? <InteractiveAudio playing={playing} transportMode={mode === "image" && ownsImageClock() ? "video" : mode} onReady={setNativeAudioReady} playbackClock={audioPlaybackClock} onClockSource={onNativeAudioClock} onPositionSource={onNativeAudioPosition} /> : null}
          <InteractionStatus />
          {filterTrial.url ? <img className="player__filter-trial-frame" src={filterTrial.url}
            alt={filterTrial.candidate ? tr("试用") : tr("当前")} draggable={false} /> : null}
          <div className="player__editable-overlays" inert={!!filterTrial.url}>
            <TransformCanvasOverlay />
            <MaskCanvasOverlay />
            <StickerCanvasOverlay />
            <CropCanvasOverlay />
            {state.project && !hasLayerGraph(state.project.sequence) ? <TitleCanvasOverlay /> : null}
            <CaptionCanvasOverlay />
          </div>
          {review.shown && review.guide ? (
            <svg className="player__title-safe-area" viewBox={`0 0 ${canvasWidth} ${canvasHeight}`}
              preserveAspectRatio="xMidYMid meet" role="img" aria-label={tr("仅预览参考线")}>
              <image href={`data:image/png;base64,${review.guide.pngBase64}`}
                width={canvasWidth} height={canvasHeight} preserveAspectRatio="none" />
            </svg>
          ) : null}
          {showTitleSafeArea && currentId ? (
            <svg className="player__title-safe-area" viewBox={`0 0 ${canvasWidth} ${canvasHeight}`}
              preserveAspectRatio="xMidYMid meet" role="img"
              aria-label={tr("标题安全区四边各留百分之十，动作安全区四边各留百分之五")}>
              <rect className="player__safe-guide player__safe-guide--title" data-guide="title-safe"
                x={canvasWidth * 0.1} y={canvasHeight * 0.1}
                width={canvasWidth * 0.8} height={canvasHeight * 0.8} />
              <rect className="player__safe-guide player__safe-guide--action" data-guide="action-safe"
                x={canvasWidth * 0.05} y={canvasHeight * 0.05}
                width={canvasWidth * 0.9} height={canvasHeight * 0.9} />
            </svg>
          ) : null}
        </div>
      </div>

      {reviewGuideOpen && currentId ? (
        <div className="player__background-popover" role="dialog" aria-label={tr("仅预览参考线")}>
          <div className="player__background-heading">{tr("仅预览参考线")}</div>
          <p>{tr("选择与当前序列比例相同的透明 PNG。参考线不会出现在导出中。")}</p>
          <label>{tr("选择参考线 PNG")}
            <input type="file" accept="image/png,.png" disabled={review.busy}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void review.replace(file);
              }} />
          </label>
          <button type="button" disabled={!review.guide || review.busy} aria-pressed={review.shown}
            onClick={review.toggle}>{tr("显示参考线")}</button>
          <button type="button" disabled={!review.guide || review.busy}
            onClick={() => void review.replace(null)}>{tr("移除参考线")}</button>
          {review.error ? <p role="alert">{review.error}</p> : null}
        </div>
      ) : null}

      {backgroundPickerOpen && currentId ? (
        <div className="player__background-popover" role="dialog" aria-label={tr("画布背景设置")}>
          <div className="player__background-heading">{tr("画布背景")}</div>
          <div className="player__background-swatches" aria-label={tr("预设底色")}>
            {backgroundSwatches.map((swatch) => (
              <button key={swatch.color} type="button"
                className={`player__background-swatch${backgroundDraft.toUpperCase() === swatch.color ? " player__background-swatch--selected" : ""}`}
                style={{ backgroundColor: swatch.color }}
                aria-label={`${swatch.name} ${swatch.color}`}
                aria-pressed={backgroundDraft.toUpperCase() === swatch.color}
                onClick={() => setBackgroundDraft(swatch.color)} />
            ))}
          </div>
          <label className="player__background-custom">{tr("自定义颜色")}<input type="color" aria-label={tr("自定义画布背景颜色")} value={backgroundDraft}
              onChange={(event) => setBackgroundDraft(event.currentTarget.value.toUpperCase())} />
          </label>
          <div className="player__background-actions">
            <button type="button" className="tool-btn" onClick={() => setBackgroundPickerOpen(false)}>{tr("取消")}</button>
            <button type="button" className="tool-btn tool-btn--primary"
              onClick={() => void saveCanvasBackground()}
              disabled={backgroundSaving || !!state.editLock}>
              {backgroundSaving ? tr("保存中…") : tr("应用")}
            </button>
          </div>
        </div>
      ) : null}

      {filterTrial.open ? (
        <div className="player__filter-trial" role="dialog" aria-label={tr("试用黑白滤镜")}
          data-viewer-filter-trial="" tabIndex={-1} ref={filterTrialGroup}>
          {!filterTrial.ready ? <span role={filterTrial.failed ? "alert" : "status"}>
            {filterTrial.failed ? tr("无法生成滤镜预览") : tr("正在准备滤镜预览…")}
          </span> : <>
            <button type="button" className={`player__safe-toggle ${!filterTrial.candidate ? "player__safe-toggle--on" : ""}`}
              aria-pressed={!filterTrial.candidate} onClick={() => filterTrial.setCandidate(false)}>{tr("当前")}</button>
            <button type="button" className={`player__safe-toggle ${filterTrial.candidate ? "player__safe-toggle--on" : ""}`}
              aria-pressed={filterTrial.candidate} onClick={() => filterTrial.setCandidate(true)}>{tr("试用")}</button>
          </>}
          <button type="button" className="player__safe-toggle" disabled={!filterTrial.ready || !filterTrial.candidate}
            onClick={() => void filterTrial.apply()}>{tr("应用")}</button>
          <button type="button" className="player__safe-toggle" onClick={() => filterTrial.close(true)}>{tr("取消")}</button>
        </div>
      ) : null}
      <div className="player-controls">
        <button className="player__iconbtn" onClick={stop} title={tr("回到开头")} aria-label={tr("回到开头")}>
          <SkipBack size={16} />
        </button>
        <button className="player__play" onClick={() => togglePlayRef.current()} disabled={!currentId} aria-label={playing ? tr("暂停") : tr("播放")} aria-pressed={playing} aria-keyshortcuts="Space" title={playing ? tr("暂停（空格）") : tr("播放（空格）")}>
          {playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <button className="player__iconbtn" onClick={stop} disabled={!currentId} title={tr("停止（归零）")} aria-label={tr("停止")}>
          <Square size={15} />
        </button>
        <button className="player__iconbtn" onClick={() => stepFrame(-1)} disabled={!currentId} title={tr("上一帧")} aria-label={tr("上一帧")}>
          <ChevronLeft size={15} />
        </button>
        <span className="player-controls__time cv-mono">
          {fmtTimePrecise(shownTime)} / {fmtTime(totalDisplay)}
        </span>
        <button className="player__iconbtn" onClick={() => stepFrame(1)} disabled={!currentId} title={tr("下一帧")} aria-label={tr("下一帧")}>
          <ChevronRight size={15} />
        </button>
        <button
          className={`player__iconbtn player-controls__loop ${loopEnabled ? "player__iconbtn--on" : ""}`}
          onClick={() => setLoopEnabled((v) => !v)}
          disabled={!currentId}
          title={tr("循环播放区间")}
          aria-label={tr("循环播放区间")}
          aria-pressed={loopEnabled}
        >
          <Repeat size={14} />
        </button>
        <button className="player__iconbtn player-controls__loop" onClick={() => setLoopIn(shownTime)} disabled={!currentId} title={tr("设循环入点")} aria-label={tr("设循环入点")}>
          <Flag size={14} />
        </button>
        <button className="player__iconbtn player-controls__loop" onClick={() => setLoopOut(shownTime)} disabled={!currentId} title={tr("设循环出点")} aria-label={tr("设循环出点")}>
          <Flag size={14} className="player__icon-flag-out" />
        </button>
        {loopIn != null && loopOut != null ? (
          <span className="cv-mono player-controls__loop" style={{ fontSize: 11, color: "var(--text-dim)" }}>{tr("循环 ")}{fmtTime(loopIn)}–{fmtTime(loopOut)}
          </span>
        ) : null}
        <button
          className="player__iconbtn"
          onClick={handleSplit}
          disabled={!currentId || !state.selection?.clipId || selectedTrackLocked || !!state.editLock}
          title={selectedTrackLocked ? tr("所选片段所在轨道已锁定，解锁后才能分割") : tr("分割选中片段")}
          aria-label={tr("分割选中片段")}
        >
          <Scissors size={15} />
        </button>
        <span style={{ flex: 1 }} />
        {Math.max(canvasWidth, canvasHeight) > 640 ? (
          <span className="player__zoom-val player-controls__view"
            title={tr("高清预览，文字随编辑实时更新。")}>{tr("高清预览")}</span>
        ) : null}
        <button type="button"
          className={`player__safe-toggle ${showColorBefore ? "player__safe-toggle--on" : ""}`}
          onClick={() => {
            videoRef.current?.pause();
            setPlaying(false);
            setShowColorBefore((value) => !value);
          }}
          disabled={!currentId || !colorCompareAvailable}
          aria-label={tr("切换调色前后对比")} aria-pressed={showColorBefore}
          title={colorCompareAvailable ? tr("显示所选片段在当前时间点的调色前画面；再次点击返回成片画面")
            : tr("先选中有滤镜或调色效果的片段，并把播放头移到该片段内")}>
          {showColorBefore ? tr("调色前") : tr("前后对比")}
        </button>
        {filterTrial.available ? <button type="button" className="player__safe-toggle"
          ref={filterTrial.trigger} aria-expanded={filterTrial.open}
          onClick={() => filterTrial.open ? filterTrial.close(true) : filterTrial.start()}>
          {tr("试用黑白滤镜")}
        </button> : null}
        {showColorBefore && colorBeforeState === "error" ? (
          <span className="player__compare-error" role="alert">{tr("调色前预览失败")}</span>
        ) : null}
        <button className="player__iconbtn player-controls__view" onClick={cycleRatio} title={tr("画布比例（仅预览显示）")} aria-label={tr("切换画布比例")}>
          <RatioIcon r={ratio} />
          <span className="player__zoom-val player__ratio-val">{ratioLabel}</span>
        </button>
        <button type="button" className={`player__safe-toggle${backgroundPickerOpen ? " player__safe-toggle--on" : ""}`}
          onClick={() => {
            setBackgroundDraft(canvasBackground.toUpperCase());
            setBackgroundPickerOpen((open) => !open);
          }}
          disabled={!currentId || !!state.editLock}
          aria-label={tr("设置画布背景")} aria-expanded={backgroundPickerOpen}
          title={tr("设置透出区域与空白区域的画布底色")}>
          <span className="player__background-chip" style={{ backgroundColor: canvasBackground }} />{tr("背景")}</button>
        <button type="button" className={`player__safe-toggle ${review.shown ? "player__safe-toggle--on" : ""}`}
          disabled={!currentId} aria-expanded={reviewGuideOpen} aria-label={tr("仅预览参考线")}
          onClick={() => { setReviewGuideOpen((value) => !value); setBackgroundPickerOpen(false); }}>
          {tr("仅预览参考线")}
        </button>
        <button type="button" className={`player__safe-toggle ${showTitleSafeArea ? "player__safe-toggle--on" : ""}`}
          onClick={() => setShowTitleSafeArea((value) => !value)} disabled={!currentId}
          aria-label={tr("切换标题安全区")} aria-pressed={showTitleSafeArea}
          title={tr("显示或隐藏标题安全区（10%）与动作安全区（5%）；仅用于预览参考")}>{tr("安全区")}</button>
        <span className="player__zoom-bar player-controls__view">
          <button className="player__iconbtn" onClick={() => setZoom((z) => (z === FIT ? 0.5 : z === 0.5 ? 1.0 : z === 1.0 ? 1.5 : 0.5))} title={tr("缩小")} aria-label={tr("缩小")}>
            <ZoomOut size={14} />
          </button>
          <span className="player__zoom-val">{zoom === FIT ? tr("适应") : `${Math.round(zoom * 100)}%`}</span>
          <button className="player__iconbtn" onClick={() => setZoom((z) => (z === FIT ? 0.5 : z === 0.5 ? 1.0 : z === 1.0 ? 1.5 : FIT))} title={tr("放大")} aria-label={tr("放大")}>
            <ZoomIn size={14} />
          </button>
        </span>
      </div>
    </section>
  );
}
