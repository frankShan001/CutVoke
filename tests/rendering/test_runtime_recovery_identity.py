"""A recovery namespace must belong to the process's loaded source generation."""
from pathlib import Path
import shutil
import os
import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from cutvoke.rendering import window_cache as cache


class SourceRuntimeIdentity(unittest.TestCase):
    def test_source_set_and_stamps_fence_existing_sessions(self):
        for change in ("modify", "add", "remove"):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                package = root / "cutvoke"
                rendering = package / "rendering"
                rendering.mkdir(parents=True)
                renderer = rendering / "render.py"
                renderer.write_text("original = True\n")
                helper = rendering / "window_cache.py"
                helper.write_text("helper = True\n")
                with patch.object(cache, "__file__", str(helper)):
                    boot = cache._capture_implementation()
                    self.assertIsNotNone(boot)
                    with patch.object(cache, "_BOOT_IMPLEMENTATION", boot), \
                            patch.object(cache, "_BOOT_INVALIDATED", False), \
                            patch.object(cache, "render_tool_identity", return_value=([], [])):
                        session = cache.recovery_session(root / "cache", ({}, []), "ffmpeg", {})
                        self.assertIsNotNone(session)
                        self.assertTrue(session.unchanged())
                        if change == "modify":
                            renderer.write_text("updated = True\n")
                        elif change == "add":
                            (rendering / "new.py").write_text("new = True\n")
                        else:
                            renderer.unlink()
                        self.assertFalse(session.unchanged())
                        self.assertIsNone(cache.recovery_session(root / "cache", ({}, []), "ffmpeg", {}))
                        if change == "add":
                            (rendering / "new.py").unlink()
                        else:
                            renderer.write_text("original = True\n")
                        # Observed mismatch stays unsafe even after a revert:
                        # a lazy module may have loaded during the change.
                        self.assertFalse(session.unchanged())
                        self.assertIsNone(cache.recovery_session(root / "cache", ({}, []), "ffmpeg", {}))

    def test_frozen_capture_does_not_scan_source(self):
        with patch.object(cache.sys, "frozen", True, create=True), \
                patch.object(Path, "rglob", side_effect=AssertionError("must not scan")):
            self.assertIsNone(cache._capture_implementation())
            self.assertIsNone(cache.recovery_session("unused", ({}, []), "ffmpeg", {}))

    def test_byte_level_admission_must_match_boot_inventory(self):
        # A path-stat implementation might miss a same-size/same-mtime edit.
        boot = cache._BOOT_IMPLEMENTATION
        self.assertIsNotNone(boot)
        package, files, hashes, sources = boot
        path, digest = hashes[0]
        changed = (package, files, ((path, "0" * len(digest)), *hashes[1:]), sources)
        with patch.object(cache, "_BOOT_INVALIDATED", False), \
                patch.object(cache, "_implementation_unchanged", return_value=True), \
                patch.object(cache, "_capture_implementation", return_value=changed), \
                patch.object(cache, "render_tool_identity", return_value=([], [])):
            self.assertIsNone(cache.recovery_session("unused", ({}, []), "ffmpeg", {}))

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
    def test_actual_admitted_http_queue_cannot_seed_new_runtime_cache(self):
        # Never edit the real checkout or mutate the pytest process's loaded
        # modules. Real package bytes are copied to an independent test root.
        source = Path(cache.__file__).resolve().parents[1]
        fixture = Path(__file__).with_name("runtime_transition_probe.py")
        with tempfile.TemporaryDirectory(prefix="cvkf-") as tmp:
            root = Path(tmp)
            target = root / "src" / "cutvoke"
            shutil.copytree(source, target, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            env = {**os.environ, "PYTHONPATH": str(target.parent),
                   "PYTHONDONTWRITEBYTECODE": "1", "CUTVOKE_TEST_RUNTIME_ROOT": str(root),
                   "CUTVOKE_GPU_ACCELERATION": "0"}
            process = subprocess.run([sys.executable, str(fixture)], cwd=root, env=env,
                                     capture_output=True, text=True, timeout=270)
            self.assertEqual(process.returncode, 0, process.stdout + "\n" + process.stderr)
            result = json.loads(process.stdout)
            old, first, cold, repeat = (result[key] for key in
                ("oldLoaded", "freshWarm", "freshCold", "freshRepeat"))
            self.assertEqual([old["reused"], first["reused"], cold["reused"], repeat["reused"]],
                             [0, 0, 0, 3])
            self.assertNotEqual(old["rgb"], cold["rgb"])
            self.assertEqual(first["rgb"], cold["rgb"])
            self.assertEqual(repeat["rgb"], cold["rgb"])
            self.assertEqual(len({x["pcm"] for x in (old, first, cold, repeat)}), 1)
            self.assertTrue(all(x["seams"] == x["audio"] == "passed"
                                for x in (old, first, cold, repeat)))


if __name__ == "__main__":
    unittest.main()
