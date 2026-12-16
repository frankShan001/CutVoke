"""Conservative lease-baseline comparison; no decoding, I/O, or payload output."""
from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict
from fractions import Fraction
from math import ceil, floor


SNAPSHOT_CHAR_LIMIT = 4_000_000
_MAX_ITEMS = 3_000
_MAX_RANGES = 100
_AUDIO_FIELDS = {
    "volume", "fadeIn", "fadeOut", "audioFadeOffset", "audioFadeDuration",
    "pitch", "preservePitch",
}
_CLIP_METADATA = {"linked", "attachedToClipId"}
_DUCKING = "cutvoke.fx.sidechainDuck"
_KNOWN_KINDS = {"video", "audio", "text", "caption"}


def unknown_impact(sequence_id: str | None = None) -> dict:
    return dict(sequenceId=sequence_id, status="unknown", metadataOnly=False, ranges=[])


def _by_id(items):
    indexed = {item["id"]: item for item in items}
    if len(indexed) != len(items) or len(indexed) > _MAX_ITEMS:
        raise ValueError("lease review item limit")
    return indexed


def _sequences(project):
    return _by_id(project.get("sequences") or [project["sequence"]])


def _keys(left, right):
    return {key for key in left.keys() | right.keys() if left.get(key) != right.get(key)}


def _time(value):
    return Fraction(int(value["num"]), int(value["den"])) * 1000


def _bounds(item, caption=False):
    start = _time(item["start" if caption else "timelineStart"])
    end = _time(item["end" if caption else "timelineEnd"])
    if end <= start or max(abs(start), abs(end)) > 2**53 - 2:
        raise ValueError("invalid lease review bounds")
    return start, end


def _mask(kind):
    # Muxed audio is possible on the video track; do not assume it is silent.
    return 1 if kind in {"text", "caption"} else 2 if kind == "audio" else 3


def _complex_clip(clip):
    return any(clip.get(k) for k in ("nested", "sequenceRef", "propertyLinks", "compositing")) or any(
        effect.get("effectId", "").startswith("cutvoke.transition.")
        for effect in clip.get("effects", [])
    )


def _unsupported_playback(clip):
    return (
        bool(clip.get("freezeAt") or clip.get("speedCurve") or clip.get("propertyOverrides")
             or clip.get("compositing"))
        or _time(clip["speed"]) != 1000
        or clip.get("frameInterpolation", "none") != "none"
        or any(effect.get("effectId") != "cutvoke.transform" for effect in clip.get("effects", []))
    )


def _plain_intervals(track, kind):
    """Track-local constant source clock; absent for effects/fades/overlaps."""
    intervals = []
    for clip in track.get("clips", []):
        if (clip.get("effects") or clip.get("keyframes") or clip.get("nested")
                or clip.get("sequenceRef") or clip.get("speedCurve")
                or clip.get("freezeAt") or clip.get("motionPath")
                or clip.get("compositing") or clip.get("propertyLinks")
                or clip.get("propertyOverrides") or clip.get("audioFadeDuration")
                or clip.get("frameInterpolation", "none") != "none"
                or _time(clip["speed"]) != 1000 or _time(clip["pitch"]) != 1000
                or _time(clip["fadeIn"]) or _time(clip["fadeOut"])):
            return None
        if clip.get("hidden") or not track.get("visible", True):
            continue
        start, end = _bounds(clip)
        source = (clip["assetRef"], _time(clip["sourceStart"]) - start, clip.get("role"))
        video = source if kind != "audio" else None
        audio = (
            (source, clip["volume"], clip["pitch"], clip["preservePitch"])
            if kind in {"video", "audio"} and not track.get("muted") else None
        )
        intervals.append((start, end, video, audio))
    intervals.sort(key=lambda row: row[0])
    if any(a[1] > b[0] for a, b in zip(intervals, intervals[1:])):
        return None
    return intervals


def _plain_diff(before, after):
    points = sorted({p for row in (*before, *after) for p in row[:2]})
    starts = [[row[0] for row in track] for track in (before, after)]
    for start, end in zip(points, points[1:]):
        def at(track, timestamps):
            i = bisect_right(timestamps, start) - 1
            return track[i][2:] if i >= 0 and start < track[i][1] else (None, None)
        a = at(before, starts[0])
        b = at(after, starts[1])
        mask = int(a[0] != b[0]) + 2 * int(a[1] != b[1])
        if mask:
            yield start, end, mask


