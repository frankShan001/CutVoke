import hashlib
import io
import json
from pathlib import Path
import plistlib
import stat
import struct
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import subprocess
import zipfile

from notarize_macos_staging import submit_and_poll
from prepare_macos_signing import stage, validate_run
from sign_staged_macos import RENDERER, signed_matches

TARGET = "macos-arm64"
VERSION = "0.3.7"
SHA = "9" * 40
ROOT = f"CutVoke-{VERSION}-{TARGET}"
APP = ROOT + "/CutVoke.app"
ID = 98765
META = dict(commit=SHA, version=VERSION, platform=TARGET,
            runUrl=f"https://github.com/frankShan001/CutVoke/actions/runs/{ID}",
            signature="ad-hoc; no Developer ID; not notarized")


def inner(escape=False):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for parent,name in [("", "CutVoke"),("/"+RENDERER,"CutVoke Helper (Renderer)")]:
            z.writestr(f"{APP}{parent}/Contents/Info.plist",
                       plistlib.dumps({"CFBundleExecutable":name}))
            z.writestr(f"{APP}{parent}/Contents/MacOS/{name}",struct.pack("<4I",0xfeedfacf,0x100000c,0,2))
        z.writestr(ROOT+"/build-info.json",json.dumps(META))
        if escape:
            i=zipfile.ZipInfo(APP+"/escape")
            i.create_system=3
            i.external_attr=(stat.S_IFLNK|0o777)<<16
            z.writestr(i,"../../outside")
    return buf.getvalue()


class Rehearsal(unittest.TestCase):
    def test_stage_good_source_and_digest(self):
        self.check_wrapper()

    def test_rejects_symlink_escape(self):
        with self.assertRaisesRegex(ValueError,"leaves app"):
            self.check_wrapper(escape=True)

    def test_rejects_wrong_outer_digest(self):
        with self.assertRaisesRegex(ValueError,"archive bytes"):
            self.check_wrapper(wrong=True)

    def check_wrapper(self,escape=False,wrong=False):
        with TemporaryDirectory() as temp:
            root=Path(temp)
            f=root/"wrapper.zip"
            raw=inner(escape)
            h=hashlib.sha256(raw).hexdigest()
            with zipfile.ZipFile(f,"w") as z:
                z.writestr(ROOT+".zip",raw)
                z.writestr("SHA256SUMS.txt",f"{h}  {ROOT}.zip\n")
                z.writestr("download-info.json",json.dumps({**META,"filename":ROOT+".zip","bytes":len(raw),"sha256":h}))
            actual=hashlib.sha256(f.read_bytes()).hexdigest()
            report=stage(f,root/"out",SHA,TARGET,VERSION,ID,
                         {"size_in_bytes":f.stat().st_size,"digest":"sha256:"+("0"*64 if wrong else actual),"id":2})
            self.assertEqual(report["portableSha256"],h)
            self.assertEqual(report["plan"][-1]["path"],".")
            self.assertEqual(len(report["plan"]),2)

    def test_rejects_pr_triggered_source(self):
        run=dict(id=ID,workflow_id=386213262,path=".github/workflows/unix-packages.yml",
                 repository={"id":1371830626},head_repository={"id":1371830626},
                 status="completed",conclusion="success",head_branch="main",head_sha=SHA,event="pull_request")
        with self.assertRaisesRegex(ValueError,"not the exact successful main"):
            validate_run(run,[],ID,SHA,TARGET)

    def test_publisher_identity_is_not_ad_hoc_or_wrong_team(self):
        self.assertFalse(signed_matches("Signature=adhoc\nTeamIdentifier=not set", "1234567890",True))
        other=("TeamIdentifier=0000000000\nAuthority=Developer ID Application: Someone\n"
               "Timestamp=now\nCodeDirectory flags=0x10000(runtime)")
        self.assertFalse(signed_matches(other, "1234567890",True))
        self.assertTrue(signed_matches(other,"0000000000",True))


