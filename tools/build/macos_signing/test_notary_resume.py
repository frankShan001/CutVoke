import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from draft_contract import Identity
from notary_hold import Hold
from notary_resume import restore_accepted, submit_persisted
from test_notary_hold import FixtureTransport


class ContinueAcrossRunners(unittest.TestCase):
    job = "9d3f14d2-9acf-4860-983a-e43139d638fd"

    def setUp(self):
        ident = Identity(10, "a" * 40, "0.3.7", "macos-x64", "TEAM123456")
        self.hold = Hold(ident, 11, 1234, 1)
        self.remote = FixtureTransport(self.hold)
        self.prep = {"commit": ident.commit, "platform": ident.platform, "version": ident.version,
                     "root": ident.filename.removesuffix(".zip"), "artifactId": 999,
                     "sourceArtifact": "sha256:" + "3" * 64, "portableSha256": "4" * 64,
                     "runUrl": "https://github.com/frankShan001/CutVoke/actions/runs/202"}
        self.names = self.hold.names(ident.platform)
        self.filename = self.names[0].removeprefix("pending-")
        self.data = b"exact synthetic signed submission bytes"
        self.sha = hashlib.sha256(self.data).hexdigest()
        self.submissions = 0

    def origin(self, callback=None, *, download=None):
        with TemporaryDirectory() as previous_runner:
            archive = Path(previous_runner) / self.filename
            archive.write_bytes(self.data)
            def upload(path):
                self.submissions += 1
                self.assertEqual(path.read_bytes(), self.data)
                self.assertEqual(set(self.remote.assets), set(self.names[:2]),
                                 "signed bytes and prepared receipt must precede Apple submit")
                return callback() if callback is not None else {"id": self.job.upper()}
            return submit_persisted(self.remote, self.hold, archive, self.prep, download=download or self.remote.download, submit=upload)

    def query(self, request_id):
        self.assertEqual(request_id, self.job)
        return {"id": request_id, "status": "Accepted"}

    def apple_log(self, request_id):
        return {"status": "Accepted", "jobId": request_id, "archiveFilename": self.filename,
                "sha256": self.sha, "issues": None}

    def resume(self, dest, *, status=None, log=None, prep=None, history=None):
        return restore_accepted(self.remote, self.hold, dest, self.prep if prep is None else prep,
                                download=self.remote.download, status=status or self.query, log=log or self.apple_log, history=history)

    def test_new_runner_can_resume_when_original_is_gone_and_apple_accepts_later(self):
        self.assertEqual(self.origin(), self.job)
        with TemporaryDirectory() as new_runner:
            target = Path(new_runner) / self.filename
            with self.assertRaisesRegex(ValueError, "has not accepted"):
                self.resume(target, status=lambda i: {"id": i, "status": "In Progress"})
            self.assertFalse(target.exists())
            self.assertEqual(self.resume(target), self.job)
            self.assertEqual(target.read_bytes(), self.data)
        self.assertEqual(self.submissions, 1)
        self.assertEqual(self.remote.uploads, 3)

    def test_lost_apple_reply_cannot_be_accidentally_resubmitted(self):
        def timeout():
            raise TimeoutError("synthetic ancient response lost")
        with self.assertRaises(TimeoutError):
            self.origin(timeout)
        with self.assertRaisesRegex(ValueError, "prior attempt exists"):
            self.origin()
        with TemporaryDirectory() as clean:
            target = Path(clean) / self.filename
            with self.assertRaisesRegex(ValueError, "verify history"):
                self.resume(target)
            self.assertFalse(target.exists())
        self.assertEqual(self.submissions, 1)
        self.assertEqual(self.remote.uploads, 2)

    def test_wrong_source_wrong_log_or_wrong_status_id_is_never_restored(self):
        self.origin()
        with TemporaryDirectory() as clean:
            target = Path(clean) / self.filename
            with self.assertRaisesRegex(ValueError, "different candidate"):
                self.resume(target, prep={**self.prep, "artifactId": 1000})
            with self.assertRaisesRegex(ValueError, "archive checksum"):
                self.resume(target, log=lambda i: {**self.apple_log(i), "sha256": "b" * 64})
            with self.assertRaisesRegex(ValueError, "another submission"):
                self.resume(target, status=lambda i: {"id": "f" * 36, "status": "Accepted"})
            self.assertFalse(target.exists())
        self.assertEqual(self.submissions, 1)
        self.assertEqual(self.remote.uploads, 3)

    def test_no_apple_submit_if_protected_token_cannot_download_the_saved_bytes(self):
        def unreadable(_asset, _path):
            raise PermissionError("synthetic 403")
        with self.assertRaises(PermissionError):
            self.origin(download=unreadable)
        self.assertEqual(self.submissions, 0)
        self.assertEqual(self.remote.uploads, 2)

    def test_unconfirmed_reply_can_resume_by_unique_history_and_exact_log(self):
        with self.assertRaises(TimeoutError):
            def lost_reply():
                raise TimeoutError("synthetic response lost")
            self.origin(lost_reply)
        row = {"name": self.filename, "id": self.job.upper()}
        with TemporaryDirectory() as clean:
            target = Path(clean) / self.filename
            with self.assertRaisesRegex(ValueError, "no unique submission"):
                self.resume(target, history=lambda: {"history": [row, row]})
            self.assertFalse(target.exists())
            with self.assertRaisesRegex(ValueError, "archive checksum"):
                self.resume(target, history=lambda: {"history": [row]},
                            log=lambda i: {**self.apple_log(i), "sha256": "b" * 64})
            self.assertFalse(target.exists())
            self.assertEqual(self.resume(target, history=lambda: {"history": [row]}), self.job)
            self.assertEqual(target.read_bytes(), self.data)
        self.assertEqual(self.submissions, 1)
        self.assertEqual(self.remote.uploads, 2)
