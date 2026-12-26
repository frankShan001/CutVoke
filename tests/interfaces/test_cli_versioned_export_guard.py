"""Actual CLI render publication must honor --versioned after output selection."""
from contextlib import redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.rational import Rational
from cutvoke.editing.service import EditService
from cutvoke.interfaces.cli import main
from cutvoke.rendering.render import RenderService
from cutvoke.storage.project_directory import open_project_store


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class CliVersionedPublicationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "projects.sqlite"
        store = open_project_store(str(self.db))
        service = EditService(store)
        try:
            project = service.create_project("cli-versioned", width=96, height=64, fps=Rational.of(24))
            image = self.root / "source.png"
            Image.new("RGB", (96, 64), "red").save(image)
            project.sequence.tracks = [Track("v", "video", clips=[
                Clip("v0", AssetReference("red", str(image)), Rational.of(0), Rational.of(1), Rational.of(0))
            ])]
            store.save(project)
            self.pid = project.project_id
            self.before = store.load(self.pid).to_dict()
            self.exports = store.directory(self.pid) / "exports"
        finally:
            service.close()
            store.close()
        self.original = self.exports / "take.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                        "color=green:size=96x64:rate=24:duration=1", "-c:v", "libx264",
                        "-pix_fmt", "yuv420p", str(self.original)], check=True, timeout=15)
        self.original_sha = self.sha(self.original)
        self.original_rgb = self.decode(self.original)

    @staticmethod
    def sha(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    @staticmethod
    def decode(path):
        return subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(path),
                                        "-map", "0:v:0", "-frames:v", "1", "-pix_fmt",
                                        "rgb24", "-f", "rawvideo", "pipe:1"], timeout=10)

    def run_cli(self, *, versioned, compete):
        target = self.exports / "take_v2.mp4" if versioned else self.original
        staged = []
        verify = RenderService._verify

        def verified(renderer, path, *args, **kwargs):
            result = verify(renderer, path, *args, **kwargs)
            if Path(path).name == "video.mp4":
                if versioned:
                    self.assertFalse(target.exists())
                if compete:
                    incoming = self.root / "incoming.mp4"
                    shutil.copyfile(self.original, incoming)
                    os.replace(incoming, target)
                staged.append((Path(path), self.sha(Path(path))))
            return result

        argv = ["export", "--project", self.pid, "--out", str(self.original),
                "--quality", "low", "--data", str(self.db), "--json"]
        if versioned:
            argv.append("--versioned")
        stdout = io.StringIO()
        with patch.object(RenderService, "_verify", new=verified), redirect_stdout(stdout):
            code = main(argv)
        body = json.loads(stdout.getvalue())
        store = open_project_store(str(self.db))
        try:
            jobs = store.list_export_jobs(self.pid)
            self.assertEqual(store.load(self.pid).to_dict(), self.before)
        finally:
            store.close()
        self.assertEqual(len(staged), 1)
        self.assertEqual(len(jobs), 1)
        self.assertFalse(staged[0][0].parent.exists(), "verified stage must be removed")
        self.assertNotEqual(staged[0][1], self.original_sha)
        self.assertEqual(jobs[0]["outPath"], str(target))
        if versioned:
            self.assertEqual(self.sha(self.original), self.original_sha)
        observed_sha = self.sha(target)
        rgb = self.decode(target)
        if versioned and compete:
            self.assertEqual(observed_sha, self.original_sha,
                             f"intervening valid media was replaced; CLI exit={code}, status={jobs[0]['status']}")
            self.assertEqual(rgb, self.original_rgb)
            self.assertEqual(code, 5)
            self.assertFalse(body["ok"])
            self.assertEqual(body["error"]["code"], "RENDER_FAILED")
            self.assertEqual(jobs[0]["status"], "failed")
            self.assertIsNone(jobs[0]["result"])
            self.assertIn("output appeared before publication", jobs[0]["error"]["message"])
        else:
            self.assertEqual(code, 0, body)
            self.assertTrue(body["ok"])
            self.assertEqual(body["versioned"], versioned)
            self.assertEqual(jobs[0]["status"], "succeeded")
            self.assertEqual(jobs[0]["result"]["versioned"], versioned)
            self.assertEqual(observed_sha, staged[0][1])
            self.assertNotEqual(rgb, self.original_rgb)

    def test_versioned_intervening_media_is_not_overwritten(self):
        self.run_cli(versioned=True, compete=True)

    def test_versioned_fresh_suffix_succeeds(self):
        self.run_cli(versioned=True, compete=False)

    def test_ordinary_existing_output_is_overwritten(self):
        self.run_cli(versioned=False, compete=False)


if __name__ == "__main__":
    unittest.main(verbosity=2)
