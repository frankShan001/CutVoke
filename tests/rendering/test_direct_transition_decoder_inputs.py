"""Direct export isolates outgoing decoder handles, not ordinary A/V inputs."""

import re
import subprocess
from pathlib import Path

import pytest

from cutvoke.domain.model import AssetReference, Clip, Project, Rational, Sequence, Track
from cutvoke.rendering.render import RenderService


def _ffmpeg(*args):
    return subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *map(str, args)],
        check=True, capture_output=True,
    ).stdout


@pytest.fixture
def project(tmp_path):
    media = tmp_path / "picture with audio.mkv"
    audio = tmp_path / "separate.wav"
    _ffmpeg("-f", "lavfi", "-i", "testsrc2=s=96x64:r=10:d=11",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=11",
            "-c:v", "ffv1", "-g", 20, "-c:a", "pcm_s16le", media)
    _ffmpeg("-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=7", audio)
    clips = [
        Clip(
            id=f"shot-{i}", asset_ref=AssetReference("media", str(media)),
            timeline_start=Rational.of(i), timeline_end=Rational.of(i + 1),
            source_start=Rational.of(start),
            effects=[] if i == 0 else [{
                "effectId": "cutvoke.transition.crossfade", "version": "1.0.0",
                "params": {"duration": 0.4},
            }],
        )
        for i, start in enumerate((3, 5, 7))
    ]
    separate = Clip(
        id="sound", asset_ref=AssetReference("sound", str(audio)),
        timeline_start=Rational.of(0), timeline_end=Rational.of(3),
        source_start=Rational.of(0),
    )
    sequence = Sequence(
        id="sequence", width=96, height=64, fps=Rational.of(10),
        tracks=[Track(id="picture", kind="video", clips=clips),
                Track(id="audio-track", kind="audio", clips=[separate])],
    )
    return Project(schema_version="1.0", project_id="decoder-handles", revision="1",
                   sequence=sequence)


def _render_service():
    service = RenderService(gpu_effects=False)
    service.gpu_acceleration = False
    return service


def test_duplicate_handle_inputs_keep_canonical_slots_and_never_inherit_seek(
        project, tmp_path, monkeypatch):
    service = _render_service()
    # The fixture's decoded interval is regular. Keep this command assertion
    # independent of the host FFmpeg/ffprobe clock probe heuristic.
    monkeypatch.setattr(service, "_regular_timestamps", lambda *args: True)
    shared, paths, _duration, _audio, _warnings, _cwd = service._compile(project.sequence, (0, 0))
    isolated, new_paths, _duration, has_audio, _warnings, _cwd = service._compile(
        project.sequence, (0, 0), isolate_transition_handles=True)
    assert has_audio and len(paths) == 2
    assert new_paths == [*paths, paths[0], paths[0]]
    assert "-1:v" not in isolated and "-2:v" not in isolated
    assert service._render_ctx.input_seeks == {paths[0]: 2}
    # Only the two outgoing branch source references and their compensated
    # trim starts change; everything else, including both audio inputs, is exact.
    restored = isolated
    for slot, start in [(2, 4), (3, 6)]:
        matches = list(re.finditer(
            rf"\[{slot}:v\]trim=start=(?P<start>[0-9.]+):duration=(?P<duration>[0-9.]+)",
            restored))
        assert len(matches) == 1
        match = matches[0]
        assert float(match["start"]) == start
        assert float(match["duration"]) == pytest.approx(0.4)
        restored = restored.replace(
            match[0],
            f"[0:v]trim=start={start - 2:.12f}:duration={match['duration']}", 1)
    assert restored == shared
    assert re.findall(r"\[(\d+):a\]", isolated) == re.findall(r"\[(\d+):a\]", shared)
    assert set(re.findall(r"\[(\d+):a\]", isolated)) == {"0", "1"}

    class CommandCaptured(Exception):
        pass

    output = str(tmp_path / "capture.mp4")
    original = subprocess.Popen
    actual = []

    def capture(args, *positional, **kwargs):
        if isinstance(args, list) and args[-1] == output:
            actual.extend(args)
            raise CommandCaptured
        return original(args, *positional, **kwargs)

    monkeypatch.setattr(subprocess, "Popen", capture)
    with pytest.raises(CommandCaptured):
        service._run_ffmpeg(project.sequence, isolated, new_paths, output, "low",
                            None, has_audio=True)
    inputs = []
    last = 0
    for i, value in enumerate(actual):
        if value == "-i":
            inputs.append(actual[last:i + 2])
            last = i + 2
    assert [item[-1] for item in inputs] == new_paths
    assert inputs[0][-4:] == ["-ss", "2", "-i", paths[0]]
    assert all("-ss" not in item for item in inputs[1:])