def compare_review_snapshots(before: dict, after: dict) -> dict:
    """Describe possibly changed playback windows of the current active sequence.

    A range is not a decoded difference. Complex dependencies are deliberately
    not inferred, and removed tails outside the current timeline are not seeked.
    State equality does not attest to source-file or external effect bytes.
    """
    sequence_id = after.get("activeSequenceId")
    try:
        return _compare(before, after)
    except (ArithmeticError, KeyError, TypeError, ValueError, AttributeError, RecursionError):
        return unknown_impact(sequence_id)


def _compare(before, after):
    if before["projectId"] != after["projectId"]:
        return unknown_impact()
    seqs_a, seqs_b = _sequences(before), _sequences(after)
    seq_b = seqs_b.get(after.get("activeSequenceId"), next(iter(seqs_b.values())))
    seq_a = seqs_a.get(before.get("activeSequenceId"), next(iter(seqs_a.values())))
    seq_id = seq_b["id"]
    if seq_a["id"] != seq_id:
        return unknown_impact(seq_id)
    # This surface reviews one live timeline, not hidden alternate sequences.
    unknown = (
        any(seqs_a.get(k) != seqs_b.get(k) for k in (seqs_a.keys() | seqs_b.keys()) - {seq_id})
        or bool(_keys(before, after) - {
            "revision", "sequence", "sequences", "activeSequenceId", "name",
            "favorites", "recentEffects", "presets",
        })
    )
    changed = bool((_keys(before, after) - {"revision"}) or seq_a != seq_b)
    tracks_a = _by_id(seq_a.get("tracks", []))
    tracks_b = _by_id(seq_b.get("tracks", []))
    caps_a = _by_id(seq_a.get("captions", []))
    caps_b = _by_id(seq_b.get("captions", []))
    pairs = [(tracks_a, caps_a), (tracks_b, caps_b)]
    if any(sum(len(t.get("clips", [])) for t in tracks.values()) + len(caps) > _MAX_ITEMS
           for tracks, caps in pairs):
        return unknown_impact(seq_id)
    seq_keys = _keys(seq_a, seq_b)
    seqs = (seq_a, seq_b)
    routed_audio = any(
        seq.get("audioBuses") or seq.get("masterAudio") or any(
            track.get("audioMix") or any(
                effect.get("effectId") == _DUCKING
                for clip in track.get("clips", []) for effect in clip.get("effects", [])
            ) for track in seq.get("tracks", [])
        ) for seq in seqs
    )
    complex_tracks = {
        t["id"] for seq in seqs for t in seq.get("tracks", [])
        if any(_complex_clip(c) for c in t.get("clips", []))
    }
    multicam = any(seq.get("multicam") for seq in seqs)
    # Order matters for picture compositing. Do not guess which lanes overlap
    # once common tracks or clips have reordered.
    same_relative_order = lambda a, b: ([k for k in a if k in b] == [k for k in b if k in a])
    if not same_relative_order(tracks_a, tracks_b) or seq_keys - {"tracks", "captions", "markers", "name"}:
        return unknown_impact(seq_id)

    playback_end = max(
        [Fraction(0)]
        + [_bounds(c)[1] for t in tracks_b.values() for c in t.get("clips", [])]
        + [_bounds(c, True)[1] for c in caps_b.values()]
    )
    raw = []
    non_metadata = False

    def add_range(start, end, mask):
        nonlocal unknown
        if end > playback_end:
            unknown = True
        start, end = max(Fraction(0), start), min(playback_end, end)
        if start < end:
            raw.append((start, end, mask))

    def add(item, mask, caption=False):
        add_range(*_bounds(item, caption), mask)

    for key in tracks_a.keys() | tracks_b.keys():
        t_a, t_b = tracks_a.get(key, {}), tracks_b.get(key, {})
        if t_a == t_b:
            continue
        kind = (t_a or t_b)["kind"]
        if kind not in _KNOWN_KINDS or (t_a and t_b and t_a["kind"] != t_b["kind"]):
            unknown = True
            continue
        clips_a, clips_b = _by_id(t_a.get("clips", [])), _by_id(t_b.get("clips", []))
        if not same_relative_order(clips_a, clips_b):
            unknown = True
            continue
        t_keys = _keys(t_a, t_b) - {"clips", "id", "kind", "locked"}
        if t_keys - {"visible", "muted", "role", "audioMix"}:
            unknown = True
            continue
        if t_keys & {"role", "audioMix"} and (clips_a or clips_b):
            unknown = True
            continue
        playback_change = (
            bool(t_keys) or clips_a.keys() != clips_b.keys()
            or any(_keys(c, clips_b[k]) - _CLIP_METADATA
                   for k, c in clips_a.items() if k in clips_b)
        )
        if playback_change and (multicam or key in complex_tracks
                                or (routed_audio and kind in {"audio", "video"})):
            # These dependencies can carry effects beyond a clip's own span.
            unknown = True
            continue
        if playback_change and complex_tracks:
            # Keep independently placeable ranges; the other complex lanes
            # prevent claiming the resulting list is complete.
            unknown = True
        if kind in {"audio", "video"}:
            plain_a, plain_b = _plain_intervals(t_a, kind), _plain_intervals(t_b, kind)
            if plain_a is not None and plain_b is not None:
                non_metadata |= (
                    (t_a and t_b and bool(t_keys))
                    or bool(clips_a.keys() ^ clips_b.keys())
                    or any(_keys(clips_a[k], clips_b[k]) - _CLIP_METADATA
                           for k in clips_a.keys() & clips_b.keys())
                )
                for start, end, mask in _plain_diff(plain_a, plain_b):
                    add_range(start, end, mask)
                continue
        for cid in clips_a.keys() | clips_b.keys():
            a, b = clips_a.get(cid), clips_b.get(cid)
            c_keys = _keys(a or {}, b or {}) - _CLIP_METADATA
            mask = _mask(kind)
            if not c_keys and not (t_keys & {"visible", "muted"}):
                continue
            if "visible" not in t_keys and c_keys <= _AUDIO_FIELDS:
                mask &= 2
            non_metadata = True
            if any(clip is not None and _unsupported_playback(clip) for clip in (a, b)):
                unknown = True
                continue
            if t_a.get("muted", True) and t_b.get("muted", True):
                mask &= 1
            if not mask:
                continue
            for clip, t in ((a, t_a), (b, t_b)):
                if clip is not None and t.get("visible", True) and not clip.get("hidden"):
                    add(clip, mask)

    if not same_relative_order(caps_a, caps_b):
        unknown = True
    else:
        for key in caps_a.keys() | caps_b.keys():
            a, b = caps_a.get(key), caps_b.get(key)
            if a != b:
                non_metadata = True
                for caption in (a, b):
                    if caption is not None:
                        add(caption, 1, caption=True)

    # Sweep exact rational endpoints, then round outwards for the UI. Merge any
    # rounded neighbors with equal type; merge cross-type overlaps conservatively.
    points = defaultdict(lambda: [0, 0])
    for start, end, mask in raw:
        for channel in range(2):
            if mask & (1 << channel):
                points[floor(start)][channel] += 1
                points[ceil(end)][channel] -= 1
    prev = None
    counts = [0, 0]
    ranges = []
    for point, delta in sorted(points.items()):
        mask = int(counts[0] > 0) + 2 * int(counts[1] > 0)
        if mask and prev is not None and prev < point:
            kind = ("", "visual", "audio", "both")[mask]
            if ranges and ranges[-1]["endMs"] == prev and ranges[-1]["kind"] == kind:
                ranges[-1]["endMs"] = point
            else:
                ranges.append(dict(startMs=prev, endMs=point, kind=kind))
        counts[0] += delta[0]
        counts[1] += delta[1]
        prev = point
    if len(ranges) > _MAX_RANGES:
        ranges = ranges[:_MAX_RANGES]
        unknown = True
    if unknown and not ranges:
        return unknown_impact(seq_id)
    return dict(sequenceId=seq_id, status="partial" if unknown else "known",
                metadataOnly=bool(changed and not non_metadata and not ranges and not unknown), ranges=ranges)
