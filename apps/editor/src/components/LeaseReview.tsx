import { useEffect, useRef, useState } from "react";
import { Play, Square, X } from "lucide-react";
import { tr, useLocale } from "../i18n";
import type { EditLeaseReview, LeaseImpactRange } from "../lib/api";
import { AUDITION_RANGE_EVENT, CANCEL_AUDITION_EVENT, type TranscriptAudition } from "../lib/transcript";
import { useEditor } from "../store/editor";
import { playbackEndSecs } from "./playerUtils";
import { fmtTimePrecise } from "./timeline/util";

function kindName(kind: LeaseImpactRange["kind"]) {
  return kind === "audio" ? tr("音频") : kind === "visual" ? tr("画面") : tr("画面与音频");
}

/** Replay the current sequence only. Historical extents are not seek targets. */
function ImpactRanges({ review, expired }: { review: EditLeaseReview; expired: boolean }) {
  const { state } = useEditor({ subscribeToClock: false });
  const { project } = state;
  const { impact } = review;
  const [playing, setPlaying] = useState<number | null>(null);
  const ownsAudition = useRef(false);
  const current = !expired && !state.opening && state.currentId === review.projectId &&
    state.editLock?.leaseId === review.leaseId && project?.projectId === review.projectId &&
    state.revision === review.revision && project.revision === review.revision;
  const matches = current && !!impact?.sequenceId && project.sequence.id === impact.sequenceId;
  const end = matches ? playbackEndSecs(project.sequence.tracks) : 0;

  // The shared player owns the clock, pause, blur and exact stop boundary.
  // Cancel only our own playback when the panel closes or its lease goes stale.
  useEffect(() => () => {
    if (ownsAudition.current) window.dispatchEvent(new Event(CANCEL_AUDITION_EVENT));
  }, [matches]);

  if (!current) return <p className="lease-impact__warning">{tr("工程已变化，请重新查看修改。")}</p>;
  if (!impact || impact.status === "unknown" || (impact.ranges.length > 0 && !matches))
    return <p>{tr("无法确定影响范围，请查看详情。")}</p>;
  if (impact.status === "known" && !impact.ranges.length)
    return <p>{tr("未发现音画变化。")}</p>;

  const audition = (index: number, start: number, stop: number) => {
    if (!matches || !project || state.scrubbing) return;
    if (playing === index) {
      window.dispatchEvent(new Event(CANCEL_AUDITION_EVENT));
      return;
    }
    const detail: TranscriptAudition = { projectId: review.projectId, revision: review.revision,
      sequenceId: project.sequence.id, start, end: stop,
      onActive: active => {
        ownsAudition.current = active;
        setPlaying(active ? index : null);
      },
    };
    window.dispatchEvent(new CustomEvent(AUDITION_RANGE_EVENT, { detail }));
  };

  return <>
    {impact.status === "partial" ? <p className="lease-impact__warning">{tr("仅能定位部分变化，请同时查看详情。")}</p> : null}
    {impact.ranges.length > 0 ? <>
      <strong>{tr("预计影响范围")}</strong>
      <ol className="lease-impact__ranges">
        {impact.ranges.map((range, index) => {
          const start = range.startMs / 1000, stop = Math.min(range.endMs / 1000, end);
          const playable = Number.isFinite(start) && Number.isFinite(stop) && start >= 0 && stop > start;
          const active = playing === index;
          const label = kindName(range.kind);
          const time = fmtTimePrecise(start) + " – " + fmtTimePrecise(range.endMs / 1000);
          return <li key={index}>
            <button type="button" disabled={!playable || state.scrubbing}
              aria-label={`${active ? tr("停止") : tr("播放")} · ${label} · ${time}`}
              aria-pressed={active} onClick={() => audition(index, start, stop)}>
              {active ? <Square size={12} aria-hidden /> : <Play size={12} aria-hidden />}
              <span className="lease-impact__kind">{label}</span>
              <bdi dir="ltr">{time}</bdi>
            </button>
            {range.endMs / 1000 > end + .001 ? <small>{tr("超出当前片尾的部分无法回放。")}</small> : null}
          </li>;
        })}
      </ol>
    </> : null}
  </>;
}

export function LeaseReview({ review, expired, onClose }: {
  review: EditLeaseReview; expired: boolean; onClose: () => void;
}) {
  useLocale();
  return <section aria-label={tr("查看本次租约的修改")} className="agent-edit-lock__review">
    <div className="lease-impact__header">
      <span>{review.available ? tr("租约版本 {0} → {1}", review.acquiredRevision, review.revision)
        : tr("未记录此租约的起始版本。")}</span>
      <button type="button" className="cv-btn cv-btn--ghost cv-btn--sm" aria-label={tr("关闭")} onClick={onClose}>
        <X size={14} aria-hidden />
      </button>
    </div>
    {review.available ? <>
      {!review.changes.length ? <p>{tr("没有已提交的修改。")}</p> : <>
        <ImpactRanges review={review} expired={expired} />
        <details>
          <summary>{tr("详情")}</summary>
          <small>{tr("仅包含版本化编辑，不含重命名、导出或其他无版本操作。")}</small>
          <ol>
            {review.changes.map((change, index) => <li key={`${change.revision}:${index}`}>
              {tr("版本 {0} → {1} · 命令 {2} · {3} 个对象", change.previousRevision, change.revision, change.commandId || "—", change.entityCount)}
              <div>{change.entityKinds.map(kind => `${kind.type}: ${kind.change} ×${kind.count}`).join(" · ")}</div>
            </li>)}
          </ol>
          {review.hasMore ? <p>{tr("仅显示最近的修改。")}</p> : null}
        </details>
      </>}
    </> : null}
  </section>;
}
