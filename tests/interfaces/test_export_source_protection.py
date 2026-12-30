"""Video exports must never replace a file explicitly referenced by their project."""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest.mock import patch

from PIL import Image

from cutvoke.domain.model import AssetReference, Clip, Project, Sequence, Track
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.cli import main
from cutvoke.interfaces.httpapi import HttpApi, build_handler
from cutvoke.rendering.render import RenderError, RenderService
from cutvoke.storage.project_directory import open_project_store
from cutvoke.storage.store import ProjectStore


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class ExportSourceProtectionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="cv-source-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "generated.mp4"
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=320x180:r=24:d=2",
            "-f", "lavfi", "-i", "color=blue:s=320x180:r=24:d=2",
            "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]",
            "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(self.source),
        ], check=True, timeout=30)
        self.original = self.observe(self.source)
        self.renderer = RenderService(gpu_effects=False)
        self.renderer.gpu_acceleration = False

    @staticmethod
    def observe(path):
        path = Path(path)
        stream = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
            "stream=width,height,duration,nb_frames", "-of", "json", str(path),
        ], timeout=15))["streams"][0]
        rgb = subprocess.check_output([
            "ffmpeg", "-v", "error", "-i", str(path), "-frames:v", "1",
            "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
        ], timeout=15)
        return hashlib.sha256(path.read_bytes()).hexdigest(), stream, tuple(rgb)

    def assert_blue_output(self, path):
        _, stream, rgb = self.observe(path)
        self.assertEqual((stream["width"], stream["height"], int(stream["nb_frames"])), (160, 90, 24))
        self.assertGreater(rgb[2], 200)
        self.assertLess(rgb[0], 15)

    @contextlib.contextmanager
    def server(self):
        store = ProjectStore(str(self.root / "projects.sqlite"))
        svc = EditService(store)
        api = HttpApi(svc, self.renderer, media_dir=str(self.root / "media"))
        server = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(api))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}/api/v1"
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        def http(route, body=None, *, raw=None):
            contents = raw if raw is not None else json.dumps(body).encode() if body is not None else None
            content_type = "application/octet-stream" if raw is not None else "application/json"
            req = urllib.request.Request(base + route, data=contents, headers={"Content-Type": content_type})
            try:
                with opener.open(req, timeout=60) as response:
                    return response.status, json.load(response)
            except urllib.error.HTTPError as error:
                return error.code, json.load(error)
        try:
            yield http
        finally:
            server.shutdown()
            server.server_close()
            thread.join(5)
            api.close()
            store.close()

    def seed(self, http, pid):
        status, p = http("/projects", {"projectId": pid, "name": pid, "width": 160, "height": 90, "fps": 24})
        self.assertEqual(status, 201, p)
        status, asset = http("/assets?name=generated.mp4&projectId=" + pid, raw=self.source.read_bytes())
        self.assertEqual(status, 201, asset)
        status, p = http("/projects/" + pid)
        self.assertEqual(status, 200, p)
        status, result = http("/projects/" + pid + "/commands", {
            "type": "clip.insert", "payload": {"trackId": "v", "createTrackKind": "video",
            "clipId": "clip", "assetId": asset["assetId"], "sourceStart": {"num": 2, "den": 1},
            "timelineStart": {"num": 0, "den": 1}, "timelineEnd": {"num": 1, "den": 1}},
            "expectedRevision": p["revision"], "commandId": pid + "-insert",
            "actor": {"kind": "human", "id": "test"},
        })
        self.assertEqual(status, 200, result)
        return asset, http("/projects/" + pid)[1]

    def wait_job(self, http, job_id):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            status, job = http("/jobs/" + job_id)
            self.assertEqual(status, 200, job)
            if job["status"] not in {"queued", "running"}:
                return job
            time.sleep(.025)
        self.fail("export queue timeout")

    def test_real_sync_imported_source_and_ordinary_overwrite(self):
        with self.server() as http:
            asset, before_project = self.seed(http, "sync")
            source = Path(asset["path"])
            before = self.observe(source)
            self.assertEqual(before, self.original)
            output = self.root / "ordinary.mp4"
            for quality in ("low", "high"):
                status, receipt = http("/projects/sync/export", {
                    "outPath": str(output), "quality": quality, "jobId": "ordinary-" + quality})
                self.assertEqual(status, 200, receipt)
                self.assert_blue_output(output)
                self.assertEqual(self.observe(source), before)
                if quality == "low":
                    first = self.observe(output)
            self.assertNotEqual(self.observe(output)[0], first[0])
            status, receipt = http("/projects/sync/export", {
                "outPath": str(source), "quality": "low", "jobId": "protected"})
            self.assertEqual(self.observe(source), before, f"source replaced; status={status}, receipt={receipt}")
            self.assertEqual(status, 500, receipt)
            self.assertEqual(receipt["error"]["code"], "RENDER_FAILED")
            self.assertIn("EXPORT_SOURCE_CONFLICT", receipt["error"]["message"])
            self.assertEqual(http("/projects/sync")[1], before_project)
            self.assertEqual(self.observe(self.source), self.original)
            status, job = http("/jobs/protected")
            self.assertEqual(status, 200, job)
            self.assertEqual(job["status"], "failed")
            self.assertIsNone(job["result"])

    def test_real_queue_explicit_overwrite_of_source(self):
        with self.server() as http:
            asset, before_project = self.seed(http, "queue")
            source = Path(asset["path"])
            before = self.observe(source)
            for overwrite in (False, True):
                status, enqueued = http("/projects/queue/exports", {
                    "outPath": str(source), "quality": "low", "overwrite": overwrite, "versioned": False})
                self.assertEqual(status, 202, enqueued)
                job = self.wait_job(http, enqueued["jobId"])
                self.assertEqual(self.observe(source), before, f"source replaced; job={job}")
                self.assertEqual(job["status"], "failed")
                self.assertIsNone(job["result"])
                if overwrite:
                    self.assertIn("EXPORT_SOURCE_CONFLICT", job["error"]["message"])
            self.assertEqual(http("/projects/queue")[1], before_project)

    @staticmethod
    def clip(path, ident="clip", start=0, end=1, source_start=2, **kwargs):
        return Clip(ident, AssetReference(ident, str(path)), R.of(start), R.of(end), R.of(source_start), **kwargs)

    def project(self, source=None):
        seq = Sequence("s", 160, 90, R.of(24), tracks=[
            Track("v", "video", [self.clip(source or self.source)])])
        return Project("2", "synthetic", "0", seq)

    def assert_protected(self, project, path, *, observed=None, **kwargs):
        before = observed if observed is not None else self.observe(path)
        with self.assertRaisesRegex(RenderError, "EXPORT_SOURCE_CONFLICT"):
            self.renderer.render(project, str(path), quality="low", overwrite=True, **kwargs)
        self.assertEqual(self.observe(path), before)

    def test_normalized_same_source_path(self):
        # A literal dot component, not just a normalized Path object.
        self.assert_protected(self.project(), str(self.root) + "/./generated.mp4")

    def test_inactive_sequence_hidden_and_range_excluded_sources(self):
        for mode in ("inactive", "hidden", "range", "nested"):
            with self.subTest(mode=mode):
                project = self.project()
                target = self.root / (mode + ".mp4")
                shutil.copyfile(self.source, target)
                clip = self.clip(target, "later", 2, 3, source_start=0)
                options = {}
                if mode == "inactive":
                    project.sequences.append(Sequence("other", 160, 90, R.of(24),
                        tracks=[Track("other-v", "video", [clip])]))
                elif mode == "hidden":
                    project.sequence.tracks.append(Track("hidden-v", "video", [clip], visible=False))
                elif mode == "nested":
                    nested = Sequence("nested", 160, 90, R.of(24), tracks=[
                        Track("nested-v", "video", [self.clip(target, "nested-child")])])
                    container = Clip("container", AssetReference("", ""), R.of(0), R.of(1), R.of(0), nested=nested)
                    project.sequence.tracks.append(Track("hidden-nested", "video", [container], visible=False))
                else:
                    project.sequence.tracks[0].clips.append(clip)
                    options = {"output_start": 0, "output_duration": 1}
                self.assert_protected(project, target, **options)

    def test_source_symlink_target_and_output_symlink(self):
        target = self.root / "source-link.mp4"
        try:
            target.symlink_to(self.source)
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"symlinks unavailable: {error}")
        for direction in ("source-link", "target-link"):
            with self.subTest(direction=direction):
                if direction == "source-link":
                    self.assert_protected(self.project(target), self.source)
                else:
                    # Separate copy so the red arm above cannot mask this case.
                    target2 = self.root / "different-source.mp4"
                    shutil.copyfile(self.source, target2)
                    output_link = self.root / "output-link.mp4"
                    output_link.symlink_to(target2)
                    self.assert_protected(self.project(target2), output_link)
                    self.assertTrue(output_link.is_symlink())
        self.assertTrue(target.is_symlink())

    def hardlink(self, dst, src):
        try:
            os.link(src, dst)
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"hardlinks unavailable: {error}")

    def test_hardlink_alias(self):
        target = self.root / "alias.mp4"
        self.hardlink(target, self.source)
        self.assert_protected(self.project(), target)
        self.assertTrue(os.path.samefile(self.source, target))

    def test_declared_disabled_effect_dependency(self):
        lut = self.root / "unused.cube"
        lut.write_bytes(b"# Test-only, disabled LUT reference\n")
        target = self.root / "lut-alias.mp4"
        self.hardlink(target, lut)
        project = self.project()
        project.sequence.tracks[0].clips[0].effects.append({
            "effectId": "cutvoke.fx.lut", "instanceId": "lut", "version": "1.0.0",
            "enabled": False, "params": {"file": str(lut)},
        })
        with self.assertRaisesRegex(RenderError, "EXPORT_SOURCE_CONFLICT"):
            self.renderer.render(project, str(target), quality="low", overwrite=True)
        self.assertTrue(os.path.samefile(lut, target))
        self.assertEqual(lut.read_bytes(), b"# Test-only, disabled LUT reference\n")

    def test_late_hardlink_before_direct_and_window_publication(self):
        alias_probe = self.root / "hardlink-capability"
        self.hardlink(alias_probe, self.source)
        alias_probe.unlink()
        for dense in (False, True):
            with self.subTest(dense=dense):
                project = self.project()
                if dense:
                    still = self.root / "red.png"
                    Image.new("RGB", (160, 90), "red").save(still)
                    project.sequence.tracks[0].clips = [
                        Clip(f"c{i}", AssetReference("red", str(still)), R.from_float(i*.5),
                             R.from_float((i+1)*.5), R.of(0)) for i in range(25)]
                    project.sequences.append(Sequence("inactive", 160, 90, R.of(24),
                        tracks=[Track("other", "video", [self.clip(self.source, "protected")])]))
                out = self.root / ("windows.mp4" if dense else "direct.mp4")
                verify = self.renderer._verify
                verified = []
                def late_alias(path, *args, **kwargs):
                    result = verify(path, *args, **kwargs)
                    if Path(path).name == ("final.mp4" if dense else "video.mp4"):
                        self.assertFalse(out.exists())
                        os.link(self.source, out)
                        verified.append(Path(path))
                    return result
                with patch.object(self.renderer, "_verify", side_effect=late_alias):
                    with self.assertRaisesRegex(RenderError, "EXPORT_SOURCE_CONFLICT"):
                        self.renderer.render(project, str(out), quality="low", overwrite=True,
                                             capture_output_identity=not dense)
                self.assertEqual(len(verified), 1)
                self.assertFalse(verified[0].parent.exists())
                self.assertTrue(os.path.samefile(self.source, out))
                self.assertEqual(self.observe(out), self.original)

    def test_unrelated_output_with_missing_inactive_source(self):
        project = self.project()
        project.sequences.append(Sequence("offline", 160, 90, R.of(24),
            tracks=[Track("offline-v", "video", [self.clip(self.root / "missing.mp4")])]))
        output = self.root / "ordinary.mp4"
        shutil.copyfile(self.source, output)
        result = self.renderer.render(project, str(output), quality="low", overwrite=True)
        self.assertEqual(result["output_path"], str(output))
        self.assert_blue_output(output)
        self.assertEqual(self.observe(self.source), self.original)

    def test_guard_uncertain_identity_fails_closed_and_missing_is_distinct(self):
        # Candidate-only unit controls of the new identity helper, in addition
        # to the real render/API regressions above; no actual filesystem errors
        # or permissions are changed.
        from cutvoke.rendering.render import _ExportSourceGuard, ExportSourceConflict
        source = self.source
        output = self.root / "unrelated.mp4"
        shutil.copyfile(source, output)
        before_source, before_output = source.read_bytes(), output.read_bytes()
        real_stat = os.stat
        for phase in ("initial", "refresh"):
            for unknown in (source, output):
                for failure in ("zero-inode", "stat-error"):
                    with self.subTest(phase=phase, unknown=unknown.name, failure=failure):
                        guard = _ExportSourceGuard(self.project()) if phase == "refresh" else None
                        def uncertain(path, *args, **kwargs):
                            if os.fspath(path) == str(unknown):
                                if failure == "stat-error":
                                    raise PermissionError("simulated inaccessible metadata")
                                values = list(real_stat(path, *args, **kwargs))
                                values[1] = 0
                                return os.stat_result(values)
                            return real_stat(path, *args, **kwargs)
                        with patch("cutvoke.rendering.render.os.stat", side_effect=uncertain):
                            if guard is None:
                                guard = _ExportSourceGuard(self.project())
                            with self.assertRaisesRegex(ExportSourceConflict, "cannot verify"):
                                guard.check(output, refresh=phase == "refresh")
                        self.assertEqual(source.read_bytes(), before_source)
                        self.assertEqual(output.read_bytes(), before_output)

        missing = self.root / "offline.mp4"
        project = self.project()
        project.sequences.append(Sequence("offline", 160, 90, R.of(24),
            tracks=[Track("offline-v", "video", [self.clip(missing)])]))
        guard = _ExportSourceGuard(project)
        guard.check(output)
        guard.check(output, refresh=True)
        # A missing path still names an original dependency: do not populate
        # that path with an export just because there isn't an inode to compare.
        with self.assertRaisesRegex(ExportSourceConflict, "aliases a project source"):
            guard.check(missing, refresh=True)
        self.assertFalse(missing.exists())

    def test_cli_directory_source_in_exports(self):
        db = self.root / "catalog.sqlite"
        store = open_project_store(str(db))
        svc = EditService(store)
        try:
            project = svc.create_project("directory", width=160, height=90, fps=R.of(24))
            source = store.directory(project.project_id) / "exports" / "used-prior-output.mp4"
            shutil.copyfile(self.source, source)
            project.sequence.tracks = [Track("v", "video", [self.clip(source)])]
            store.save(project)
            before_project = store.load(project.project_id).to_dict()
            self.assertEqual(before_project["sequence"]["tracks"][0]["clips"][0]["assetRef"]["sourcePath"], str(source))
        finally:
            svc.close()
            store.close()
        with contextlib.redirect_stdout(io.StringIO()) as stdout:
            status = main(["export", "--project", "directory", "--out", str(source),
                           "--data", str(db), "--quality", "low", "--json"])
        result = json.loads(stdout.getvalue())
        self.assertEqual(self.observe(source), self.original, f"directory source replaced: {result}")
        self.assertEqual(status, 5, result)
        self.assertEqual(result["error"]["code"], "RENDER_FAILED")
        self.assertIn("EXPORT_SOURCE_CONFLICT", result["error"]["message"])
        store = open_project_store(str(db))
        try:
            self.assertEqual(store.load("directory").to_dict(), before_project)
            jobs = store.list_export_jobs("directory")
            self.assertEqual(len(jobs), 1)
            self.assertEqual(jobs[0]["status"], "failed")
            self.assertIsNone(jobs[0]["result"])
        finally:
            store.close()


if __name__ == "__main__":
    unittest.main()