class AppleSubmissionRehearsal(unittest.TestCase):
    submission_id = "12345678-1234-4234-8234-123456789abc"

    def setUp(self):
        fixture = TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.directory = Path(fixture.name)
        self.checkpoint = self.directory/"notary-state.json"
        self.now = 0
        self.calls = []
        self.remote = []
        for name, fn in [("run", self.reply), ("monotonic", lambda: self.now),
                         ("sleep", self.advance), ("print", lambda *args, **kwargs: None)]:
            mock = patch("notarize_macos_staging."+name, fn, create=name=="print")
            mock.start()
            self.addCleanup(mock.stop)

    def advance(self, seconds):
        self.now += seconds

    def reply(self, args, seconds, **kwargs):
        self.calls.append((args, seconds, kwargs))
        if args[2] == "info":
            self.assertEqual(json.loads(self.checkpoint.read_text())["id"], self.submission_id)
        value = self.remote.pop(0)
        if isinstance(value, Exception):
            raise value
        return value

    def ok(self, **fields):
        return SimpleNamespace(returncode=0, stdout=json.dumps({"id": self.submission_id, **fields}))

    def process(self, max_wait=90):
        return submit_and_poll(self.directory/"job-specific.zip", "cutvoke",
                               self.directory/"fixture.keychain", self.checkpoint,
                               max_wait=max_wait, interval=30)

    def test_acceptance_uses_one_upload_and_distinct_status_queries(self):
        self.remote = [self.ok(), self.ok(status="In Progress"), self.ok(status="Accepted")]
        self.assertEqual(self.process(), (self.submission_id, "Accepted"))
        self.assertEqual([args[2] for args, _, _ in self.calls], ["submit", "info", "info"])
        self.assertNotIn("--wait", self.calls[0][0])
        self.assertEqual(json.loads(self.checkpoint.read_text())["status"], "Accepted")

    def test_pending_deadline_keeps_receipt_without_resubmitting(self):
        self.remote = [self.ok(), self.ok(status="In Progress"), self.ok(status="In Progress")]
        with self.assertRaisesRegex(RuntimeError, "not confirmed"):
            self.process(max_wait=60)
        self.assertEqual(json.loads(self.checkpoint.read_text())["status"], "In Progress")
        self.assertEqual(sum(args[2]=="submit" for args, _, _ in self.calls),1)

    def test_transient_info_timeout_does_not_resubmit(self):
        self.remote = [self.ok(), subprocess.TimeoutExpired(["do not echo"], 45),
                       self.ok(status="Accepted")]
        self.assertEqual(self.process()[1], "Accepted")
        self.assertEqual(sum(args[2]=="submit" for args, _, _ in self.calls),1)

    def test_upload_failure_surfaces_stage_and_return_code_without_stderr(self):
        self.remote = [SimpleNamespace(returncode=124, stdout="", stderr="do not echo")]
        with self.assertRaisesRegex(RuntimeError, r"submit failed \(exit 124\)"):
            self.process()
        self.assertFalse(self.checkpoint.exists())
        self.assertEqual(len(self.calls),1)

    def test_repeated_info_errors_keep_the_original_receipt(self):
        temporarily_unavailable = SimpleNamespace(returncode=1, stdout="", stderr="do not echo")
        self.remote = [self.ok(), temporarily_unavailable, temporarily_unavailable, temporarily_unavailable]
        with self.assertRaisesRegex(RuntimeError, "repeated status lookup failures"):
            self.process()
        self.assertEqual(json.loads(self.checkpoint.read_text())["status"], "Submitted")
        self.assertEqual(sum(args[2]=="submit" for args, _, _ in self.calls),1)

    def test_useless_submit_response_never_begins_polling(self):
        self.remote = [self.ok(id="not-a-uuid")]
        with self.assertRaisesRegex(ValueError, "no valid submission ID"):
            self.process()
        self.assertEqual(len(self.calls),1)
        self.assertFalse(self.checkpoint.exists())

    def test_mismatched_response_id_fails_closed(self):
        self.remote = [self.ok(), self.ok(id="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
                                         status="Accepted")]
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.process()

    def test_invalid_response_is_terminal_but_not_accepted(self):
        self.remote = [self.ok(), self.ok(status="Invalid")]
        self.assertEqual(self.process()[1], "Invalid")
        self.assertEqual(json.loads(self.checkpoint.read_text())["status"], "Invalid")


if __name__=="__main__":
    unittest.main()

