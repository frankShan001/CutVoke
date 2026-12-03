"""Verify the draft-only stage path without GitHub or Apple traffic."""
from copy import deepcopy
import hashlib
import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from acquire_staged_archive import acquire
from draft_contract import Identity, PLATFORMS, REPO, SIGNED, require
from notarize_macos_staging import submit_and_poll
from stage import GitHubDraftTransport, UncertainUpload, stage


class Fake:
    def __init__(self, identity, size, sha):
        self.draft = {"id": identity.release_id, "target_commitish": identity.commit, "tag_name": identity.tag,
                      "draft": True, "prerelease": True, "published_at": None, "assets": [],
                      "upload_url": f"https://uploads.github.com/repos/{REPO}/releases/{identity.release_id}/assets{{?name,label}}"}
        self.asset = {"id": 500, "name": identity.filename, "size": size, "digest": "sha256:" + sha, "state": "uploaded"}
        self.events = []
        self.tag_exists = False
        self.after_upload = None

    def release(self, identity):
        self.events.append("read")
        return deepcopy(self.draft)

    def assert_tag_absent(self, identity):
        self.events.append("check-tag")
        require(not self.tag_exists, "tag exists")

    def upload(self, identity, archive, size):
        self.events.append("upload")
        self.draft["assets"].append(deepcopy(self.asset))
        if self.after_upload:
            self.after_upload(self)
        return self.asset


