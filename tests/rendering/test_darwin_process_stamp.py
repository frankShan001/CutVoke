"""Validate the libproc boundary, with SDK and live-process parity on macOS."""

import ctypes
import errno
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from cutvoke.storage.darwin_process import _ProcBSDInfo, process_stamp
from cutvoke.storage.export_queue import _process_stamp, recover_interrupted_exports
from cutvoke.storage.store import ProjectStore


class DarwinProcessStampTests(unittest.TestCase):
    def test_libproc_results_do_not_guess(self):
        def read(*, count=None, err=0, result_pid=12, secs=123, usecs=345678):
            def query(pid, flavor, arg, ptr, size):
                self.assertEqual((pid, flavor, arg), (12, 3, 0))
                self.assertEqual(size, ctypes.sizeof(_ProcBSDInfo))
                info = ctypes.cast(ptr, ctypes.POINTER(_ProcBSDInfo)).contents
                info.pid, info.start_sec, info.start_usec = result_pid, secs, usecs
                ctypes.set_errno(err)
                return size if count is None else count

            with patch("ctypes.CDLL") as fake_lib:
                fake_lib.return_value.proc_pidinfo = query
                return process_stamp(12)

        self.assertEqual(read(), "123345678")
        self.assertEqual(read(count=0, err=errno.ESRCH), "dead")
        self.assertEqual(read(count=0, err=errno.EPERM), "unknown")
        self.assertEqual(read(count=1, err=errno.ESRCH), "unknown")
        self.assertEqual(read(result_pid=13), "unknown")
        self.assertEqual(read(secs=0), "unknown")
        self.assertEqual(read(usecs=1_000_000), "unknown")
        with patch("ctypes.CDLL", side_effect=OSError) as fake_lib:
            self.assertEqual(process_stamp(0x80000000), "unknown")
            fake_lib.assert_not_called()
            self.assertEqual(process_stamp(12), "unknown")

    @unittest.skipUnless(sys.platform == "darwin", "requires native macOS")
    def test_sdk_layout_and_live_child_identity(self):
        source = r"""
#include <libproc.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/proc_info.h>
int main(int argc, char **argv) {
    if (argc != 2) return 2;
    struct proc_bsdinfo info = {0};
    int n = proc_pidinfo(atoi(argv[1]), PROC_PIDTBSDINFO, 0, &info, sizeof(info));
    if (n != sizeof(info)) return 3;
    printf("%zu %zu %zu %zu %llu %llu\n", sizeof(info),
           offsetof(struct proc_bsdinfo, pbi_pid),
           offsetof(struct proc_bsdinfo, pbi_start_tvsec),
           offsetof(struct proc_bsdinfo, pbi_start_tvusec),
           (unsigned long long)info.pbi_start_tvsec,
           (unsigned long long)info.pbi_start_tvusec);
    return 0;
}
"""
        with TemporaryDirectory() as folder:
            executable = str(Path(folder) / "proc-stamp")
            subprocess.run(["/usr/bin/cc", "-x", "c", "-", "-o", executable],
                           input=source, text=True, check=True, timeout=30)
            with subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.read()"],
                                  stdin=subprocess.PIPE) as child:
                try:
                    native = subprocess.check_output([executable, str(child.pid)],
                                                     text=True, timeout=10)
                    size, pid, seconds, micros, sec, usec = map(int, native.split())
                    self.assertEqual(
                        (size, pid, seconds, micros),
                        (ctypes.sizeof(_ProcBSDInfo), _ProcBSDInfo.pid.offset,
                         _ProcBSDInfo.start_sec.offset, _ProcBSDInfo.start_usec.offset))
                    stamp = _process_stamp(child.pid)
                    self.assertEqual(stamp, str(sec * 1_000_000 + usec))
                    self.assertNotEqual(stamp, _process_stamp(os.getpid()))
                finally:
                    child.stdin.close()
                    child.wait(timeout=10)
                self.assertEqual(_process_stamp(child.pid), "dead")

    @unittest.skipUnless(sys.platform in {"darwin", "linux"}, "requires a native process identity")
    def test_live_export_stays_queued_and_dead_owner_is_recovered(self):
        child_code = """
import sys
from cutvoke.editing.service import EditService
from cutvoke.storage.export_queue import ExportQueue
from cutvoke.storage.store import ProjectStore
store = ProjectStore(sys.argv[1])
service = EditService(store=store)
project = service.create_project("native export owner")
queue = ExportQueue(store, service, autostart=False)
job = queue.submit(project, {"outPath": sys.argv[2]})
print(job["jobId"], flush=True)
sys.stdin.read()
"""
        with TemporaryDirectory() as folder:
            db = str(Path(folder) / "projects.sqlite")
            target = str(Path(folder) / "queued.mp4")
            store = ProjectStore(db)
            self.addCleanup(store.close)
            with subprocess.Popen([sys.executable, "-c", child_code, db, target],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  text=True) as child:
                try:
                    job_id = child.stdout.readline().strip()
                    self.assertTrue(job_id)
                    row = store.get_export_job(job_id)
                    stamp = row["requestHash"].split(":")[2]
                    self.assertTrue(stamp.isascii() and stamp.isdecimal())
                    recover_interrupted_exports(store)
                    self.assertEqual(store.get_export_job(job_id)["status"], "queued")
                finally:
                    child.stdin.close()
                    child.wait(timeout=10)
            recover_interrupted_exports(store)
            self.assertEqual(store.get_export_job(job_id)["status"], "interrupted")
            self.assertFalse(Path(target).exists())


if __name__ == "__main__":
    unittest.main()
