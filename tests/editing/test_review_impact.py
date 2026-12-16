"""Snapshot-based lease review: match source clocks and keep audio separate."""
from copy import deepcopy

from cutvoke.domain.model import AssetReference, Caption, Clip, Project, Sequence, Track
from cutvoke.domain.rational import Rational
from cutvoke.domain.review_impact import compare_review_snapshots


def at(frames):
    return Rational.of(frames, 24)


def part(cid, asset, start, end, source=0):
    return Clip(cid, AssetReference(asset, f"/secret/{asset}.mp4", asset),
                at(start), at(end), at(source))


def example():
    seq = Sequence("s", 320, 240, at(576), tracks=[
        Track("picture", "video", [part("a", "red", 0, 48), part("b", "blue", 48, 96)], muted=True),
        Track("audio", "audio", [part("c", "tone", 0, 24)]),
    ])
    return Project("2", "p", "0", seq)


def review(a, b):
    return compare_review_snapshots(a.to_dict(compact=True), b.to_dict(compact=True))


def view(start, end, kind):
    return dict(startMs=start, endMs=end, kind=kind)


def test_trim_by_six_frames_and_independent_audio_gain():
    baseline = example()
    current = deepcopy(baseline)
    red, blue = current.sequence.tracks[0].clips
    red.timeline_end = blue.timeline_start = at(54)
    blue.source_start = at(6)
    current.sequence.tracks[1].clips[0].volume = Rational.of(1, 2)
    assert review(baseline, current) == {
        "sequenceId": "s", "status": "known", "metadataOnly": False,
        "ranges": [view(0, 1000, "audio"), view(2000, 2250, "visual")],
    }


def test_repeated_source_is_not_mistaken_for_same_interval():
    before = example()
    before.sequence.tracks[0].clips[1].asset_ref = deepcopy(before.sequence.tracks[0].clips[0].asset_ref)
    after = deepcopy(before)
    after.sequence.tracks[0].clips[1].source_start = at(6)
    assert review(before, after)["ranges"] == [view(2000, 4000, "visual")]


def test_continuous_source_split_with_new_id_does_not_flag_playback():
    before = example()
    after = deepcopy(before)
    clips = after.sequence.tracks[0].clips
    clips[0].timeline_end = at(24)
    clips.insert(1, part("new-id", "red", 24, 48, 24))
    assert review(before, after)["ranges"] == []


def test_muted_video_vs_possible_muxed_audio():
    before = example()
    after = deepcopy(before)
    after.sequence.tracks[0].muted = False
    assert review(before, after)["ranges"] == [view(0, 4000, "audio")]


def test_metadata_caption_and_complex_cases():
    before = example()
    after = deepcopy(before)
    after.name = "private name"
    after.sequence.tracks[0].locked = True
    assert review(before, after)["metadataOnly"]
    after.sequence.captions = [Caption("title", "private title", at(10), at(11))]
    impact = review(before, after)
    assert impact["ranges"] == [view(416, 459, "visual")]
    assert "private" not in str(impact)
    after.sequence.tracks[0].audio_mix["gainDb"] = -6
    assert review(before, after)["status"] == "partial"
    after.sequence.captions = []
    assert review(before, after)["status"] == "unknown"


def test_unplayable_cut_tail_never_makes_a_seek_target():
    before = example()
    after = deepcopy(before)
    after.sequence.tracks[0].clips.pop()
    assert review(before, after)["ranges"] == []
    assert review(before, after)["status"] == "unknown"


def test_unsupported_retime_keeps_independent_audio_scope():
    before = example()
    after = deepcopy(before)
    after.sequence.tracks[0].clips[0].speed = Rational.of(2)
    after.sequence.tracks[1].clips[0].volume = Rational.of(1, 2)
    assert review(before, after)["ranges"] == [view(0, 1000, "audio")]
    assert review(before, after)["status"] == "partial"


def test_plain_audio_range_survives_unrelated_complex_picture_track():
    before = example()
    before.sequence.tracks[0].clips[1].effects = [
        {"effectId": "cutvoke.transition.crossfade", "params": {"duration": .2}}
    ]
    after = deepcopy(before)
    after.sequence.tracks[1].clips[0].volume = Rational.of(1, 2)
    assert review(before, after)["ranges"] == [view(0, 1000, "audio")]
    assert review(before, after)["status"] == "partial"


def test_sidechain_dependency_does_not_claim_audio_is_track_local():
    before = example()
    music = Track("music", "audio", [part("bed", "bed", 0, 96)])
    music.clips[0].effects = [
        {"effectId": "cutvoke.fx.sidechainDuck", "params": {"sidechainTrackId": "audio"}}
    ]
    before.sequence.tracks.append(music)
    after = deepcopy(before)
    after.sequence.tracks[1].clips[0].volume = Rational.of(1, 2)
    assert review(before, after)["status"] == "unknown"
