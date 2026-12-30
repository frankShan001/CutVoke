"""Output evidence binds the digest to the file actually opened and published."""
from __future__ import annotations

import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from cutvoke.rendering import export_identity


class ExportIdentityTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="cutvoke-export-identity-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_same_size_bytes_changed_and_mtime_restored(self):
        file = self.root / "file.mp4"
        file.write_bytes(b"first version")
        witness = export_identity.file_identity(file)
        self.assertIsNotNone(witness)
        self.assertTrue(export_identity.matches_identity(file, witness))
        prev = file.stat()
        file.write_bytes(b"other version")
        os.utime(file, ns=(prev.st_atime_ns, prev.st_mtime_ns))
        self.assertEqual(file.stat().st_size, prev.st_size)
        self.assertEqual(file.stat().st_mtime_ns, prev.st_mtime_ns)
        self.assertFalse(export_identity.matches_identity(file, witness))

    @unittest.skipIf(os.name == "nt", "open handle rename is not portable on Windows")
    def test_descriptor_bound_hash_rejects_transient_path_swap(self):
        file, substitute, held = (self.root / name for name in ("target.mp4", "second.mp4", "held.mp4"))
        file.write_bytes(b"first version")
        substitute.write_bytes(b"other version")
        real_open = os.open
        calls = []

        def swapped(path, flags):
            self.assertEqual(Path(path), file)
            calls.append(True)
            os.replace(file, held)
            os.replace(substitute, file)
            fd = real_open(path, flags)
            os.replace(file, substitute)
            os.replace(held, file)
            return fd

        with patch.object(export_identity.os, "open", swapped):
            self.assertIsNone(export_identity.file_identity(file))
        self.assertEqual(calls, [True])
        self.assertEqual(file.read_bytes(), b"first version")
        self.assertEqual(substitute.read_bytes(), b"other version")

    def test_publication_proof_rejects_same_bytes_on_another_inode(self):
        stage, other, dest = (self.root / name for name in ("stage.mp4", "other.mp4", "destination.mp4"))
        stage.write_bytes(b"same bytes")
        other.write_bytes(stage.read_bytes())
        evidence = export_identity.file_identity(stage)
        self.assertIsNotNone(evidence)
        os.replace(other, dest)
        self.assertIsNone(export_identity.published_identity(dest, evidence))
        os.replace(stage, dest)
        bound = export_identity.published_identity(dest, evidence)
        self.assertIsNotNone(bound)
        self.assertTrue(export_identity.matches_identity(dest, bound))
        self.assertFalse(export_identity.matches_identity(dest, None))
        self.assertFalse(export_identity.matches_identity(dest, {"sha256": "x", "stamp": []}))

    def test_windows_common_birthtime_or_conservative_legacy_ctime(self):
        common = dict(st_dev=1, st_ino=2, st_size=3, st_mtime_ns=4)
        with patch.object(export_identity.sys, "platform", "win32"):
            # Python 3.12+ may expose different ctime semantics for stat/fstat;
            # a common explicit birthtime establishes matching file identity.
            path = SimpleNamespace(**common, st_ctime_ns=5, st_birthtime_ns=5)
            fd = SimpleNamespace(**common, st_ctime_ns=6, st_birthtime_ns=5)
            self.assertTrue(export_identity._same_open_file(path, fd))
            # Python 3.10/3.11 without birthtime can prove identity only when
            # their available ctime semantics agree; otherwise fail closed.
            legacy_path = SimpleNamespace(**common, st_ctime_ns=5)
            legacy_same = SimpleNamespace(**common, st_ctime_ns=5)
            legacy_different = SimpleNamespace(**common, st_ctime_ns=6)
            self.assertTrue(export_identity._same_open_file(legacy_path, legacy_same))
            self.assertFalse(export_identity._same_open_file(legacy_path, legacy_different))

    def test_concurrent_replacement_sharing_denial_fails_closed(self):
        file = self.root / "sharing.mp4"
        file.write_bytes(b"unchanged bytes")
        proof = export_identity.file_identity(file)
        self.assertIsNotNone(proof)
        with patch.object(export_identity.os, "open", side_effect=PermissionError("sharing violation")):
            self.assertFalse(export_identity.matches_identity(file, proof))
        self.assertTrue(export_identity.matches_identity(file, proof))
        self.assertEqual(file.read_bytes(), b"unchanged bytes")

    def test_regular_file_only(self):
        path = self.root / "directory"
        path.mkdir()
        self.assertIsNone(export_identity.file_identity(path))
        self.assertIsNone(export_identity.file_identity(self.root / "not-created"))


if __name__ == '__main__':
    unittest.main()