def test_ineligible_handle_and_large_graph_keep_exact_shared_graph(project):
    sequence = project.sequence
    picture = sequence.tracks[0]
    service = _render_service()
    normal_fx = picture.clips[1].effects
    # More than four eligible handles retains the whole existing input plan.
    original = picture.clips[:]
    picture.clips = [
        Clip(id=f"dense-{i}", asset_ref=original[0].asset_ref,
             timeline_start=Rational.of(i), timeline_end=Rational.of(i + 1),
             source_start=Rational.of(3), effects=normal_fx if i else [])
        for i in range(6)
    ]
    shared = service._compile(sequence, (0, 0))
    bounded = service._compile(sequence, (0, 0), isolate_transition_handles=True)
    assert shared[:4] == bounded[:4]
    assert service._render_ctx.unseeked_handle_input_start is None
    picture.clips = original
    # No true outgoing media is available past the first clip's selection.
    # The second boundary is a hard cut. Neither path needs a new input.
    picture.clips[0].source_start = Rational.of(10)
    picture.clips[2].effects = []
    shared = service._compile(sequence, (0, 0))
    bounded = service._compile(sequence, (0, 0), isolate_transition_handles=True)
    assert shared[:4] == bounded[:4]
    assert service._render_ctx.unseeked_handle_input_start is None


