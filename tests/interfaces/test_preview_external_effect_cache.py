import copy
import io
import json
from pathlib import Path
import shutil
import subprocess
import time

import numpy as np
from PIL import Image
import pytest

from cutvoke.domain.protocol import Actor, Command
from cutvoke.domain.rational import Rational
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import HttpApi, PREVIEW_RENDER_CACHE_VERSION
from cutvoke.rendering.effects import EffectRegistry
from cutvoke.rendering.preview_prepare import preview_identity
from cutvoke.rendering.render import RenderService
from cutvoke.storage.store import ProjectStore


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"),
                    reason="preview pixel regression needs FFmpeg")
def test_previews_use_loaded_transition_definition_after_restart(tmp_path):
    manifest = Path(__file__).resolve().parents[2] / (
        "effects/transitions/cutvoke.transition.community.soft-reveal/manifest.json")
    original = json.loads(manifest.read_text(encoding="utf-8"))
    effect_id = original["id"]
    store_path, media = str(tmp_path / "project.sqlite"), str(tmp_path / "media")
    manifest_path = tmp_path / "transition.json"
    other = copy.deepcopy(original)
    other["id"] = "cutvoke.transition.community.unrelated-preview-control"
    other["implementation"]["transition"] = "wipeup"
    other_path = tmp_path / "unrelated.json"
    other_path.write_text(json.dumps(other), encoding="utf-8")

    def open_api(manifest_value, unrelated=False):
        registry = EffectRegistry()
        if manifest_value is not None:
            manifest_path.write_text(json.dumps(manifest_value), encoding="utf-8")
            registry.load_manifest_file(manifest_path)
        if unrelated:
            registry.load_manifest_file(other_path)
        service = EditService(store=ProjectStore(store_path), registry=registry)
        return HttpApi(service, RenderService(registry=registry, gpu_effects=False), media_dir=media)

    def initialize(service):
        service.create_project("p", width=160, height=90, fps=Rational.of(24))

        def apply(kind, /, **payload):
            project = service.get_project("p")
            return service.execute(Command(type=kind, payload=payload,
                                           command_id=kind + project.revision,
                                           project_id="p", expected_revision=project.revision,
                                           actor=Actor("human", "fixture")))

        apply("track.add", trackId="v", kind="video")
        for i, color in enumerate(("red", "blue")):
            file = tmp_path / (color + ".png")
            Image.new("RGB", (160, 90), color).save(file)
            apply("clip.insert", trackId="v", clipId=color, sourcePath=str(file),
                  timelineStart={"num": 2 * i, "den": 1}, timelineEnd={"num": 2 * i + 2, "den": 1})
        apply("effect.setTransition", clipId="blue", effectId=effect_id, params={"duration": .6})

    route = "/api/v1/projects/p"
    times = (1.0, 2.25)

    def imagery(api):
        stills = []
        for at in times:
            status, still = api.handle("GET", route + "/preview-frame", {"t": str(at), "size": "160x90"})
            assert status == 200, still
            stills.append(np.asarray(Image.open(io.BytesIO(still["__png__"])).convert("RGB"), dtype=np.int16).ravel())
        status, started = api.handle("POST", route + "/preview-jobs", {})
        assert status == 202, started
        job = "/api/v1/preview-jobs/" + started["jobId"]
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            status, result = api.handle("GET", job, {})
            assert status == 200 and result["state"] not in {"failed", "cancelled"}, result
            if result["state"] == "completed":
                break
            time.sleep(.05)
        else:
            raise AssertionError(result)
        status, playback = api.handle("GET", job + "/media", {})
        assert status == 200, playback
        frames = []
        for at in times:
            raw = subprocess.check_output([
                "ffmpeg", "-v", "error", "-ss", str(at), "-i", playback["__video_path__"],
                "-frames:v", "1", "-an", "-vf", "scale=160:90", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
            ], timeout=10)
            assert len(raw) == 160 * 90 * 3
            frames.append(np.frombuffer(raw, np.uint8).astype(np.int16))
        return result, stills, frames

    api = open_api(original)
    try:
        initialize(api.service)
        baseline, stills_a, frames_a = imagery(api)
        assert not baseline["cached"]
    finally:
        api.close()


    cosmetic = copy.deepcopy(original)
    cosmetic["name"]["en"] = "Metadata-only change"
    api = open_api(cosmetic, unrelated=True)
    try:
        same, stills_b, frames_b = imagery(api)
        assert same["cached"] and same["identity"] == baseline["identity"]
        assert all(np.array_equal(a, b) for a, b in zip(stills_a + frames_a, stills_b + frames_b))
    finally:
        api.close()

    alternate = copy.deepcopy(cosmetic)
    alternate["implementation"]["transition"] = "wipeleft"  # Intentionally no version bump.
    api = open_api(alternate, unrelated=True)
    try:
        changed, stills_c, frames_c = imagery(api)
        assert not changed["cached"] and changed["identity"] != baseline["identity"]
        for before, after in ((stills_a, stills_c), (frames_a, frames_c)):
            assert np.array_equal(before[0], after[0])
            assert np.mean(np.abs(before[1] - after[1])) > 5
    finally:
        api.close()

    api = open_api(None, unrelated=True)
    try:
        unloaded = api._preview_preparation.identity(api.service.get_project("p"))
        assert unloaded not in {baseline["identity"], changed["identity"]}
    finally:
        api.close()

    api = open_api(alternate, unrelated=True)
    try:
        reinstalled, _, _ = imagery(api)
        assert reinstalled["cached"] and reinstalled["identity"] == changed["identity"]
    finally:
        api.close()


def test_builtin_preview_identity_does_not_need_migration():
    registry = EffectRegistry()
    service = EditService(registry=registry)
    project = service.create_project("no-external-effects")
    assert preview_identity(project, PREVIEW_RENDER_CACHE_VERSION) == preview_identity(
        project, PREVIEW_RENDER_CACHE_VERSION, registry)
