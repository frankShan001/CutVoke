"""Detaching embedded sound keeps one audible stream and an editable audio lane."""

from __future__ import annotations

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np

from cutvoke.domain.protocol import Actor, Command, ErrorCode
from cutvoke.rendering.render import RenderService
from cutvoke.editing.service import EditError, EditService
from cutvoke.storage.store import ProjectStore


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class DetachAudioTests(unittest.TestCase):
    def test_detach_is_atomic_editable_and_audibly_equivalent(self) -> None:
        with tempfile.TemporaryDirectory() as temp, \
                ProjectStore(str(Path(temp) / "project.sqlite")) as store:
            root = Path(temp)
            source = root / "video-with-tone.mkv"
            subprocess.run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=30:d=2",
                "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
                "-map", "0:v", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "5",
                "-c:a", "pcm_s16le", str(source),
            ], check=True, capture_output=True)
            service = EditService(store=store)
            service.create_project("detach-audio", width=160, height=90)

            serial = 0
            def edit(kind: str, payload: dict):
                nonlocal serial
                serial += 1
                project = service.get_project("detach-audio")
                return service.execute(Command(
                    type=kind, payload=payload, command_id=f"detach-{serial}",
                    project_id=project.project_id, expected_revision=project.revision,
                    actor=Actor("agent", "detach-test"),
                ))

            edit("track.add", {"trackId": "video-track", "kind": "video"})
            edit("clip.insert", {
                "trackId": "video-track", "clipId": "scene", "sourcePath": str(source),
                "timelineStart": {"num": 0, "den": 1},
                "timelineEnd": {"num": 2, "den": 1},
            })
            edit("clip.audio", {"clipId": "scene", "volume": 0.7,
                                "fadeIn": 0.1, "fadeOut": 0.1})
            edit("effect.add", {"clipId": "scene", "effectId": "cutvoke.fx.compressor"})
            renderer = RenderService()
            before = root / "before.mp4"
            renderer.render(service.get_project("detach-audio"), str(before))

            self.assertIn("clip.detachAudio", {item["type"] for item in service.command_catalog()})
            result = edit("clip.detachAudio", {"clipId": "scene"})
            self.assertEqual(len(result.changed_entities), 3)
            project = service.get_project("detach-audio")
            video, audio = project.sequence.tracks
            self.assertEqual((video.kind, audio.kind), ("video", "audio"))
            self.assertEqual(audio.clips[0].asset_ref.source_path, str(source))
            self.assertEqual(audio.clips[0].attached_to_clip_id, "scene")
            self.assertEqual(audio.clips[0].volume.to_json(), {"num": "7", "den": "10"})
            self.assertEqual(video.clips[0].volume.to_json(), {"num": "0", "den": "1"})
            self.assertEqual([item["effectId"] for item in audio.clips[0].effects],
                             ["cutvoke.fx.compressor"])
            self.assertFalse(video.clips[0].effects)

            after = root / "after.mp4"
            renderer.render(project, str(after))
            def samples(path: Path) -> np.ndarray:
                raw = subprocess.run([
                    "ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(path),
                    "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-",
                ], check=True, capture_output=True).stdout
                return np.frombuffer(raw, dtype="<f4")
            original, separated = samples(before), samples(after)
            usable = min(len(original), len(separated), 48000 * 2)
            before_rms = float(np.sqrt(np.mean(original[4800:usable - 4800] ** 2)))
            after_rms = float(np.sqrt(np.mean(separated[4800:usable - 4800] ** 2)))
            self.assertAlmostEqual(after_rms / before_rms, 1.0, delta=0.03)

            with self.assertRaises(EditError) as duplicate:
                edit("clip.detachAudio", {"clipId": "scene"})
            self.assertEqual(duplicate.exception.code, ErrorCode.INVALID_ARGUMENT)
            with self.assertRaises(EditError) as wrong_lane:
                edit("clip.move", {"clipId": audio.clips[0].id, "trackId": "video-track"})
            self.assertEqual(wrong_lane.exception.code, ErrorCode.INVALID_ARGUMENT)
            edit("clip.audio", {"clipId": audio.clips[0].id, "volume": 0.2})
            quieter = root / "quieter.mp4"
            renderer.render(service.get_project("detach-audio"), str(quieter))
            quiet = samples(quieter)
            quiet_rms = float(np.sqrt(np.mean(quiet[4800:usable - 4800] ** 2)))
            self.assertLess(quiet_rms / after_rms, 0.4)

            edit("clip.move", {"clipId": "scene", "timelineStart": {"num": 1, "den": 1}})
            moved = service.get_project("detach-audio")
            self.assertEqual(moved.sequence.tracks[1].clips[0].timeline_start.to_json(),
                             {"num": "1", "den": "1"})
            edit("history.undo", {})
            self.assertEqual(service.get_project("detach-audio").sequence.tracks[1].clips[0]
                             .timeline_start.to_json(), {"num": "0", "den": "1"})
            edit("history.undo", {})
            edit("history.undo", {})
            restored = service.get_project("detach-audio")
            self.assertEqual(len(restored.sequence.tracks), 1)
            self.assertEqual(restored.sequence.tracks[0].clips[0].volume.to_json(),
                             {"num": "7", "den": "10"})
            self.assertEqual(len(EditService(store=store).get_project("detach-audio")
                                 .sequence.tracks), 1)

            silent = root / "silent.mp4"
            subprocess.run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "color=c=red:s=160x90:r=30:d=1",
                "-c:v", "mpeg4", str(silent),
            ], check=True, capture_output=True)
            edit("clip.insert", {
                "trackId": "video-track", "clipId": "silent", "sourcePath": str(silent),
                "timelineStart": {"num": 2, "den": 1},
                "timelineEnd": {"num": 3, "den": 1},
            })
            revision = service.get_project("detach-audio").revision
            with self.assertRaises(EditError) as no_sound:
                edit("clip.detachAudio", {"clipId": "silent"})
            self.assertEqual(no_sound.exception.code, ErrorCode.INVALID_ARGUMENT)
            self.assertEqual(service.get_project("detach-audio").revision, revision)


    def test_detach_keeps_automated_gain_and_split_fade_in_full_and_ranged_exports(self) -> None:
        from cutvoke.domain.rational import Rational

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "recording.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=24:d=5",
                "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5",
                "-c:v", "libx264", "-c:a", "aac", str(source),
            ], check=True, capture_output=True)

            def rat(num, den=1):
                return {"num": num, "den": den}

            for scenario in ("volume", "split", "split-fade"):
                with self.subTest(scenario=scenario), ProjectStore(str(root / (scenario + ".sqlite"))) as store:
                    service = EditService(store=store)
                    project_id = "detach-clock"
                    service.create_project(project_id, width=160, height=90, fps=Rational.of(24))

                    def project():
                        return service.get_project(project_id)

                    def edit(command_type, **payload):
                        revision = project().revision
                        return service.execute(Command(
                            type=command_type, payload=payload, command_id=f"{command_type}-{revision}",
                            project_id=project_id, expected_revision=revision,
                            actor=Actor("human", "detach-test"),
                        ))

                    edit("track.add", trackId="video", kind="video")
                    edit("clip.insert", trackId="video", clipId="shot", sourcePath=str(source),
                         timelineStart=rat(0), timelineEnd=rat(3), sourceStart=rat(1, 4))
                    clip_id = "shot"
                    if scenario == "volume":
                        edit("clip.keyframe", clipId=clip_id, param="opacity", time=0, value=1)
                        for time, level in [(0, 0.2), (1.5, 1.0)]:
                            edit("clip.keyframe", clipId=clip_id, param="volume", time=time,
                                 value=level, interpolation="hold")
                    else:
                        if scenario == "split-fade":
                            edit("clip.audio", clipId=clip_id, volume=0.8, fadeIn=2, fadeOut=0.7)
                        edit("clip.split", clipId=clip_id, at=rat(3, 2))
                        clip_id = project().sequence.tracks[0].clips[1].id

                    renderer = RenderService()
                    originally = project().sequence.to_dict()

                    def pcm(label, **bounds):
                        target = root / f"{scenario}-{label}.mp4"
                        result = renderer.render(project(), str(target), **bounds)
                        self.assertEqual(result["audio_start_time"], 0.0)
                        self.assertEqual(result["video_start_time"], 0.0)
                        expected = bounds.get("output_duration", 3.0)
                        self.assertAlmostEqual(result["duration"], expected, delta=0.02)
                        raw = subprocess.run([
                            "ffmpeg", "-v", "error", "-xerror", "-i", str(target),
                            "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-",
                        ], check=True, capture_output=True).stdout
                        return np.frombuffer(raw, dtype="<i2").astype(np.float64)

                    whole_before = pcm("before")
                    ranged_before = pcm("range-before", output_start=1.5, output_duration=1.0)
                    original = next(clip for clip in project().sequence.tracks[0].clips if clip.id == clip_id)
                    edit("clip.detachAudio", clipId=clip_id, audioTrackId="detached-track",
                         audioClipId="detached-clip")
                    video, audio = project().sequence.tracks
                    detached = audio.clips[0]
                    picture = next(clip for clip in video.clips if clip.id == clip_id)
                    self.assertEqual(detached.asset_ref, original.asset_ref)
                    self.assertEqual(detached.source_start, original.source_start)
                    self.assertEqual(detached.timeline_start, original.timeline_start)
                    self.assertEqual(detached.attached_to_clip_id, original.id)
                    self.assertEqual(detached.audio_fade_offset, original.audio_fade_offset)
                    self.assertEqual(detached.audio_fade_duration, original.audio_fade_duration)
                    self.assertEqual(detached.keyframes,
                                     {k: v for k, v in original.keyframes.items() if k == "volume"})
                    self.assertEqual(picture.keyframes,
                                     {k: v for k, v in original.keyframes.items() if k != "volume"})
                    self.assertEqual(picture.volume, Rational.of(0))

                    whole_after = pcm("after")
                    ranged_after = pcm("range-after", output_start=1.5, output_duration=1.0)

                    def assert_mix(before, after, times):
                        self.assertEqual(len(before), len(after))
                        for time in times:
                            first = round(time * 48000)
                            end = first + 3840
                            before_seg, after_seg = before[first:end], after[first:end]
                            ref_rms = float(np.sqrt(np.mean(before_seg ** 2)))
                            result_rms = float(np.sqrt(np.mean(after_seg ** 2)))
                            self.assertGreater(ref_rms, 100)
                            self.assertAlmostEqual(result_rms / ref_rms, 1.0, delta=0.03)
                            self.assertGreater(float(np.corrcoef(before_seg, after_seg)[0, 1]), 0.99)

                    assert_mix(whole_before, whole_after, (0.3, 1.65, 2.2, 2.75))
                    assert_mix(ranged_before, ranged_after, (0.15, 0.55, 0.8))
                    edit("history.undo")
                    self.assertEqual(project().sequence.to_dict(), originally)


    def test_detach_keeps_audio_route_and_audibility_gates(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "camera.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=24:d=2",
                "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
                "-c:v", "libx264", "-c:a", "aac", str(source),
            ], check=True, capture_output=True)
            for case in ("solo-bus", "muted-bus", "muted-track", "mixer-muted-track", "solo-track", "hidden-track"):
                with self.subTest(case=case), ProjectStore(str(root / f"{case}.sqlite")) as store:
                    service = EditService(store=store)
                    service.create_project("camera", width=160, height=90)

                    def project():
                        return service.get_project("camera")

                    def edit(command_type, **payload):
                        revision = project().revision
                        return service.execute(Command(
                            type=command_type, payload=payload, command_id=f"{command_type}-{revision}",
                            project_id="camera", expected_revision=revision,
                            actor=Actor("human", "detach-route-test"),
                        ))

                    edit("track.add", trackId="picture", kind="video")
                    edit("clip.insert", trackId="picture", clipId="clip", sourcePath=str(source),
                         timelineStart={"num": 0, "den": 1}, timelineEnd={"num": 2, "den": 1})
                    edit("audio.busAdd", busId="dialogue", name="Dialogue")
                    track_mix = {"busId": "dialogue"}
                    if case == "mixer-muted-track":
                        track_mix["muted"] = True
                    elif case == "solo-track":
                        track_mix["solo"] = True
                    edit("audio.mixer", trackId="picture", mix=track_mix)
                    bus_mix = {"gainDb": -6}
                    if case == "muted-bus":
                        bus_mix["muted"] = True
                    elif case == "solo-bus":
                        bus_mix["solo"] = True
                    edit("audio.mixer", busId="dialogue", mix=bus_mix)
                    if case == "muted-track":
                        edit("track.update", trackId="picture", muted=True)
                    elif case == "hidden-track":
                        edit("track.update", trackId="picture", visible=False)
                        silent = root / "silent-visible.mp4"
                        subprocess.run(["ffmpeg", "-v", "error", "-i", str(source),
                                        "-map", "0:v:0", "-c", "copy", str(silent)],
                                       check=True, capture_output=True)
                        edit("track.add", trackId="backdrop", kind="video")
                        edit("clip.insert", trackId="backdrop", clipId="control",
                             sourcePath=str(silent), timelineStart={"num": 0, "den": 1},
                             timelineEnd={"num": 2, "den": 1})

                    original = project().sequence.to_dict()
                    renderer = RenderService()

                    def decoded(label):
                        path = root / f"{case}-{label}.mp4"
                        result = renderer.render(project(), str(path))
                        if not result["has_audio"]:
                            return None
                        raw = subprocess.run([
                            "ffmpeg", "-v", "error", "-xerror", "-i", str(path),
                            "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-",
                        ], check=True, capture_output=True).stdout
                        return np.frombuffer(raw, dtype="<i2")

                    baseline = decoded("before")
                    edit("clip.detachAudio", clipId="clip", audioTrackId="separated")
                    tracks = {track.id: track for track in project().sequence.tracks}
                    picture, separated = tracks["picture"], tracks["separated"]
                    self.assertEqual(separated.audio_mix, track_mix)
                    self.assertEqual(separated.muted, picture.muted)
                    self.assertEqual(separated.visible, picture.visible)
                    result = decoded("after")
                    if case.startswith("solo"):
                        self.assertIsNotNone(baseline)
                        self.assertIsNotNone(result)
                        power = lambda a: float(np.sqrt(np.mean(a[4800:76800].astype(np.float64) ** 2)))
                        self.assertGreater(power(baseline), 500)
                        self.assertAlmostEqual(power(result) / power(baseline), 1, delta=0.03)
                    else:
                        self.assertIsNone(baseline)
                        self.assertIsNone(result)
                    edit("history.undo")
                    self.assertEqual(project().sequence.to_dict(), original)


    def test_detach_retargets_ducking_and_does_not_edit_locked_lane(self) -> None:
        with tempfile.TemporaryDirectory() as temp, \
                ProjectStore(str(Path(temp) / "project.sqlite")) as store:
            root = Path(temp)
            video, music = root / "camera.mp4", root / "music.wav"
            subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=24:d=2",
                "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
                "-c:v", "libx264", "-c:a", "aac", str(video),
            ], check=True, capture_output=True)
            subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                "sine=frequency=250:sample_rate=48000:duration=3", str(music),
            ], check=True, capture_output=True)
            service = EditService(store)
            pid = "ducking"
            service.create_project(pid, width=160, height=90)
            serial = 0

            def project():
                return service.get_project(pid)

            def command(kind, payload):
                nonlocal serial
                serial += 1
                return Command(type=kind, payload=payload, project_id=pid,
                               expected_revision=project().revision,
                               command_id=f"duck-{serial}", actor=Actor("human", "test"))

            def edit(operation, **payload):
                return service.execute(command(operation, payload))

            def rat(n, d=1):
                return {"num": n, "den": d}

            edit("track.add", trackId="picture", kind="video")
            edit("track.add", trackId="music", kind="audio")
            edit("clip.insert", trackId="picture", clipId="voice", sourcePath=str(video),
                 timelineStart=rat(3, 4), timelineEnd=rat(9, 4))
            edit("clip.insert", trackId="picture", clipId="other-key", sourcePath=str(video),
                 timelineStart=rat(5, 2), timelineEnd=rat(3))
            edit("clip.insert", trackId="music", clipId="bed", sourcePath=str(music),
                 timelineStart=rat(0), timelineEnd=rat(3))

            def levels(label):
                out = root / f"{label}.mp4"
                RenderService().render(project(), str(out))
                raw = subprocess.run([
                    "ffmpeg", "-v", "error", "-xerror", "-i", str(out),
                    "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-",
                ], check=True, capture_output=True).stdout
                samples = np.frombuffer(raw, dtype="<i2")[69600:79200]
                self.assertEqual(len(samples), 9600)
                t = np.arange(len(samples)) / 48000
                return [float(abs(2 * np.mean(samples * np.exp(-2j * np.pi * f * t))))
                        for f in (250, 440)]

            normal_music, _ = levels("no-duck")
            edit("effect.add", clipId="bed", effectId="cutvoke.fx.sidechainDuck",
                 params={"keyClipIds": ["other-key", "voice"], "reductionDb": -14,
                         "thresholdDb": -41, "attackMs": 11})
            edit("track.update", trackId="music", locked=True)
            locked_revision = project().revision
            locked_before = project().sequence.to_dict()
            detach = {"clipId": "voice", "audioClipId": "voice-detached"}
            for invoke in service.preview_command, service.execute:
                with self.assertRaisesRegex(EditError, "track music is locked.*ducking key"):
                    invoke(command("clip.detachAudio", detach))
                self.assertEqual(project().revision, locked_revision)
                self.assertEqual(project().sequence.to_dict(), locked_before)

            edit("track.update", trackId="music", locked=False)
            before = project().sequence.to_dict()
            def get_effect():
                return next(t for t in project().sequence.tracks if t.id == "music").clips[0].effects[0]
            original_effect = get_effect()
            before_music, before_voice = levels("duck-before")
            self.assertLess(before_music, normal_music / 2)
            self.assertGreater(before_voice, 1000)
            preview = service.preview_command(command("clip.detachAudio", detach))
            self.assertIn("bed", {e["id"] for e in preview["changedEntities"]})
            self.assertEqual(project().sequence.to_dict(), before)

            lease = service.acquire_edit_lease(pid, owner="another-editor", ttl_seconds=30)
            with self.assertRaises(EditError) as blocked:
                edit("clip.detachAudio", **detach)
            self.assertEqual(blocked.exception.code, ErrorCode.EDIT_LOCKED)
            self.assertEqual(project().sequence.to_dict(), before)
            self.assertTrue(service.release_edit_lease(pid, lease["leaseId"]))

            change = edit("clip.detachAudio", **detach)
            self.assertIn({"type": "clip", "id": "bed", "change": "effect.updated",
                           "reason": "ducking_key_retargeted"}, change.changed_entities)
            expected_params = dict(original_effect["params"], keyClipIds=["other-key", "voice-detached"])
            self.assertEqual(get_effect(), dict(original_effect, params=expected_params))
            after_music, after_voice = levels("duck-after")
            self.assertAlmostEqual(after_music / before_music, 1, delta=.10)
            self.assertAlmostEqual(after_voice / before_voice, 1, delta=.10)
            edit("history.undo")
            self.assertEqual(project().sequence.to_dict(), before)
            self.assertEqual(EditService(store).get_project(pid).sequence.to_dict(), before)


if __name__ == "__main__":
    unittest.main()