def test_direct_product_render_keeps_exact_decoded_frames_and_audio(project, tmp_path):
    class SharedDecoderReference(RenderService):
        def _compile(self, *args, **kwargs):
            kwargs["isolate_transition_handles"] = False
            return super()._compile(*args, **kwargs)

    observed_inputs = []

    class CapturingRenderer(RenderService):
        def _run_ffmpeg(self, sequence, graph, input_paths, *args, **kwargs):
            # The later independent audio verification recompiles a separate
            # graph and resets the thread-local state. Observe the actual
            # production video command before that reference render.
            observed_inputs.append((
                self._render_ctx.unseeked_handle_input_start,
                [Path(path).name for path in input_paths],
            ))
            return super()._run_ffmpeg(sequence, graph, input_paths, *args, **kwargs)

    legacy = SharedDecoderReference(gpu_effects=False)
    legacy.gpu_acceleration = False
    candidate = CapturingRenderer(gpu_effects=False)
    candidate.gpu_acceleration = False
    baseline_file = tmp_path / "shared.mp4"
    candidate_file = tmp_path / "isolated.mp4"
    baseline = legacy.render(project, str(baseline_file), quality="low")
    isolated = candidate.render(project, str(candidate_file), quality="low")
    assert observed_inputs and observed_inputs[0] == (
        2, ["picture with audio.mkv", "separate.wav",
            "picture with audio.mkv", "picture with audio.mkv"])
    assert baseline["has_audio"] and isolated["has_audio"]
    assert abs(isolated["duration"] - 3.0) < 0.11

    video_args = ("-map", "0:v:0", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1")
    original_video = _ffmpeg("-i", baseline_file, *video_args)
    new_video = _ffmpeg("-i", candidate_file, *video_args)
    assert len(original_video) == 30 * 96 * 64 * 3 // 2
    assert new_video == original_video
    audio_args = ("-map", "0:a:0", "-f", "s16le", "pipe:1")
    original_audio = _ffmpeg("-i", baseline_file, *audio_args)
    assert len(original_audio) >= 3 * 48000 * 2
    assert _ffmpeg("-i", candidate_file, *audio_args) == original_audio


@pytest.fixture
def repeated_video(project, tmp_path):
    """Video-only A/B/A, with overlapping ordinary A reads and real handles."""
    seq = project.sequence
    clips = seq.tracks[0].clips
    a = tmp_path / "repeat-a.mkv"
    b = tmp_path / "cutaway-b.mkv"
    _ffmpeg("-i", clips[0].asset_ref.source_path, "-map", "0:v", "-c", "copy", a)
    _ffmpeg("-f", "lavfi", "-i", "smptebars=s=96x64:r=10:d=5", "-c:v", "ffv1", b)
    for clip, path, offset in zip(clips, [a, b, a], [1, 0, 1]):
        clip.asset_ref = AssetReference(path.stem, str(path))
        clip.source_start = Rational.of(offset)
    return project


@pytest.mark.parametrize("muxed", [False, True])
def test_repeated_decoder_direct_product_preserves_picture_and_pcm(repeated_video, tmp_path, muxed):
    a_name = "picture with audio.mkv" if muxed else "repeat-a.mkv"
    if muxed:
        picture = repeated_video.sequence.tracks[0]
        picture.muted = True
        for clip in (picture.clips[0], picture.clips[-1]):
            clip.asset_ref = AssetReference("repeated-mux", str(tmp_path / a_name))
    class Baseline(RenderService):
        def _compile(self, *args, **kwargs):
            kwargs["isolate_repeated_video"] = False
            return super()._compile(*args, **kwargs)

    class Capture(RenderService):
        def _run_ffmpeg(self, seq, graph, paths, *args, **kwargs):
            seen.append((graph, paths, self._render_ctx.unseeked_handle_input_start))
            return super()._run_ffmpeg(seq, graph, paths, *args, **kwargs)

    seen = []
    baseline, candidate = (cls(gpu_effects=False) for cls in (Baseline, Capture))
    for render in (baseline, candidate):
        render.gpu_acceleration = False
    a, b = tmp_path / "reference.mp4", tmp_path / "independent.mp4"
    baseline.render(repeated_video, str(a), quality="low")
    candidate.render(repeated_video, str(b), quality="low")
    graph, slots, unseeked = seen[0]
    assert [Path(path).name for path in slots] == [
        a_name, "cutaway-b.mkv", "separate.wav", a_name, "cutaway-b.mkv", a_name]
    assert unseeked == 3 and graph.count("[5:v]trim=start=1.0:duration=1.0") == 1
    if muxed:
        assert set(re.findall(r"\[(\d+):a\]", graph)) == {"2"}
    assert graph.count("xfade=") == 2 and "[-repeat:v]" not in graph
    for opts, length in [
        (("-map", "0:v:0", "-pix_fmt", "yuv420p", "-f", "rawvideo"), 30 * 96 * 64 * 3 // 2),
        (("-map", "0:a:0", "-t", "3", "-f", "s16le"), 3 * 48000 * 2 * 2),
    ]:
        original = _ffmpeg("-i", a, *opts, "pipe:1")
        assert len(original) == length
        assert _ffmpeg("-i", b, *opts, "pipe:1") == original


@pytest.mark.parametrize("variant", ["nonoverlap", "adjacent", "muxed", "retime",
                                    "four-handles", "without-handle", "selection"])
def test_repeated_decoder_does_not_change_other_plans(variant, repeated_video):
    from copy import deepcopy
    seq = deepcopy(repeated_video.sequence)
    clips = seq.tracks[0].clips
    kwargs = {"isolate_transition_handles": True}
    if variant == "nonoverlap":
        clips[-1].source_start = Rational.of(2)
    elif variant == "adjacent":
        clips[1].asset_ref, clips[2].asset_ref = clips[2].asset_ref, clips[1].asset_ref
    elif variant == "muxed":
        # A previously generated fixture file carries audio.
        other = seq.tracks[1].clips[0].asset_ref.source_path
        muxed = str(Path(other).parent / "picture with audio.mkv")
        clips[0].asset_ref.source_path = clips[2].asset_ref.source_path = muxed
    elif variant == "retime":
        clips[-1].speed = Rational.of(2)
    elif variant == "four-handles":
        # A / B / A / C / C adjacent; four real handles. C copies the B bytes
        # to a distinct path so B itself remains a singleton.
        source = Path(clips[1].asset_ref.source_path)
        c_path = source.with_name("unexpected-third.mkv")
        c_path.write_bytes(source.read_bytes())
        for i in (3, 4):
            c = deepcopy(clips[1])
            c.id = f"extra-{i}"
            c.timeline_start, c.timeline_end = Rational.of(i), Rational.of(i + 1)
            c.asset_ref = AssetReference("third", str(c_path))
            clips.append(c)
    elif variant == "without-handle":
        for c in clips:
            c.effects = []
    elif variant == "selection":
        kwargs["render_window"] = (0, 3)
    r = _render_service()
    before = r._compile(seq, (0, 0), **kwargs)
    after = r._compile(seq, (0, 0), isolate_repeated_video=True, **kwargs)
    assert after[:4] == before[:4]


@pytest.mark.parametrize("variant", ["unmuted", "zero-gain", "audible-other", "hardlink-other",
                                    "nonoverlap", "mixer-unmuted", "mixer-alias", "mixer-replaced"])
def test_muted_mux_repeat_fails_closed_for_other_audio_or_shape(variant, repeated_video, tmp_path):
    from copy import deepcopy

    seq = repeated_video.sequence
    owner = seq.tracks[0]
    muxed_path = tmp_path / "picture with audio.mkv"
    owner.muted = variant not in {"unmuted", "zero-gain"}
    for clip in (owner.clips[0], owner.clips[-1]):
        clip.asset_ref = AssetReference("muxed", str(muxed_path))
    if variant == "zero-gain":
        for clip in owner.clips:
            clip.volume = Rational.of(0)

    mixer = deepcopy(seq)
    if variant in {"audible-other", "hardlink-other", "mixer-alias"}:
        audio_path = muxed_path
        if variant == "hardlink-other":
            from os import link
            audio_path = tmp_path / "camera audio alias.mkv"
            try:
                link(muxed_path, audio_path)
            except OSError as error:
                pytest.skip(f"cannot create a hardlink in the fixture: {error}")
        target = mixer if variant == "mixer-alias" else seq
        target.tracks[1].clips[0].asset_ref = AssetReference("camera-audio", str(audio_path))
    elif variant == "nonoverlap":
        owner.clips[-1].source_start = Rational.of(2)
    elif variant == "mixer-unmuted":
        mixer.tracks[0].muted = False
    elif variant == "mixer-replaced":
        for clip in mixer.tracks[0].clips:
            clip.asset_ref = AssetReference("replacement", mixer.tracks[0].clips[1].asset_ref.source_path)
    service = _render_service()
    if variant in {"mixer-unmuted", "mixer-alias", "mixer-replaced"}:
        service._render_ctx.export_audio_sequence = mixer
    shared = service._compile(seq, (0, 0), isolate_transition_handles=True)
    candidate = service._compile(seq, (0, 0), isolate_transition_handles=True,
                                 isolate_repeated_video=True)
    assert candidate[:4] == shared[:4]
