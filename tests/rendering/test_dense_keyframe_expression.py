"""Dense editable clip curves must not overflow FFmpeg's expression parser."""
from __future__ import annotations

import math
import shutil
import subprocess

import numpy as np
import pytest
from PIL import Image, ImageDraw

from cutvoke.domain.keyframes import Keyframe, evaluate, expression
from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.protocol import Command
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.rendering.render import RenderService
from cutvoke.storage.store import ProjectStore

requires_ffmpeg = pytest.mark.skipif(
    not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="FFmpeg required"
)


def renderer():
    service = RenderService(gpu_effects=False)
    service.gpu_acceleration = False
    return service


def test_expression_simple_shapes_float_collapses_and_formula_passthrough():
    assert expression([], "t", .25) == "0.25"
    first = Keyframe("first", R.of(1), .25)
    assert expression([first], "t", 1) == "if(lte(t,1),0.25,0.25)"
    last = Keyframe("last", R.of(2), .75)
    exact = "if(lte(t,1),0.25,if(lt(t,2),(0.25+(0.5)*(((t)-1)/1)),0.75))"
    assert expression([last, first], "t", 1) == exact

    # A retained rational pair may collapse at the FFmpeg float boundary.
    # Preserve the compiler's pre-existing skip, not a zero-width division.
    collapsed = Keyframe("collapsed", R.of(2**54 + 1, 2**54), .5)
    assert float(collapsed.time.to_fraction()) == float(first.time.to_fraction())
    assert expression([first, collapsed, last], "t", 1) == (
        "if(lte(t,1),0.25,if(lt(t,2),(0.5+(0.25)*(((t)-1)/1)),0.75))"
    )

    class FormulaLane(list):
        formula = "st(9,__TIME__);ld(9)"

    lane = FormulaLane([first, last])
    assert expression(lane, "(t+0.125)", 1) == "st(9,((t+0.125)));ld(9)"


def ffmpeg_values(keys, *, duration=1.25, offset=R.of(1, 8)):
    # Binary-exact clock and endpoint coordinates, avoiding accidental
    # floating-point disagreement exactly at a hold discontinuity.
    rate = 1024
    clock = f"(t-{float(offset.to_fraction()):.12g})"
    expr = expression(keys, clock, .1)
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
         f"aevalsrc='{expr}':s={rate}:d={duration}", "-f", "f64le", "-"],
        check=True, capture_output=True
    ).stdout
    return np.frombuffer(raw, dtype="<f8"), rate


@requires_ffmpeg
def test_mixed_easing_expression_matches_evaluator_and_preserves_duplicate_boundary():
    modes = ["linear", "ease-in", "ease-out", "hold", "cubic-bezier", "linear", "cubic-bezier"]
    values = [.2, .8, .4, .7, .1, .65, .3, .9]
    keys = [Keyframe(f"k{i}", R.of(i, 8), value,
                     modes[i] if i < len(modes) else "linear",
                     (.1, .8, .9, .2) if i < len(modes) and modes[i] == "cubic-bezier" else None)
            for i, value in enumerate(values)]
    actual, rate = ffmpeg_values(list(reversed(keys)))
    expected = np.array([evaluate(keys, R.of(i, rate) - R.of(1, 8))
                         for i in range(len(actual))])
    assert len(actual) == 1280
    np.testing.assert_allclose(actual, expected, atol=2e-6, rtol=0)

    # Duplicate timestamps are not allowed in new projects, but preserve the
    # stable-sort/strict-end behavior of the old compiler for its callers.
    duplicate = [Keyframe("a", R.of(1, 8), .2),
                 Keyframe("b", R.of(3, 8), .5),
                 Keyframe("c", R.of(3, 8), .8),
                 Keyframe("d", R.of(5, 8), .4),
                 Keyframe("e", R.of(7, 8), .6)]
    got, rate = ffmpeg_values(duplicate)
    at = int(R.of(1, 2).to_fraction() * rate)  # clock = .375
    assert got[at-1] == pytest.approx(.5 - .3 / 256, abs=1e-9)
    assert got[at] == pytest.approx(.8)
    assert got[at+1] == pytest.approx(.8 - .4 / 256, abs=1e-9)


