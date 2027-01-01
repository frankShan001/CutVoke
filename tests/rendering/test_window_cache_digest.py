"""Recovery hashes must describe the same file object as the path fence."""
import builtins
import hashlib
import os
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from cutvoke.rendering import window_cache


class WindowCacheDigest(unittest.TestCase):
    def _alias(self, root, target):
        alias = root / 'alias'
        try:
            alias.symlink_to(target)
        except (OSError, NotImplementedError):
            self.skipTest('symlinks not available for this account')
        return alias

    @staticmethod
    def _expected(path):
        return hashlib.sha256(path.read_bytes()).hexdigest(), window_cache.stamp(path.stat())

    def test_stable_regular_file_and_cancellation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'asset'
            path.write_bytes(b'original asset')
            self.assertEqual(window_cache.digest_file(path), self._expected(path))
            cancelled = threading.Event()
            cancelled.set()
            self.assertIsNone(window_cache.digest_file(path, cancelled))

    def test_stable_symlink(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / 'a'
            target.write_bytes(b'asset A')
            alias = self._alias(root, target)
            self.assertEqual(window_cache.digest_file(alias), self._expected(target))

    def test_symlink_round_trip_cannot_assign_other_fd_digest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            a, b = root / 'a', root / 'b'
            a.write_bytes(b'asset A')
            b.write_bytes(b'asset B')  # equal length, distinct file identity
            alias = self._alias(root, a)
            old_a = self._expected(a)
            old_b = self._expected(b)
            self.assertNotEqual(old_a, old_b)

            def open_other_then_restore(path, mode):
                self.assertEqual(Path(path), alias)
                self.assertEqual(mode, 'rb')
                alias.unlink()
                alias.symlink_to(b)
                opened = builtins.open(alias, mode)
                try:
                    self.assertEqual(window_cache.stamp(os.fstat(opened.fileno()))[:4], old_b[1][:4])
                    alias.unlink()
                    alias.symlink_to(a)
                    self.assertEqual(window_cache.stamp(alias.stat()), old_a[1])
                    return opened
                except BaseException:
                    opened.close()
                    raise

            # Both path stats see A, but the actual file descriptor still sees B.
            with patch.object(window_cache, 'open', side_effect=open_other_then_restore, create=True):
                self.assertIsNone(window_cache.digest_file(alias))
            # The same mismatch also prevents recovery admission: no tool
            # identity is captured and no persistent cache is constructed.
            with patch.object(window_cache, 'open', side_effect=open_other_then_restore, create=True), \
                    patch.object(window_cache, 'render_tool_identity') as tool_identity, \
                    patch.object(window_cache, 'WindowCache') as cache:
                self.assertIsNone(window_cache.recovery_session(
                    root / 'cache', ({}, [str(alias)]), 'ffmpeg', {}))
                tool_identity.assert_not_called()
                cache.assert_not_called()
            self.assertEqual(self._expected(alias), old_a)
            self.assertEqual(self._expected(b), old_b)
            self.assertEqual(window_cache.digest_file(alias), old_a)

    def test_windows_stat_and_fstat_ctime_represent_different_clocks(self):
        # CPython 3.12+ may keep the legacy creation clock for path stat while
        # descriptor fstat exposes the actual change clock. This is a model of
        # those documented implementation semantics, not a native Windows test.
        path_stat = dict(st_dev=1, st_ino=2, st_size=8, st_mtime_ns=30,
                         st_ctime_ns=10, st_birthtime_ns=10)
        fd_stat = dict(path_stat, st_ctime_ns=25)
        with patch.object(window_cache.sys, 'platform', 'win32'):
            matches = window_cache._same_opened_file
            self.assertTrue(matches(SimpleNamespace(**path_stat), SimpleNamespace(**fd_stat)))
            for key in ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_birthtime_ns'):
                with self.subTest(key=key):
                    self.assertFalse(matches(SimpleNamespace(**path_stat),
                        SimpleNamespace(**dict(fd_stat, **{key: 99}))))
            # Python <=3.11 provided creation via ctime, without birthtime_ns.
            path_stat.pop('st_birthtime_ns')
            self.assertTrue(matches(SimpleNamespace(**path_stat), SimpleNamespace(**path_stat)))
            self.assertFalse(matches(SimpleNamespace(**path_stat),
                SimpleNamespace(**dict(path_stat, st_ctime_ns=99))))

    def test_unavailable_file_index_is_a_recovery_miss(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / 'asset'
            path.write_bytes(b'media')
            info = path.stat()
            unavailable = SimpleNamespace(st_dev=info.st_dev, st_ino=0,
                st_size=info.st_size, st_mtime_ns=info.st_mtime_ns,
                st_ctime_ns=info.st_ctime_ns)
            self.assertFalse(window_cache._same_opened_file(info, unavailable))
            self.assertFalse(window_cache._same_opened_file(unavailable, info))
            self.assertFalse(window_cache._same_opened_file(unavailable, unavailable))
            # Even if the platform cannot supply a file index on either side,
            # bypass recovery rather than treating matching metadata as proof.
            real_stat = window_cache.os.stat
            def stat_for_asset(target, *args, **kwargs):
                if window_cache.os.fspath(target) == str(path):
                    return unavailable
                return real_stat(target, *args, **kwargs)
            with patch.object(window_cache.os, 'stat', side_effect=stat_for_asset), \
                    patch.object(window_cache.os, 'fstat', return_value=unavailable), \
                    patch.object(window_cache, 'render_tool_identity') as tool_identity, \
                    patch.object(window_cache, 'WindowCache') as cache:
                self.assertIsNone(window_cache.recovery_session(
                    root / 'cache', ({}, [str(path)]), 'ffmpeg', {}))
                tool_identity.assert_not_called()
                cache.assert_not_called()

    def test_rejects_descriptor_modified_during_hash(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'asset'
            path.write_bytes(b'original')
            original = self._expected(path)
            mutations = []

            class MutatingReader:
                def __init__(self):
                    self.stream = builtins.open(path, 'rb')

                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    self.stream.close()

                def fileno(self):
                    return self.stream.fileno()

                def read(self, size):
                    block = self.stream.read(size)
                    if not mutations:
                        # Mutate the same inode after opening and while hashing.
                        with builtins.open(path, 'ab') as writer:
                            writer.write(b' changed')
                        mutations.append(window_cache.stamp(os.fstat(self.fileno())))
                    return block

            with patch.object(window_cache, 'open', return_value=MutatingReader(), create=True):
                self.assertIsNone(window_cache.digest_file(path))
            self.assertEqual(len(mutations), 1)
            self.assertEqual(mutations[0][:2], original[1][:2])
            self.assertGreater(mutations[0][2], original[1][2])
            self.assertNotEqual(mutations[0], original[1])
            self.assertEqual(window_cache.digest_file(path), self._expected(path))