class StagingTests(unittest.TestCase):
    def exercise(self, platform):
        identity = Identity(101, "a" * 40, "0.3.7", platform, "A1B2CD3E4F")
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / identity.filename
            fields = {"commit": identity.commit, "version": identity.version, "platform": platform, "signature": SIGNED,
                      "signingTeamId": identity.team, "unsignedPortableSha256": "b" * 64,
                      "notarySubmissionId": "32d484fa-b6c2-431e-8f08-dee607c10be4"}
            with ZipFile(archive, "w") as zipped:
                zipped.writestr(archive.stem + "/build-info.json", json.dumps(fields))
            size, sha = archive.stat().st_size, hashlib.sha256(archive.read_bytes()).hexdigest()
            receipt = root / "download-info.json"
            info = {**fields, "filename": archive.name, "bytes": size, "sha256": sha, "quarantinedFinderLaunchAccepted": False}
            receipt.write_text(json.dumps(info))

            f = Fake(identity, size, sha)
            self.assertEqual(stage(f, identity, root)["asset_id"], 500)
            self.assertEqual(f.events, ["read", "check-tag", "upload", "read", "check-tag"])
            f.events.clear()
            self.assertEqual(stage(f, identity, root)["sha256"], sha)
            self.assertNotIn("upload", f.events)

            for key, value in {"id": 102, "draft": False, "published_at": "2026", "target_commitish": "b" * 40,
                               "upload_url": "https://localhost/", "assets": [{"name": "key.p12"}]}.items():
                with self.subTest(invalid_draft=key):
                    f = Fake(identity, size, sha)
                    f.draft[key] = value
                    with self.assertRaises(ValueError):
                        stage(f, identity, root)
                    self.assertNotIn("upload", f.events)

            f = Fake(identity, size, sha)
            f.tag_exists = True
            with self.assertRaisesRegex(ValueError, "tag exists"):
                stage(f, identity, root)
            self.assertNotIn("upload", f.events)

            f = Fake(identity, size, sha)
            f.draft["assets"] = [{**f.asset, "digest": "sha256:" + "0" * 64}]
            with self.assertRaisesRegex(ValueError, "does not match"):
                stage(f, identity, root)
            self.assertNotIn("upload", f.events)

            f = Fake(identity, size, sha)
            f.after_upload = lambda state: state.draft["assets"][0].update(id=600)
            with self.assertRaisesRegex(ValueError, "asset changed"):
                stage(f, identity, root)
            self.assertEqual(f.events.count("upload"), 1)

            f = Fake(identity, size, sha)
            f.after_upload = lambda state: setattr(state, "tag_exists", True)
            with self.assertRaisesRegex(ValueError, "tag exists"):
                stage(f, identity, root)
            self.assertEqual(f.events.count("upload"), 1)

            for key, value in {"sha256": "2" * 64, "platform": "wrong", "quarantinedFinderLaunchAccepted": True}.items():
                with self.subTest(invalid_receipt=key):
                    f = Fake(identity, size, sha)
                    receipt.write_text(json.dumps({**info, key: value}))
                    with self.assertRaises(ValueError):
                        stage(f, identity, root)
                    self.assertEqual(f.events, [])

            receipt.write_text(json.dumps(info))
            f = Fake(identity, size, sha)
            def lost_response(_):
                raise UncertainUpload("network lost after GitHub committed the upload")
            f.after_upload = lost_response
            self.assertEqual(stage(f, identity, root)["asset_id"], 500)
            self.assertEqual(f.events.count("upload"), 1)

            f = Fake(identity, size, sha)
            def starter_response(state):
                state.draft["assets"][0].update(state="starter", size=0, id=512, digest=None)
                raise UncertainUpload("HTTP 502")
            f.after_upload = starter_response
            with self.assertRaisesRegex(ValueError, "Draft 101 contains empty starter asset 512"):
                stage(f, identity, root)
            self.assertEqual(f.events.count("upload"), 1)
            self.assertTrue(archive.is_file())
            with self.assertRaisesRegex(ValueError, "starter asset 512"):
                stage(f, identity, root)
            self.assertEqual(f.events.count("upload"), 1)

            f = Fake(identity, size, sha)
            with patch.object(f, "upload", side_effect=UncertainUpload("connection reset")) as write:
                with self.assertRaisesRegex(UncertainUpload, "No matching asset visible"):
                    stage(f, identity, root)
            write.assert_called_once()

            # The independent reader handles only the expected private ZIP.
            wanted = archive.read_bytes()
            other_folder = root / "download"
            other_folder.mkdir()
            dest = other_folder / archive.name
            f = Fake(identity, size, sha)
            f.draft["assets"] = [f.asset]
            signer_receipt = {"draft_id":101, "asset_id":500, "commit":identity.commit, "version":identity.version,
                              "platform":identity.platform, "bytes":size, "sha256":sha}
            def matching_download(asset_id, tmp):
                self.assertEqual(asset_id, 500)
                tmp.write_bytes(wanted)
            self.assertEqual(acquire(f, identity, dest, signer_receipt, download=matching_download), sha)
            self.assertEqual(dest.read_bytes(), wanted)
            self.assertNotIn("upload", f.events)
            with self.assertRaisesRegex(ValueError, "occupied"):
                acquire(f, identity, dest, signer_receipt, download=matching_download)
            dest.unlink()
            # The current draft and its ZIP can agree internally yet still
            # have different bytes from the exact artifact staged by the signer.
            replacement_path = other_folder / "replacement.zip"
            with ZipFile(replacement_path, "w") as replacement:
                replacement.writestr(archive.stem + "/build-info.json", json.dumps(fields))
                replacement.writestr(archive.stem + "/extra.txt", b"Different package")
            replacement_bytes = replacement_path.read_bytes()
            f.draft["assets"] = [{**f.asset, "id":501, "size":len(replacement_bytes),
                                  "digest":"sha256:" + hashlib.sha256(replacement_bytes).hexdigest()}]
            with patch.object(f, "upload") as upload:
                with self.assertRaisesRegex(ValueError, "differs from the signer receipt"):
                    acquire(f, identity, dest, signer_receipt,
                            download=lambda *args: self.fail("must reject replacement before download"))
                upload.assert_not_called()
            self.assertFalse(dest.exists())
            f.draft["assets"] = [f.asset]
            for bad in ({}, {**signer_receipt, "platform":"different"}, {**signer_receipt, "asset_id":True}):
                with self.assertRaises(ValueError):
                    acquire(f, identity, dest, bad,
                            download=lambda *args: self.fail("must reject wrong receipt before download"))
            def corrupt_download(asset_id, tmp):
                tmp.write_bytes(wanted[:-1] + bytes([wanted[-1] ^ 1]))
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                acquire(f, identity, dest, signer_receipt, download=corrupt_download)
            self.assertFalse(dest.exists())
            def swapped_asset(asset_id, tmp):
                matching_download(asset_id, tmp)
                f.asset["id"] = 601
            with self.assertRaisesRegex(ValueError, "ID changed"):
                acquire(f, identity, dest, signer_receipt, download=swapped_asset)
            self.assertFalse(dest.exists())

            t = GitHubDraftTransport("example_token")
            with patch.object(t, "_request", return_value=(302, None)):
                with self.assertRaisesRegex(ValueError, "HTTP 302"):
                    t.upload(identity, archive, size)
            with patch.object(t, "_request", return_value=(403, None)):
                with self.assertRaisesRegex(ValueError, "HTTP 403"):
                    t.assert_tag_absent(identity)
            with patch.object(t, "_request", return_value=(404, None)):
                t.assert_tag_absent(identity)

    def test_arm64(self):
        self.exercise(PLATFORMS[0])

    def test_intel(self):
        self.exercise(PLATFORMS[1])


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

    def test_release_accepts_original_submission_after_old_deadline(self):
        # Apple can accept after the rehearsal window, without another upload.
        self.remote = [self.ok(), *[self.ok(status="In Progress") for _ in range(100)],
                       self.ok(status="Accepted")]
        self.assertEqual(self.process(max_wait=7200), (self.submission_id, "Accepted"))
        self.assertEqual(self.now, 3000)
        self.assertEqual(sum(args[2] == "submit" for args, _, _ in self.calls), 1)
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


class NotaryLogBindingTests(unittest.TestCase):
    request_id = "9d3f14d2-9acf-4860-983a-e43139d638fd"
    name = "CutVoke-0.3.7-macos-x64-6eb86603618f-12345-1.zip"
    sha = "a" * 64

    def log(self):
        return dict(status="Accepted", jobId=self.request_id.upper(),
                    archiveFilename=self.name, sha256=self.sha.upper(), issues=None)

    def validate(self, log):
        from notarize_macos_staging import require_accepted_submission
        require_accepted_submission(log, self.request_id, self.name, self.sha)

    def test_exact_accepted_archive(self):
        self.validate(self.log())

    def test_rejects_a_different_or_missing_binding_or_findings(self):
        for key, wrong in (("status", "In Progress"), ("jobId", "a" * 36),
                           ("archiveFilename", "other.zip"), ("sha256", "b" * 64),
                           ("issues", [{"severity": "warning"}])):
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.validate({**self.log(), key: wrong})
        for key in ("status", "jobId", "archiveFilename", "sha256"):
            with self.subTest(missing=key), self.assertRaises(ValueError):
                self.validate({key_: value for key_, value in self.log().items() if key_ != key})
