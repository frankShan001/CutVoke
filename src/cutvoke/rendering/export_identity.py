"""Evidence for a synchronous export's current, atomically published file.

A receipt describes historical work, not an immutable pathname. Capture the
request-owned staged bytes *before* publication, then confirm they are the
bytes that occupy the destination. A competing publisher may win immediately;
its bytes must never be recorded as the first request's publication identity.
"""
from __future__ import annotations

import hashlib
import os
import stat
import sys


def _stamp(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _same_open_file(path_info, fd_info):
    if not path_info.st_ino or not fd_info.st_ino:
        return False
    if sys.platform == "win32":
        # Windows path stat may expose creation time as ctime, whereas fstat
        # exposes change time. Require matching birth time in their common view;
        # check each full object's own stamp separately across the read below.
        return (_stamp(path_info)[:4] == _stamp(fd_info)[:4]
                and getattr(path_info, "st_birthtime_ns", path_info.st_ctime_ns)
                == getattr(fd_info, "st_birthtime_ns", fd_info.st_ctime_ns))
    return _stamp(path_info) == _stamp(fd_info)


def file_identity(path, *, expected_stamp=None, expected_published=None, cancel=None):
    """Return descriptor-bound SHA-256 + path stamp, or no proof.

    Only read ordinary files with a usable index. O_NOFOLLOW is an extra POSIX
    guard; lstat plus fstat before/after also protects Windows and detects a
    temporary path swap. O_NONBLOCK avoids opening a substituted FIFO blocking.
    Expected stamps reject an unrelated object before even reading its contents.
    """
    try:
        before = os.lstat(path)
        if not stat.S_ISREG(before.st_mode) or not before.st_ino:
            return None
        initial = _stamp(before)
        if expected_stamp is not None and initial != tuple(expected_stamp):
            return None
        # Same-volume atomic rename can change ctime but not device/index,
        # size or mtime. Confirm the staged digest again after publication.
        if expected_published is not None and initial[:4] != tuple(expected_published)[:4]:
            return None
        flags = (os.O_RDONLY | getattr(os, "O_BINARY", 0)
                 | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        fd = os.open(path, flags)
        try:
            with os.fdopen(fd, "rb") as source:
                fd = None  # the file object now owns it
                opened = os.fstat(source.fileno())
                if not stat.S_ISREG(opened.st_mode) or not _same_open_file(before, opened):
                    return None
                digest = hashlib.sha256()
                remaining = initial[2]
                while remaining:
                    if cancel is not None and cancel.is_set():
                        return None
                    block = source.read(min(remaining, 1024 * 1024))
                    if not block:
                        return None
                    remaining -= len(block)
                    digest.update(block)
                # Do not read indefinitely if another process keeps appending.
                if source.read(1) or _stamp(os.fstat(source.fileno())) != _stamp(opened):
                    return None
        finally:
            if fd is not None:
                os.close(fd)
        after = os.lstat(path)
        if not stat.S_ISREG(after.st_mode) or initial != _stamp(after):
            return None
        return {"sha256": digest.hexdigest(), "stamp": list(initial)}
    except (OSError, ValueError):
        return None


def published_identity(path, staged, *, cancel=None):
    """The independently captured stage, not the later pathname, is authority."""
    if staged is None:
        return None
    actual = file_identity(path, expected_published=staged["stamp"], cancel=cancel)
    if actual is None or actual["sha256"] != staged["sha256"]:
        return None
    return actual


def matches_identity(path, identity):
    """Strictly validate persisted evidence; old/malformed rows fail closed."""
    if not isinstance(identity, dict):
        return False
    digest, stamp = identity.get("sha256"), identity.get("stamp")
    if (not isinstance(digest, str) or len(digest) != 64
            or any(ch not in "0123456789abcdef" for ch in digest)
            or not isinstance(stamp, list) or len(stamp) != 5
            or any(type(value) is not int for value in stamp)):
        return False
    return file_identity(path, expected_stamp=stamp) == identity
