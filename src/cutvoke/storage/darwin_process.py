"""Read a process creation identity using macOS libproc."""

import ctypes
import errno


class _ProcBSDInfo(ctypes.Structure):
    # proc_bsdinfo, bsd/sys/proc_info.h. All pre-name fields are 32-bit.
    _fields_ = [
        ("prefix", ctypes.c_uint32 * 3),
        ("pid", ctypes.c_uint32),
        ("ids", ctypes.c_uint32 * 8),
        ("comm", ctypes.c_char * 16),
        ("name", ctypes.c_char * 32),
        ("tail", ctypes.c_uint32 * 6),
        ("start_sec", ctypes.c_uint64),
        ("start_usec", ctypes.c_uint64),
    ]


def process_stamp(pid: int) -> str:
    if not 0 < pid <= 0x7fffffff:
        return "unknown"
    try:
        query = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True).proc_pidinfo
        query.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64,
                          ctypes.c_void_p, ctypes.c_int]
        query.restype = ctypes.c_int
        info = _ProcBSDInfo()
        size = ctypes.sizeof(info)
        ctypes.set_errno(0)
        count = query(pid, 3, 0, ctypes.byref(info), size)  # PROC_PIDTBSDINFO
        if count == 0 and ctypes.get_errno() == errno.ESRCH:
            return "dead"
        if (count != size or info.pid != pid or not info.start_sec
                or info.start_usec >= 1_000_000):
            return "unknown"
        return str(info.start_sec * 1_000_000 + info.start_usec)
    except (OSError, AttributeError):
        return "unknown"
