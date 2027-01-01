"""Disposable, bounded same-snapshot video-window recovery (never audio).

SQLite transactions publish complete blobs atomically and serialize eviction with
readers across processes. A hit is copied into a request-owned directory, so later
eviction/cancellation cannot remove another export's input. No user-supplied path
or manifest is interpreted. Cache errors are misses, never export failures.
"""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import shutil
import subprocess
import sys
import threading
import time

ABI = 'dense-ffv1-v2'


def digest_file(path, cancel=None):
    before = os.stat(path)
    digest = hashlib.sha256()
    with open(path, 'rb') as source:
        # Paths can briefly resolve to another inode, even when their stamps
        # match before and after the read. Bind the hash to the opened object.
        opened = os.fstat(source.fileno())
        if not _same_opened_file(before, opened):
            return None
        while block := source.read(1024 * 1024):
            if cancel is not None and cancel.is_set():
                return None
            digest.update(block)
        if stamp(os.fstat(source.fileno())) != stamp(opened):
            return None
    after = os.stat(path)
    if stamp(before) != stamp(after):
        return None
    return digest.hexdigest(), stamp(after)


def stamp(stat):
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def _same_opened_file(path_stat, fd_stat):
    path_stamp, fd_stamp = stamp(path_stat), stamp(fd_stat)
    # Some filesystem fallbacks provide no usable file index. Equal sizes and
    # timestamps then cannot establish object identity, so recovery is skipped.
    if not path_stat.st_ino or not fd_stat.st_ino:
        return False
    if sys.platform == 'win32':
        # Python 3.12+ Windows path stat may expose creation time as ctime,
        # whereas fstat exposes change time. Compare the common creation time
        # when identifying the opened object; retain each full stamp when
        # checking that that same object/path remains unchanged during hashing.
        return (path_stamp[:4] == fd_stamp[:4]
                and getattr(path_stat, 'st_birthtime_ns', path_stat.st_ctime_ns)
                == getattr(fd_stat, 'st_birthtime_ns', fd_stat.st_ctime_ns))
    return path_stamp == fd_stamp



def _implementation_unchanged(package, files, sources):
    """Check the source set and every captured path, not only media/tools."""
    try:
        return (tuple(sorted(package.rglob('*.py'))) == files
                and all(stamp(os.stat(path)) == identity for path, identity in sources))
    except OSError:
        return False


def _capture_implementation(cancel=None):
    if getattr(sys, 'frozen', False):
        return None
    try:
        package = Path(__file__).resolve().parents[1]
        if not (package / 'rendering' / 'render.py').is_file():
            return None
        files = tuple(sorted(package.rglob('*.py')))
        hashes, sources = [], []
        for path in files:
            result = digest_file(path, cancel)
            if result is None:
                return None
            hashes.append((path.relative_to(package).as_posix(), result[0]))
            sources.append((path, result[1]))
        sources = tuple(sources)
        if not _implementation_unchanged(package, files, sources):
            return None
        return package, files, tuple(hashes), sources
    except (OSError, ValueError, TypeError):
        return None


# Loaded by the package before its domain/renderer imports. Never promote a
# newer disk snapshot into the namespace of an already-running process.
_BOOT_IMPLEMENTATION = _capture_implementation()
_BOOT_INVALIDATED = False


def _boot_unchanged():
    global _BOOT_INVALIDATED
    if _BOOT_INVALIDATED or _BOOT_IMPLEMENTATION is None:
        return False
    package, files, _hashes, sources = _BOOT_IMPLEMENTATION
    if not _implementation_unchanged(package, files, sources):
        _BOOT_INVALIDATED = True
    return not _BOOT_INVALIDATED


def simple_snapshot(project):
    """Fail closed before preprocessing can replace dependencies by temp files."""
    seq = project.sequence
    if seq.captions or seq.compound_layout or seq.exposed_properties or seq.multicam:
        return None
    paths = set()
    for track in seq.tracks:
        for clip in track.clips:
            if (clip.effects or clip.nested or clip.sequence_ref or clip.role
                    or clip.compositing or clip.property_links or clip.property_overrides
                    or clip.motion_path or clip.asset_ref.resource_ref):
                return None
            path = clip.asset_ref.source_path
            if not path or not os.path.isfile(path):
                return None
            paths.add(os.path.abspath(path))
    return project.to_dict(), sorted(paths)


