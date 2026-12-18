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