def decode_audio(path):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-vn", "-ac", "2",
         "-ar", "48000", "-f", "f32le", "-"],
        capture_output=True, check=True
    ).stdout
    return np.frombuffer(raw, dtype="<f4").reshape(-1, 2)


def rms_at(pcm, time):
    # A 40 ms window covers an integer number of 1 kHz source cycles.
    index = round(time * 48000)
    return float(np.sqrt(np.mean(pcm[index-960:index+960, 0] ** 2)))


@requires_ffmpeg
@pytest.mark.parametrize("count", [128, 256])
def test_persisted_dense_clip_volume_exports_and_previews_on_same_clock(tmp_path, count):
    duration, late_start = 24, 20
    source = tmp_path / "synthetic-tone.wav"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
         f"sine=frequency=1000:sample_rate=48000:duration={duration}", "-ac", "2", str(source)],
        check=True, capture_output=True
    )
    store = ProjectStore(str(tmp_path / "projects.sqlite"))
    service = EditService(store)
    try:
        service.create_project("dense", width=160, height=90, fps=R.of(12))
        serial = 0

        def apply(kind, payload):
            nonlocal serial
            serial += 1
            return service.execute(Command(type=kind, payload=payload,
                                           command_id=f"dense-{serial}", project_id="dense",
                                           expected_revision=service.get_project("dense").revision))

        apply("track.add", {"kind": "audio", "trackId": "a"})
        apply("clip.insert", {"trackId": "a", "clipId": "tone", "sourcePath": str(source),
                              "timelineStart": R.of(0).to_json(),
                              "timelineEnd": R.of(duration).to_json()})
        lane = []
        for i in range(count):
            t = R.of(i * duration, count - 1)
            value = .55 + .3 * math.sin(math.tau * float(t.to_fraction()) / 5)
            key = {"param": "volume", "time": t.to_json(), "value": value}
            if count == 256 and i % 5 == 0:
                # Force the large filter-script path and stateful Bezier leaves.
                key.update(interpolation="cubic-bezier", bezier=[.2, .4, .8, .6])
            lane.append(key)
        apply("clip.keyframe", {"clipId": "tone", "action": "batch", "keyframes": lane})

        project = store.load("dense")
        curve = project.sequence.tracks[0].clips[0].keyframes["volume"]
        assert len(curve) == count
        original = project.to_dict()
        engine = renderer()
        full, late = tmp_path / "full.mp4", tmp_path / "late.mp4"
        # Former linearly nested compiler: the actual export raises RenderError
        # before producing either valid output, despite a valid stored project.
        result = engine.render(project, str(full), quality="low")
        assert result["duration"] == pytest.approx(duration) and result["has_audio"]
        result = engine.render_preview_window(project, str(late), late_start, duration-late_start)
        assert result["duration"] == pytest.approx(duration-late_start) and result["has_audio"]

        pcm_full, pcm_late = tmp_path / "mix-full.wav", tmp_path / "mix-late.wav"
        assert engine.render_audio_window(project, str(pcm_full), 0, duration)["has_audio"]
        assert engine.render_audio_window(project, str(pcm_late), late_start, duration-late_start)["has_audio"]
        assert project.to_dict() == original and store.load("dense").to_dict() == original

        reference = decode_audio(source)
        raw_full, raw_late = decode_audio(pcm_full), decode_audio(pcm_late)
        assert len(raw_full) == duration * 48000
        assert len(raw_late) == (duration-late_start) * 48000
        # The continuous PCM path must preserve the exact absolute clock.
        np.testing.assert_array_equal(raw_late, raw_full[late_start*48000:])
        stamps = np.arange(.2, duration-.2, .15)
        expected = np.array([evaluate(curve, R.from_float(float(t))) for t in stamps])
        actual = np.array([rms_at(raw_full,t)/rms_at(reference,t) for t in stamps])
        # volume eval=frame deliberately applies frame-quantized gain, not
        # per-sample interpolation. Keep tolerance on the decoded envelope.
        np.testing.assert_allclose(actual, expected, atol=.04, rtol=0)
        assert actual.max() - actual.min() > .5 and actual.min() > .2

        # MP4 and bounded preview are independent AAC encodes. Verify actual
        # gain envelope and time alignment, not byte identity of compressed audio.
        aac_full, aac_late = decode_audio(full), decode_audio(late)
        assert duration*48000 <= len(aac_full) <= duration*48000 + 1024
        assert (duration-late_start)*48000 <= len(aac_late) <= (duration-late_start)*48000 + 1024
        aac_ratios = np.array([rms_at(aac_full,t)/rms_at(reference,t) for t in stamps])
        np.testing.assert_allclose(aac_ratios, actual, atol=.035, rtol=0)
        late_stamps = np.arange(late_start+.2, duration-.2, .15)
        aac_ratios = np.array([rms_at(aac_late,t-late_start)/rms_at(reference,t) for t in late_stamps])
        raw_ratios = np.array([rms_at(raw_full,t)/rms_at(reference,t) for t in late_stamps])
        np.testing.assert_allclose(aac_ratios, raw_ratios, atol=.04, rtol=0)
    finally:
        service.close()
        store.close()