class WindowCache:
    MAX_ITEM = 64 * 1024**2
    MAX_BYTES = 256 * 1024**2
    MAX_ENTRIES = 64

    def __init__(self, directory):
        self.database = Path(directory) / 'windows.sqlite3'
        # One cache instance belongs to one recovery request. Serialize its
        # bounded-size database operations, not rendering, hashing or private copies.
        # A different request/process still uses SQLite's bounded fail-open lock.
        self._db_lock = threading.Lock()

    def _check_paths(self):
        if self.database.parent.is_symlink() or any(
                Path(str(self.database) + suffix).is_symlink()
                for suffix in ('', '-journal', '-wal', '-shm')):
            raise OSError('cache symlinks are not supported')

    def _connect(self):
        self._check_paths()
        self.database.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.database, timeout=0.25)
        try:
            db.execute('PRAGMA auto_vacuum=FULL')
            # Bounds allocated database pages too; rollback journal may temporarily
            # require another database-sized allocation. No WAL grows without bound.
            page_size = db.execute('PRAGMA page_size').fetchone()[0]
            db.execute(f'PRAGMA max_page_count={320 * 1024**2 // page_size}')
            db.execute('CREATE TABLE IF NOT EXISTS windows '
                       '(key TEXT PRIMARY KEY, data BLOB NOT NULL, digest TEXT NOT NULL, used REAL NOT NULL)')
        except sqlite3.Error:
            db.close()
            raise
        return db

    def restore(self, key, target):
        try:
            with self._db_lock:
                self._check_paths()
                # Look up committed bytes without running the writer's setup PRAGMAs.
                # A RESERVED writer lock is compatible with reading, not schema setup.
                # Do not create an advisory recency writer while sibling windows read.
                uri = self.database.absolute().as_uri() + '?mode=ro'
                with closing(sqlite3.connect(uri, uri=True, timeout=0.25)) as db:
                    row = db.execute('SELECT data,digest FROM windows WHERE key=? AND length(data)<=?',
                                     (key, self.MAX_ITEM)).fetchone()
            # Holding the bytes, not a shared cache path, makes eviction safe.
            # Hash and copy after closing SQLite so neither delays another worker.
            if (row is None or not isinstance(row[0], bytes)
                    or not isinstance(row[1], str)
                    or hashlib.sha256(row[0]).hexdigest() != row[1]):
                return False
            return Path(target).write_bytes(row[0]) == len(row[0])
        except (OSError, sqlite3.Error):
            return False

    def touch(self, keys):
        """Best-effort recency for verified hits, after the request's readers join."""
        # Recency is advisory; keep at most the most recently verified keys
        # without adding rows, initializing a cache, or waiting for a writer.
        recent = list(dict.fromkeys(reversed(keys)))[:self.MAX_ENTRIES]
        if not recent:
            return
        try:
            with self._db_lock:
                self._check_paths()
                uri = self.database.absolute().as_uri() + '?mode=rw'
                with closing(sqlite3.connect(uri, uri=True, timeout=0)) as db, db:
                    db.executemany('UPDATE windows SET used=? WHERE key=?',
                                   ((time.time(), key) for key in reversed(recent)))
        except (OSError, sqlite3.Error):
            pass

    def publish(self, key, source):
        try:
            size = Path(source).stat().st_size
            if not 0 < size <= min(self.MAX_ITEM, self.MAX_BYTES):
                return False
            with open(source, 'rb') as stream:
                data = stream.read(self.MAX_ITEM + 1)
            if len(data) != size:
                return False
            digest = hashlib.sha256(data).hexdigest()
            with self._db_lock, closing(self._connect()) as db, db:
                db.execute('BEGIN IMMEDIATE')
                db.execute('DELETE FROM windows WHERE key=?', (key,))
                while True:
                    count, total = db.execute('SELECT count(*),coalesce(sum(length(data)),0) FROM windows').fetchone()
                    if count < self.MAX_ENTRIES and total + size <= self.MAX_BYTES:
                        break
                    # SQLite allows NULL in a TEXT PRIMARY KEY. Damaged cache
                    # metadata must not make eviction loop forever on key=NULL.
                    removed = db.execute('DELETE FROM windows WHERE rowid=(SELECT rowid FROM windows ORDER BY used LIMIT 1)')
                    if removed.rowcount != 1:
                        return False  # An unexpected schema/trigger must still make progress.
                db.execute('INSERT INTO windows VALUES (?,?,?,?)',
                           (key, data, digest, time.time()))
            return True
        except (OSError, sqlite3.Error):
            return False


