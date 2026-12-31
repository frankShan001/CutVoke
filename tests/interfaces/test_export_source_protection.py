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


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class ImageExportSourceProtectionTests(unittest.TestCase):
    """Actual public still/cover writers, including their publication boundary."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="cv-image-source-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    @staticmethod
    def observe(path):
        path = Path(path)
        if not path.exists():
            return None
        with Image.open(path) as image:
            return (hashlib.sha256(path.read_bytes()).hexdigest(), image.size,
                    image.convert("RGB").getpixel((0, 0)))

    @staticmethod
    def clip(path, ident, start, end):
        return Clip(ident, AssetReference(ident, str(path)), R.of(start), R.of(end), R.of(0), linked=False)

    @contextlib.contextmanager
    def scenario(self, name, *, directory=True, temporary_name=False, inactive=False):
        root = self.root/name
        root.mkdir()
        store = open_project_store(str(root/"catalog.sqlite")) if directory else ProjectStore(str(root/"legacy.sqlite"))
        service = EditService(store)
        renderer = RenderService(gpu_effects=False)
        renderer.gpu_acceleration = False
        api = HttpApi(service, renderer, media_dir=str(root/"media"))
        project = service.create_project(name, width=160, height=90, fps=R.of(24))
        exportdir = store.directory(name)/"exports" if directory else root
        red = exportdir/("result.png.tmp.png" if temporary_name else "referenced.png")
        blue = exportdir/"blue.png"
        Image.new("RGB", (320, 180), (255, 0, 0)).save(red)
        Image.new("RGB", (320, 180), (0, 0, 255)).save(blue)
        redclip, blueclip = self.clip(red, "red", 0, 1), self.clip(blue, "blue", 1, 2)
        project.sequence.tracks = [Track("v", "video", [blueclip] if inactive else [redclip, blueclip])]
        if inactive:
            project.sequences.append(Sequence("inactive", 160, 90, R.of(24),
                                              tracks=[Track("inactive-v", "video", [redclip])]))
        store.save(project)
        before_project = store.load(name).to_dict()
        before_source = self.observe(red)
        server = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(api))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        base = f"http://127.0.0.1:{server.server_port}/api/v1/projects/{name}"
        def send(kind, target, command_id="export"):
            if kind == "cover":
                route, payload = "/cover", {"outPath": str(target), "t": 1.25, "width": 160}
            else:
                route, payload = "/commands", {
                    "type": "export.still", "payload": {"outPath": str(target), "timelineTime": 1.25},
                    "expectedRevision": before_project["revision"], "commandId": name+"-"+command_id,
                    "actor": {"kind": "human", "id": "synthetic"}}
            req = urllib.request.Request(base+route, data=json.dumps(payload).encode(),
                                         headers={"Content-Type": "application/json"})
            try:
                with opener.open(req, timeout=45) as response:
                    return response.status, json.load(response)
            except urllib.error.HTTPError as error:
                return error.code, json.load(error)
        try:
            yield send, exportdir, red, before_source, store, before_project
        finally:
            server.shutdown()
            server.server_close()
            thread.join(5)
            api.close()
            store.close()

    def assert_blue(self, path):
        image = self.observe(path)
        self.assertEqual(image[1:], ((160, 90), (0, 0, 255)))

    def test_public_still_and_cover_refuse_replacing_referenced_source(self):
        for kind in ("still", "cover"):
            for directory in (True, False):
                with self.subTest(kind=kind, directory=directory):
                    name = f"{kind}-{directory}"
                    with self.scenario(name, directory=directory) as (send, outdir, source, before, store, snapshot):
                        # Preserve legacy overwrite behavior for a distinct output.
                        ordinary = outdir/"ordinary.png"
                        Image.new("RGB", (32, 32), (0, 255, 0)).save(ordinary)
                        status, receipt = send(kind, ordinary, "ordinary")
                        self.assertEqual(status, 200, receipt)
                        self.assert_blue(ordinary)
                        self.assertEqual(self.observe(source), before)
                        status, receipt = send(kind, source, "protected")
                        self.assertEqual(self.observe(source), before, f"source overwritten: {status}: {receipt}")
                        self.assertEqual(status, 400, receipt)
                        self.assertEqual(receipt["error"]["code"], "INVALID_ARGUMENT")
                        self.assertIn("EXPORT_SOURCE_CONFLICT", receipt["error"]["message"])
                        self.assertEqual(store.load(name).to_dict(), snapshot)

    def test_still_does_not_delete_a_source_named_like_old_staging_file(self):
        name = "temporary-name"
        with self.scenario(name, temporary_name=True) as (send, outdir, source, before, store, snapshot):
            target = outdir/"result.png"
            status, receipt = send("still", target)
            self.assertEqual(status, 200, receipt)
            self.assertEqual(self.observe(source), before, f"source removed: {receipt}")
            self.assert_blue(target)
            self.assertEqual(store.load(name).to_dict(), snapshot)
            self.assertFalse(list(outdir.glob(".cutvoke-still-*")))

    def test_public_still_and_cover_protect_other_sequence_reference(self):
        for kind in ("still", "cover"):
            with self.subTest(kind=kind):
                name = "inactive-"+kind
                with self.scenario(name, inactive=True) as (send, outdir, source, before, store, snapshot):
                    status, receipt = send(kind, source)
                    self.assertEqual(self.observe(source), before)
                    self.assertEqual(status, 400, receipt)
                    self.assertIn("EXPORT_SOURCE_CONFLICT", receipt["error"]["message"])
                    self.assertEqual(store.load(name).to_dict(), snapshot)

    def test_public_image_export_rejects_hardlink_alias(self):
        for kind in ("still", "cover"):
            with self.subTest(kind=kind):
                name = "alias-"+kind
                with self.scenario(name, directory=False) as (send, outdir, source, before, store, snapshot):
                    alias = outdir/"alias.png"
                    try:
                        os.link(source, alias)
                    except (OSError, NotImplementedError) as error:
                        self.skipTest(f"hardlinks unavailable: {error}")
                    status, receipt = send(kind, alias)
                    self.assertEqual(self.observe(source), before)
                    self.assertTrue(os.path.samefile(source, alias))
                    self.assertEqual(status, 400, receipt)
                    self.assertIn("EXPORT_SOURCE_CONFLICT", receipt["error"]["message"])
                    self.assertEqual(store.load(name).to_dict(), snapshot)

    def test_public_image_export_rejects_symlink_alias(self):
        for kind in ("still", "cover"):
            with self.subTest(kind=kind):
                name = "symlink-"+kind
                with self.scenario(name, directory=False) as (send, outdir, source, before, store, snapshot):
                    alias = outdir/"alias.png"
                    try:
                        alias.symlink_to(source)
                    except (OSError, NotImplementedError) as error:
                        self.skipTest(f"symlinks unavailable: {error}")
                    status, receipt = send(kind, alias)
                    self.assertEqual(self.observe(source), before)
                    self.assertTrue(alias.is_symlink())
                    self.assertTrue(os.path.samefile(source, alias))
                    self.assertEqual(status, 400, receipt)
                    self.assertIn("EXPORT_SOURCE_CONFLICT", receipt["error"]["message"])
                    self.assertEqual(store.load(name).to_dict(), snapshot)

    def test_encoder_failure_keeps_ordinary_existing_image_and_cleans_stage(self):
        for kind in ("still", "cover"):
            with self.subTest(kind=kind):
                name = "failed-"+kind
                with self.scenario(name) as (send, outdir, source, before, store, snapshot):
                    target = outdir/"existing.png"
                    Image.new("RGB", (48, 48), (0, 255, 0)).save(target)
                    existing = self.observe(target)
                    run = subprocess.run
                    staged = []
                    def fail_after_encode(cmd, *args, **kwargs):
                        result = run(cmd, *args, **kwargs)
                        path = Path(cmd[-1]) if isinstance(cmd, list) and isinstance(cmd[-1], str) else None
                        if (path is not None and path.parent.parent == outdir
                                and path.parent.name.startswith(".cutvoke-"+kind+"-")
                                and path.name == ("still.png" if kind == "still" else "cover.png")):
                            self.assertEqual(result.returncode, 0)
                            self.assert_blue(path)
                            staged.append(path.parent)
                            return subprocess.CompletedProcess(cmd, 1, result.stdout, "synthetic encoder error after staging")
                        return result
                    with patch("subprocess.run", side_effect=fail_after_encode):
                        status, receipt = send(kind, target)
                    self.assertEqual(len(staged), 1, receipt)
                    self.assertEqual(status, 400, receipt)
                    self.assertEqual(self.observe(target), existing)
                    self.assertEqual(self.observe(source), before)
                    self.assertFalse(staged[0].exists())
                    self.assertEqual(store.load(name).to_dict(), snapshot)

    def test_ordinary_transparent_still_and_jpeg_cover(self):
        source = self.root/"transparent.png"
        image = Image.new("RGBA", (160, 90), (0, 0, 0, 0))
        image.paste((0, 0, 255, 255), (40, 20, 120, 70))
        image.save(source)
        project = Project("2", "alpha-still", "0", Sequence("seq", 160, 90, R.of(24),
                          tracks=[Track("v", "video", [self.clip(source, "alpha", 0, 1)])]))
        target = self.root/"alpha.png"
        renderer = RenderService(gpu_effects=False)
        renderer.gpu_acceleration = False
        result = renderer.extract_still(project, 0.0, str(target), alpha=True)
        self.assertTrue(result["has_alpha"])
        with Image.open(target) as output:
            rgba = output.convert("RGBA")
            self.assertEqual(rgba.size, (160, 90))
            self.assertEqual(rgba.getpixel((0, 0))[3], 0)
            self.assertGreater(rgba.getpixel((80, 45))[2], 240)
            self.assertEqual(rgba.getpixel((80, 45))[3], 255)

        name = "jpeg-cover"
        with self.scenario(name) as (send, outdir, red, before, store, snapshot):
            target = outdir/"cover.jpg"
            status, receipt = send("cover", target)
            self.assertEqual(status, 200, receipt)
            with Image.open(target) as cover:
                self.assertEqual(cover.format, "JPEG")
                self.assertEqual(cover.size, (160, 90))
                r, g, b = cover.convert("RGB").getpixel((0, 0))
                self.assertLess(max(r, g), 16)
                self.assertGreater(b, 240)
            self.assertEqual(self.observe(red), before)
            self.assertEqual(store.load(name).to_dict(), snapshot)

    def test_late_alias_at_staged_image_verification(self):
        for kind in ("still", "cover"):
            with self.subTest(kind=kind):
                name = "late-"+kind
                with self.scenario(name, directory=False) as (send, outdir, source, before, store, snapshot):
                    target = outdir/"late.png"
                    probe = RenderService.probe_media
                    witness = []
                    alias_probe = outdir/"capability"
                    try:
                        os.link(source, alias_probe)
                        alias_probe.unlink()
                    except (OSError, NotImplementedError) as error:
                        self.skipTest(f"hardlinks unavailable: {error}")
                    def late(renderer, path, *args, **kwargs):
                        result = probe(renderer, path, *args, **kwargs)
                        candidate = Path(path)
                        if (candidate.parent.parent == outdir
                                and candidate.parent.name.startswith(".cutvoke-"+kind+"-")
                                and candidate.name == ("still.png" if kind == "still" else "cover.png")):
                            self.assertFalse(target.exists())
                            self.assert_blue(candidate)
                            os.link(source, target)
                            witness.append(candidate.parent)
                        return result
                    with patch.object(RenderService, "probe_media", late):
                        status, receipt = send(kind, target)
                    self.assertEqual(len(witness), 1, f"image was not verified in a unique staging directory: {receipt}")
                    self.assertTrue(os.path.samefile(source, target))
                    self.assertEqual(self.observe(source), before)
                    self.assertEqual(status, 400, receipt)
                    self.assertIn("EXPORT_SOURCE_CONFLICT", receipt["error"]["message"])
                    self.assertFalse(witness[0].exists())
                    self.assertEqual(store.load(name).to_dict(), snapshot)

@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class AudioExportSourceProtectionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="cv-audio-source-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    @staticmethod
    def observe(path):
        import numpy as np
        path = Path(path)
        if not path.exists():
            return None
        stream = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries",
            "stream=duration,sample_rate", "-of", "json", str(path)], timeout=20))["streams"][0]
        pcm = np.frombuffer(subprocess.check_output([
            "ffmpeg", "-v", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", "48000",
            "-t", "0.5", "-f", "f32le", "-"], timeout=20), dtype="<f4")
        hz = np.argmax(np.abs(np.fft.rfft(pcm*np.hanning(len(pcm)))))*48000/len(pcm)
        return hashlib.sha256(path.read_bytes()).hexdigest(), float(stream["duration"]), round(float(hz))

    def assert_trimmed(self, path):
        _, duration, hz = self.observe(path)
        self.assertAlmostEqual(duration, 1.0, places=3)
        self.assertLessEqual(abs(hz-880), 8)

    @contextlib.contextmanager
    def scenario(self, name, *, directory=True, temporary_name=False):
        root = self.root/name
        root.mkdir()
        store = open_project_store(str(root/"catalog.sqlite")) if directory else ProjectStore(str(root/"legacy.sqlite"))
        service = EditService(store)
        renderer = RenderService(gpu_effects=False)
        renderer.gpu_acceleration = False
        api = HttpApi(service, renderer, media_dir=str(root/"media"))
        project = service.create_project(name, width=160, height=90, fps=R.of(24))
        exportdir = store.directory(name)/"exports" if directory else root
        source = exportdir/("result.m4a.tmp.m4a" if temporary_name else "referenced.m4a")
        image = exportdir/"picture.png"
        Image.new("RGB", (160, 90), (0, 0, 255)).save(image)
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                        "sine=frequency=440:sample_rate=48000:duration=2", "-f", "lavfi", "-i",
                        "sine=frequency=880:sample_rate=48000:duration=2", "-filter_complex",
                        "[0:a][1:a]concat=n=2:v=0:a=1[a]", "-map", "[a]", "-c:a", "aac", str(source)],
                       check=True, timeout=30)
        project.sequence.tracks = [
            Track("v", "video", [Clip("picture", AssetReference("picture", str(image)),
                                       R.of(0), R.of(1), R.of(0), linked=False)]),
            Track("a", "audio", [Clip("tone", AssetReference("tone", str(source)),
                                       R.of(0), R.of(1), R.of(2), linked=False)])]
        store.save(project)
        snapshot = store.load(name).to_dict()
        before = self.observe(source)
        server = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(api))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        base = f"http://127.0.0.1:{server.server_port}/api/v1/projects/{name}"
        def send(target=None, overwrite=False, tag="export", *, preview=False):
            route = "/interactive-audio" if preview else "/commands"
            payload = {"clipId": "tone"} if preview else {
                "type": "audio.export", "payload": {"outPath": str(target), "overwrite": overwrite},
                "expectedRevision": snapshot["revision"], "commandId": name+"-"+tag,
                "actor": {"kind": "human", "id": "synthetic"}}
            req = urllib.request.Request(base+route, data=json.dumps(payload).encode(),
                                         headers={"Content-Type": "application/json"})
            try:
                with opener.open(req, timeout=45) as response:
                    return response.status, response.read() if preview else json.load(response)
            except urllib.error.HTTPError as error:
                return error.code, json.load(error)
        try:
            yield send, exportdir, source, before, store, snapshot, renderer, project
        finally:
            server.shutdown()
            server.server_close()
            thread.join(5)
            api.close()
            store.close()

    def test_public_audio_export_protects_source_and_ordinary_overwrite(self):
        for directory in (True, False):
            with self.subTest(directory=directory):
                name = f"audio-{directory}"
                with self.scenario(name, directory=directory) as (send, outdir, source, before, store, snapshot, _r, _p):
                    ordinary = outdir/"ordinary.m4a"
                    status, receipt = send(ordinary, False, "ordinary")
                    self.assertEqual(status, 200, receipt)
                    self.assert_trimmed(ordinary)
                    normal = self.observe(ordinary)
                    status, receipt = send(ordinary, False, "no-overwrite")
                    self.assertEqual(status, 400, receipt)
                    self.assertEqual(self.observe(ordinary), normal)
                    ordinary.write_bytes(b"unrelated old output")
                    status, receipt = send(ordinary, True, "overwrite")
                    self.assertEqual(status, 200, receipt)
                    self.assert_trimmed(ordinary)
                    self.assertEqual(self.observe(source), before)
                    for overwrite in (False, True):
                        status, receipt = send(source, overwrite, "source-"+str(overwrite))
                        self.assertEqual(self.observe(source), before, f"source overwritten: {receipt}")
                        self.assertEqual(status, 400, receipt)
                        if overwrite:
                            self.assertIn("EXPORT_SOURCE_CONFLICT", receipt["error"]["message"])
                    self.assertEqual(store.load(name).to_dict(), snapshot)

    def test_audio_export_does_not_use_predictable_staging_source(self):
        name = "audio-old-stage"
        with self.scenario(name, temporary_name=True) as (send, outdir, source, before, store, snapshot, _r, _p):
            target = outdir/"result.m4a"
            status, receipt = send(target)
            self.assertEqual(self.observe(source), before, f"source harmed: {receipt}")
            self.assertEqual(status, 200, receipt)
            self.assert_trimmed(target)
            self.assertEqual(store.load(name).to_dict(), snapshot)
            self.assertFalse(list(outdir.glob(".cutvoke-audio-*")))

    def test_audio_export_rejects_hardlink_and_symlink_alias(self):
        for link in ("hardlink", "symlink"):
            with self.subTest(link=link):
                name = "audio-"+link
                with self.scenario(name, directory=False) as (send, outdir, source, before, store, snapshot, _r, _p):
                    target = outdir/"alias.m4a"
                    try:
                        if link == "hardlink":
                            os.link(source, target)
                        else:
                            target.symlink_to(source)
                    except (OSError, NotImplementedError) as error:
                        self.skipTest(f"{link} unavailable: {error}")
                    status, receipt = send(target, True)
                    self.assertEqual(self.observe(source), before)
                    self.assertTrue(os.path.samefile(source, target))
                    self.assertEqual(status, 400, receipt)
                    self.assertIn("EXPORT_SOURCE_CONFLICT", receipt["error"]["message"])
                    self.assertEqual(store.load(name).to_dict(), snapshot)

    def test_audio_export_late_source_alias_no_replace_and_cancel(self):
        from cutvoke.rendering.render import RenderCancelled
        for mode in ("alias", "ordinary-arrival", "cancel"):
            with self.subTest(mode=mode):
                name = "audio-late-"+mode
                with self.scenario(name, directory=False) as (_send, outdir, source, before, store, snapshot, renderer, project):
                    target = outdir/"late.m4a"
                    event = threading.Event()
                    sentinel = b"unrelated existing/arriving output"
                    if mode == "cancel":
                        target.write_bytes(sentinel)
                    if mode == "alias":
                        check = outdir/"capability"
                        try:
                            os.link(source, check)
                            check.unlink()
                        except (OSError, NotImplementedError) as error:
                            self.skipTest(f"hardlinks unavailable: {error}")
                    probe = renderer.probe_media
                    witness = []
                    def late(path, *args, **kwargs):
                        result = probe(path, *args, **kwargs)
                        p = Path(path)
                        staged = (p.parent.parent == outdir and p.parent.name.startswith(".cutvoke-audio-")
                                  and p.name == "audio.m4a")
                        if staged or str(p) == str(target)+".tmp.m4a":
                            self.assert_trimmed(p)
                            witness.append(p)
                            if mode == "alias":
                                os.link(source, target)
                            elif mode == "ordinary-arrival":
                                target.write_bytes(sentinel)
                            else:
                                event.set()
                        return result
                    expected = RenderCancelled if mode == "cancel" else RenderError
                    message = {"alias": "EXPORT_SOURCE_CONFLICT", "ordinary-arrival": "output appeared",
                               "cancel": "cancelled"}[mode]
                    with patch.object(renderer, "probe_media", late):
                        with self.assertRaisesRegex(expected, message):
                            renderer.render_audio_only(project, str(target), overwrite=mode!="ordinary-arrival",
                                                       cancel_event=event)
                    self.assertEqual(len(witness), 1)
                    self.assertFalse(witness[0].exists())
                    if mode == "alias":
                        self.assertTrue(os.path.samefile(source, target))
                    else:
                        self.assertEqual(target.read_bytes(), sentinel)
                    self.assertEqual(self.observe(source), before)
                    self.assertEqual(store.load(name).to_dict(), snapshot)
                    self.assertFalse(list(outdir.glob(".cutvoke-audio-*")))

    def test_audio_export_pre_cancel_preserves_source(self):
        from cutvoke.rendering.render import RenderCancelled
        name = "audio-cancelled"
        with self.scenario(name) as (_send, outdir, source, before, _store, _snapshot, renderer, project):
            event = threading.Event()
            event.set()
            with self.assertRaises(RenderCancelled):
                renderer.render_audio_only(project, str(source), overwrite=True, cancel_event=event)
            self.assertEqual(self.observe(source), before)
            self.assertFalse(list(outdir.glob(".cutvoke-audio-*")))

    def test_actual_interactive_audio_preview_cache_miss_and_hit(self):
        name = "audio-preview"
        with self.scenario(name) as (send, outdir, source, before, store, snapshot, renderer, _project):
            with patch.object(renderer, "render_audio_only", wraps=renderer.render_audio_only) as actual:
                status, fresh = send(preview=True)
                self.assertEqual(status, 200, fresh)
                self.assertIsInstance(fresh, bytes)
                status, cached = send(preview=True)
                self.assertEqual(status, 200, cached)
                self.assertEqual(fresh, cached)
                self.assertEqual(actual.call_count, 1)
            preview = outdir/"preview-check.m4a"
            preview.write_bytes(fresh)
            self.assert_trimmed(preview)
            self.assertEqual(self.observe(source), before)
            self.assertEqual(store.load(name).to_dict(), snapshot)

if __name__ == "__main__":
    unittest.main()
