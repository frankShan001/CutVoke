"""Verify the draft-only stage path without GitHub or Apple traffic."""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from acquire_staged_archive import acquire
from draft_contract import Identity, PLATFORMS, REPO, SIGNED, require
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