class RecoverySession:
    def __init__(self, cache, identity, sources, *, compiled_namespace=None, source_hashes=(), tool_sources=(), tool_commands=(), implementation_fence=False):
        self.cache, self.sources = cache, sources
        # Enabled only when tool/implementation identity was captured successfully.
        self._compiled_namespace = compiled_namespace
        self._source_hashes = dict(source_hashes)
        self._tool_sources = tuple(tool_sources)
        self._tool_commands = tuple(tool_commands)
        self._implementation_fence = implementation_fence
        self.identity = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()

    def unchanged(self):
        try:
            return ((not self._implementation_fence or _boot_unchanged())
                    and all(os.path.abspath(shutil.which(command) or '') == path
                        for command, path in self._tool_commands)
                    and all(stamp(os.stat(path)) == identity
                            for path, identity in (*self.sources, *self._tool_sources)))
        except OSError:
            return False

    @property
    def compiled_enabled(self):
        return type(self._compiled_namespace) is str and bool(self._compiled_namespace)

    def source_digest(self, path):
        return self._source_hashes.get(path)

    def key(self, cursor, duration, *, compiled=None):
        if compiled is not None and type(self._compiled_namespace) is str and self._compiled_namespace:
            from cutvoke.rendering.compiled_window_identity import CompiledWindowIdentity
            if (type(compiled) is CompiledWindowIdentity
                    and compiled.window == (cursor, cursor + duration)
                    and all(self._source_hashes.get(item.path) == item.digest for item in compiled.inputs)):
                return compiled.key(self._compiled_namespace)
        # Unknown plans/inputs and unavailable compiled identity use the exact
        # existing full-snapshot namespace, not a partially known plan.
        return hashlib.sha256(json.dumps([self.identity, cursor, duration],
                                        sort_keys=True).encode()).hexdigest()


def render_tool_identity(commands, cancel=None):
    """Capture the resolved tools for both full-snapshot and selective reuse."""
    try:
        identities, sources = [], []
        for command in commands:
            resolved = shutil.which(command)
            if not resolved:
                return None
            path = os.path.abspath(resolved)  # Keep the invoked symlink path in the fence.
            result = digest_file(path, cancel)
            if result is None:
                return None
            digest, identity = result
            version = subprocess.run([path, '-version'], capture_output=True, check=True,
                                     timeout=10).stdout.decode('utf-8', errors='replace')
            if stamp(os.stat(path)) != identity or not version:
                return None
            identities.append((path, digest, version))
            sources.append((path, identity))
        return identities, sources
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        return None


def recovery_session(directory, snapshot, ffmpeg, options, cancel=None, *, ffprobe=None):
    # Frozen loaders execute bundled bytecode, even if readable source files
    # happen to be present. A source hash cannot identify that runtime.
    if snapshot is None or getattr(sys, 'frozen', False) or not _boot_unchanged():
        return None
    try:
        document, paths = snapshot
        hashes, sources = [], []
        for path in paths:
            result = digest_file(path, cancel)
            if result is None:
                return None
            digest, identity = result
            hashes.append((path, digest))
            sources.append((path, identity))
        commands = (ffmpeg,) if ffprobe is None else (ffmpeg, ffprobe)
        captured = render_tool_identity(commands, cancel)
        if captured is None:
            return None
        tools, tool_sources = captured
        tool_commands = tuple(zip(commands, (item[0] for item in tools)))
        # Retain a byte-level comparison at session admission (including on
        # Windows where path ctime can be creation time). The boot inventory,
        # not the newly read bytes, supplies the namespace.
        current = _capture_implementation(cancel)
        if current is None:
            return None
        if current != _BOOT_IMPLEMENTATION or not _boot_unchanged():
            global _BOOT_INVALIDATED
            _BOOT_INVALIDATED = True
            return None
        implementation = _BOOT_IMPLEMENTATION[2]
        identity = ['snapshot-tools-v2', ABI, implementation, document, hashes, tools, options]
        compiled_namespace = None
        if ffprobe is not None:
            compiled_namespace = hashlib.sha256(json.dumps(
                ['compiled-window-tools-v1', ABI, implementation, tools, options], sort_keys=True).encode()).hexdigest()
        return RecoverySession(WindowCache(directory), identity, sources,
            compiled_namespace=compiled_namespace, source_hashes=hashes, tool_sources=tool_sources, tool_commands=tool_commands, implementation_fence=True)
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        return None