def decode_gray(path, width, height):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-an", "-f", "rawvideo",
         "-pix_fmt", "gray", "-"], capture_output=True, check=True
    ).stdout
    return np.frombuffer(raw, dtype=np.uint8).reshape(-1,height,width).astype(float)


@requires_ffmpeg
def test_dense_visual_transform_and_opacity_keep_fractional_frame_clock(tmp_path):
    width, height, duration, fps = 128, 96, 4, R.of(30)
    source = tmp_path / "marker.png"
    image = Image.new("RGB", (width, height))
    ImageDraw.Draw(image).rectangle((40, 30, 55, 45), fill="white")
    image.save(source)
    service = EditService()
    try:
        project = service.create_project("visual", width=width, height=height, fps=fps)
        clip = Clip("marker", AssetReference("marker", str(source)), R.of(0), R.of(duration), R.of(0))
        times = [R.of(i*duration, 127) for i in range(128)]
        clip.keyframes = {
            "x": [Keyframe(f"x{i}", t, 12 * float(t.to_fraction())/duration)
                  for i,t in enumerate(times)],
            "opacity": [Keyframe(f"o{i}", t, .5 + .45 * float(t.to_fraction())/duration)
                        for i,t in enumerate(times)]
        }
        project.sequence.tracks = [Track("v","video",[clip])]
        engine = renderer()
        full, window = tmp_path / "full.mp4", tmp_path / "window.mp4"
        engine.render(project, str(full), quality="high")
        engine.render_preview_window(project, str(window), 2., 1., preview_max_dimension=None)
        pictures = decode_gray(full, width, height)
        late = decode_gray(window, width, height)
        assert len(pictures) == 120 and len(late) == 30
        weights = np.maximum(pictures - 12, 0)
        xx = np.arange(width)[None,None,:]
        x = (weights * xx).sum(axis=(1,2)) / weights.sum(axis=(1,2))
        expected_x = [47.5 + evaluate(clip.keyframes["x"], R.of(i,30)) for i in range(len(pictures))]
        np.testing.assert_allclose(x, expected_x, atol=.2, rtol=0)
        expected_opacity = [evaluate(clip.keyframes["opacity"], R.of(i,30)) for i in range(len(pictures))]
        # Measure the interior white marker, not compression/interpolation at edges.
        opacity = [float(np.median(frame[33:43, round(pos)-4:round(pos)+4])) / 255
                   for frame,pos in zip(pictures,x)]
        np.testing.assert_allclose(opacity, expected_opacity, atol=.025, rtol=0)
        assert np.mean(np.abs(late-pictures[60:90])) < .6
    finally:
        service.close()
