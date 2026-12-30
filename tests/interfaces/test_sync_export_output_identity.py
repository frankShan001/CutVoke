"""Real synchronous HTTP exports must not present obsolete receipts as files."""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
from unittest.mock import patch

from PIL import Image

from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import HttpApi, build_handler
from cutvoke.rendering.render import RenderService
from cutvoke.storage.store import ProjectStore


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class SyncExportOutputIdentityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="cutvoke-sync-export-identity-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.database = self.root / "projects.sqlite"
        with contextlib.closing(ProjectStore(str(self.database))) as store:
            service = EditService(store)
            for pid, width, height, duration, rgb in (
                ("a", 320, 180, 2, (230, 25, 35)),
                ("b", 384, 216, 3, (15, 200, 45)),
            ):
                source = self.root / f"{pid}.png"
                Image.new("RGB", (width, height), rgb).save(source)
                project = service.create_project(pid, width=width, height=height, fps=R.of(24))
                project.sequence.tracks = [Track("v", "video", [Clip(
                    "c", AssetReference("source", str(source)), R.of(0), R.of(duration), R.of(0))])]
                store.save(project)

    @contextlib.contextmanager
    def server(self):
        store = ProjectStore(str(self.database))
        renderer = RenderService(gpu_effects=False)
        renderer.gpu_acceleration = False
        api = HttpApi(EditService(store), renderer, media_dir=str(self.root / "media"))
        server = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(api))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/api/v1"
        finally:
            server.shutdown()
            server.server_close()
            thread.join(5)
            api.close()
            store.close()

    @staticmethod
    def request(base, pid, body):
        request = urllib.request.Request(f"{base}/projects/{pid}/export", method="POST",
                                         data=json.dumps(body).encode(),
                                         headers={"Content-Type": "application/json"})
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(request, timeout=45) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    @staticmethod
    def observed(path):
        stream = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=codec_name,width,height,nb_frames,duration", "-of", "json", str(path)
        ]))["streams"][0]
        return hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns, stream

    def assert_conflict(self, status, response):
        self.assertEqual(status, 409, response)
        self.assertEqual(response["error"]["code"], "EXPORT_OUTPUT_CHANGED")

    def test_overwrite_then_cached_replay_does_not_claim_new_bytes(self):
        path = self.root / "shared.mp4"
        a = {"outPath": str(path), "quality": "low", "range": {"start": 0, "end": 1}, "jobId": "a-low"}
        b = dict(a, quality="high", jobId="a-high")
        with self.server() as base:
            status, receipt = self.request(base, "a", a)
            self.assertEqual(status, 200, receipt)
            original = self.observed(path)
            self.assertEqual(receipt["videoEncoder"], "libx264")
            self.assertFalse(receipt["encoderFallback"])
            status, replay = self.request(base, "a", a)
            self.assertEqual(status, 200, replay)
            self.assertTrue(replay["cached"])
            self.assertEqual(self.observed(path), original)
            status, replacement = self.request(base, "a", b)
            self.assertEqual(status, 200, replacement)
            fresh = self.observed(path)
            # Same dimensions, frame count, duration and codec, but different bytes.
            self.assertNotEqual(fresh[0], original[0])
            self.assertEqual(fresh[2], original[2])
            self.assert_conflict(*self.request(base, "a", a))
            self.assertEqual(self.observed(path), fresh)
            status, mismatch = self.request(base, "a", dict(b, jobId=a["jobId"]))
            self.assertEqual(status, 409, mismatch)
            self.assertEqual(mismatch["error"]["code"], "IDEMPOTENCY_MISMATCH")
        # Same persistent ledger, new service / HTTP server. Prior cached identity survives.
        with self.server() as base:
            status, current = self.request(base, "a", b)
            self.assertEqual(status, 200, current)
            self.assertTrue(current["cached"])
            self.assertEqual(self.observed(path), fresh)
            c = {"outPath": str(path), "quality": "medium", "jobId": "other-project"}
            status, other = self.request(base, "b", c)
            self.assertEqual(status, 200, other)
            self.assertEqual((other["width"], other["height"], other["duration"]), (384, 216, 3.0))
            observed = self.observed(path)
            self.assert_conflict(*self.request(base, "a", b))
            self.assertEqual(self.observed(path), observed)
            status, replay = self.request(base, "b", c)
            self.assertEqual(status, 200, replay)
            self.assertTrue(replay["cached"])
            path.unlink()
            self.assert_conflict(*self.request(base, "b", c))
            self.assertFalse(path.exists())
        with contextlib.closing(ProjectStore(str(self.database))) as store:
            # Historical receipt remains a truthful record of the completed export.
            for job_id, width, duration in (("a-low", 320, 1), ("a-high", 320, 1), ("other-project", 384, 3)):
                row = store.get_export_job(job_id)
                self.assertEqual(row["status"], "succeeded")
                self.assertEqual((row["result"]["width"], row["result"]["duration"]), (width, duration))

    def test_missing_legacy_proof_fails_closed_and_exact_new_replay_works(self):
        path = self.root / "legacy.mp4"
        body = {"outPath": str(path), "quality": "medium", "jobId": "legacy"}
        with self.server() as base:
            status, first = self.request(base, "a", body)
            self.assertEqual(status, 200, first)
            original = self.observed(path)
        # Simulate a genuine historical row from an older engine, preserving its hash and job ID.
        with contextlib.closing(ProjectStore(str(self.database))) as store:
            old = dict(store.get_export_job("legacy")["result"])
            old.pop("outputIdentity", None)
            store.finish_export_job("legacy", status="succeeded", result=old)
        with self.server() as base:
            self.assert_conflict(*self.request(base, "a", body))
            self.assertEqual(self.observed(path), original)
            fresh = dict(body, outPath=str(self.root / "fresh.mp4"), jobId="fresh")
            first_status, first = self.request(base, "a", fresh)
            self.assertEqual(first_status, 200, first)
            second_status, second = self.request(base, "a", fresh)
            self.assertEqual(second_status, 200, second)
            self.assertTrue(second["cached"])

    def test_same_bytes_relinked_path_is_not_the_original_publication(self):
        path = self.root / "symlinked.mp4"
        request = {"outPath": str(path), "jobId": "symlinked"}
        with self.server() as base:
            status, first = self.request(base, "a", request)
            self.assertEqual(status, 200, first)
            moved = self.root / "actual.mp4"
            path.rename(moved)
            try:
                path.symlink_to(moved)
            except (OSError, NotImplementedError):
                self.skipTest("symbolic links unavailable")
            self.assert_conflict(*self.request(base, "a", request))
            self.assertTrue(path.is_symlink())
            self.assertTrue(moved.exists())

    def test_dense_window_final_output_is_bound_and_cached(self):
        # More than 24 clips and eight seconds selects the lossless-window path.
        with contextlib.closing(ProjectStore(str(self.database))) as store:
            service = EditService(store)
            source = self.root / "dense.png"
            Image.new("RGB", (160, 90), (20, 100, 180)).save(source)
            project = service.create_project("dense", width=160, height=90, fps=R.of(12))
            project.sequence.tracks = [Track("v", "video", [Clip(
                f"c{i}", AssetReference("source", str(source)), R.of(i, 2), R.of(i + 1, 2), R.of(0))
                for i in range(26)])]
            store.save(project)
        out = self.root / "dense.mp4"
        request = {"outPath": str(out), "quality": "low", "jobId": "dense"}
        with self.server() as base:
            status, first = self.request(base, "dense", request)
            self.assertEqual(status, 200, first)
            self.assertEqual(first["renderStrategy"], "lossless-windows")
            observation = self.observed(out)
            status, replay = self.request(base, "dense", request)
            self.assertEqual(status, 200, replay)
            self.assertTrue(replay["cached"])
            self.assertEqual(self.observed(out), observation)

    def test_late_ledger_finish_cannot_bind_newer_publishers_bytes(self):
        path = self.root / "late-ledger.mp4"
        a = {"outPath": str(path), "quality": "low", "jobId": "late-a"}
        b = {"outPath": str(path), "quality": "high", "jobId": "late-b"}
        before_a_commit, allow_a = threading.Event(), threading.Event()
        recorded = []
        original = ProjectStore.finish_export_job

        def gate(store, job_id, **options):
            if job_id == a["jobId"] and options.get("status") == "succeeded":
                # A has completed publication and gathered its own proof,
                # but B publishes and persists its result before A commits.
                recorded.append(options["result"].get("outputIdentity"))
                before_a_commit.set()
                if not allow_a.wait(25):
                    raise RuntimeError("ledger test timed out")
            return original(store, job_id, **options)

        with self.server() as base, patch.object(ProjectStore, "finish_export_job", gate):
            with ThreadPoolExecutor(2) as pool:
                pending = pool.submit(self.request, base, "a", a)
                try:
                    self.assertTrue(before_a_commit.wait(25))
                    a_bytes = self.observed(path)
                    status, newer = pool.submit(self.request, base, "b", b).result(timeout=35)
                    self.assertEqual(status, 200, newer)
                    b_bytes = self.observed(path)
                finally:
                    allow_a.set()
                status, older = pending.result(timeout=35)
                self.assertEqual(status, 200, older)
            self.assertNotEqual(a_bytes[0], b_bytes[0])
            self.assertEqual(recorded[0]["sha256"], a_bytes[0])
            self.assert_conflict(*self.request(base, "a", a))
            status, latest = self.request(base, "b", b)
            self.assertEqual(status, 200, latest)
            self.assertTrue(latest["cached"])
            self.assertEqual(self.observed(path), b_bytes)

    def test_two_requests_same_path_commit_receipts_for_their_own_publication(self):
        from cutvoke.rendering import render
        path = self.root / "concurrent.mp4"
        a = {"outPath": str(path), "quality": "low", "jobId": "concurrent-a"}
        b = {"outPath": str(path), "quality": "high", "jobId": "concurrent-b"}
        published_a, allow_a = threading.Event(), threading.Event()
        original = render._publish_verified_video
        count = [0]
        lock = threading.Lock()

        def gate(source, destination, *, overwrite):
            original(source, destination, overwrite=overwrite)
            with lock:
                count[0] += 1
                first = count[0] == 1
            if first:
                published_a.set()
                if not allow_a.wait(25):
                    raise RuntimeError("concurrent publication test timed out")

        with self.server() as base, patch.object(render, "_publish_verified_video", gate):
            with ThreadPoolExecutor(2) as pool:
                pending = pool.submit(self.request, base, "a", a)
                try:
                    self.assertTrue(published_a.wait(25))
                    status, newer = pool.submit(self.request, base, "b", b).result(timeout=35)
                    self.assertEqual(status, 200, newer)
                    newer_bytes = self.observed(path)
                finally:
                    allow_a.set()
                status, older = pending.result(timeout=35)
                self.assertEqual(status, 200, older)
            self.assertEqual((older["width"], newer["width"]), (320, 384))
            self.assert_conflict(*self.request(base, "a", a))
            status, still_newer = self.request(base, "b", b)
            self.assertEqual(status, 200, still_newer)
            self.assertTrue(still_newer["cached"])
            self.assertEqual(self.observed(path), newer_bytes)

if __name__ == '__main__':
    unittest.main()
