"""Read-only, frame-clock sample recommendations for one authored title path.

This is not a pixel measurement or a visual acceptance gate.
"""
from __future__ import annotations

from fractions import Fraction
import math

from cutvoke.domain.keyframes import evaluate
from cutvoke.domain.rational import Rational
from cutvoke.domain.spatial_path import resolve

MAX_HOLD_FRAMES = 12000
# Avoid wasting image slots on arithmetic roundoff in a constant path.
_TIE_EPSILON = 1e-9


def _seconds(value):
    if isinstance(value, dict):
        if set(value) != {"num", "den"} or any(type(v) not in (str, int) for v in value.values()):
            raise ValueError("invalid rational seconds")
        if int(value["den"]) <= 0:
            raise ValueError("rational seconds denominator must be positive")
        return Rational.from_json(**value).to_fraction()
    if isinstance(value, bool) or not isinstance(value, (float, int)):
        raise ValueError("hold bounds require seconds or exact rational seconds")
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("hold bounds must be finite")
    return Fraction(str(value))


def title_path_samples(project, clip_id, hold_start, hold_end, frame_time):
    """Suggest at most four frames from the explicit half-open hold interval.

    Evaluate every eligible frame's *authored horizontal spatial-path anchor*
    with the engine's resolver. Render nothing, infer no intent or verdict.
    frame_time is the existing preview frame-clock selector.
    """
    seq = project.sequence

    def find(snapshot):
        matches = [(track, clip) for track in snapshot.sequence.tracks
                   for clip in track.clips if clip.id == clip_id]
        if len(matches) != 1:
            raise ValueError("clipId must identify one clip in the active sequence")
        return matches[0]

    track, clip = find(project)
    if track.kind != "text" or not track.visible or clip.hidden or not clip.motion_path:
        raise ValueError("a visible title with a saved spatial motion path is required")
    if (clip.property_links or clip.property_overrides or clip.sequence_ref or clip.nested
            or clip.compositing or clip.speed_curve is not None or clip.freeze_at is not None
            or len(clip.effects) != 1 or clip.effects[0].get("effectId") != "cutvoke.text"
            or getattr(clip, "_essential_overrides", ())):
        raise ValueError("unsupported title composition or linked/overridden path; inspect manually")
    start, end = _seconds(hold_start), _seconds(hold_end)
    clip_start, clip_end = clip.timeline_start.to_fraction(), clip.timeline_end.to_fraction()
    if not 0 <= clip_start <= start < end <= clip_end:
        raise ValueError("explicit hold must be inside the title clip with exclusive end")
    fps = seq.fps.to_fraction()
    if fps <= 0:
        raise ValueError("sequence frame rate must be positive")
    first, stop = math.ceil(start * fps), math.ceil(end * fps)
    if first >= stop:
        raise ValueError("no frame starts within the explicit hold")
    if stop - first > MAX_HOLD_FRAMES:
        raise ValueError(f"hold exceeds {MAX_HOLD_FRAMES} frames; narrow the interval explicitly")

    # Reuse the renderer's saved path clock, including source trim, speed origin,
    # roving and temporal easing; do not sample only saved knot values.
    _, resolved = find(resolve(project))
    lane = resolved.keyframes["x"]
    values = []
    for index in range(first, stop):
        local = Fraction(index, 1) / fps - clip_start
        try:
            x = evaluate(lane, Rational.of(local.numerator, local.denominator))
        except (OverflowError, ZeroDivisionError) as exc:
            raise ValueError("path clock cannot be evaluated safely") from exc
        if not math.isfinite(x):
            raise ValueError("path anchor is not finite")
        values.append((index, x))
    minimum, maximum = min(x for _, x in values), max(x for _, x in values)
    min_index = next(index for index, x in values if x <= minimum + _TIE_EPSILON)
    max_index = next(index for index, x in values if x >= maximum - _TIE_EPSILON)

    reasons = {}
    for index, reason in ((first, "firstHoldFrame"), (stop - 1, "lastHoldFrame"),
                          (min_index, "minimumAuthoredX"), (max_index, "maximumAuthoredX")):
        reasons.setdefault(index, []).append(reason)
    samples = []
    for index in sorted(reasons):
        stamp = Fraction(index, 1) / fps
        upper = min(end, Fraction(index + 1, 1) / fps)
        try:
            # Request an interior point to avoid half-open coverage errors from
            # binary/decimal conversion at exact clip/frame boundaries.
            at = float((stamp + upper) / 2)
            if not math.isfinite(at) or not max(start, stamp) <= Fraction(str(at)) < upper:
                raise ValueError("hold contains a frame time that cannot be represented safely")
            snapped, _ = frame_time(seq, at)
            if not math.isfinite(snapped) or round(snapped * float(fps)) != index:
                raise ValueError("hold frame cannot be requested safely on the preview clock")
        except (OverflowError, ZeroDivisionError) as exc:
            raise ValueError("hold frame cannot be represented safely") from exc
        samples.append({"frameIndex": index,
                        "frameTime": Rational.of(stamp.numerator, stamp.denominator).to_json(),
                        "requestTime": at, "reasons": reasons[index],
                        "authoredAnchorX": values[index - first][1]})

    # Existing preview_frames limits: width 160..1920, derived height <=3840.
    if seq.width <= 0 or seq.height <= 0:
        raise ValueError("invalid sequence canvas dimensions")
    width = min(960, max(160, seq.width), 3840 * seq.width // seq.height)
    if width < 160:
        raise ValueError("canvas aspect ratio is unsupported by preview_frames")
    return {
        "projectId": project.project_id, "revision": project.revision, "sequenceId": seq.id,
        "clipId": clip_id, "fps": seq.fps.to_json(),
        "holdStart": Rational.of(start.numerator, start.denominator).to_json(),
        "holdEnd": Rational.of(end.numerator, end.denominator).to_json(),
        "firstFrameIndex": first, "endFrameIndexExclusive": stop,
        "evaluatedAuthoredFrames": stop - first, "samples": samples,
        "previewCall": {"tool": "preview_frames", "arguments": {
            "projectId": project.project_id, "expectedRevision": project.revision,
            "times": [sample["requestTime"] for sample in samples], "width": width}},
        "limitations": "Authored horizontal spatial-path anchors only. No rendered pixels, typography, choreography, occlusion, or visual acceptance. Inspect the returned previewCall images and the matching absolute frame indices in a full export of the same revision and sequence FPS. For a range export or different output FPS, map the clock explicitly or inspect manually. Sample coverage is not full visual coverage.",
    }
