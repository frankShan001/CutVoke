import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from draft_contract import Identity, REPO
from notary_hold import Hold, retain, checked_download
from stage import UncertainUpload


class FixtureTransport:
    def __init__(self, hold):
        self.hold, self.uploads, self.assets, self.contents = hold, 0, {}, {}
        self.visible, self.tag_absent, self.lose, self.late = False, True, False, False

    def release(self, key):
        return {"id": self.hold.release_id, "tag_name": key.tag,
                "target_commitish": self.hold.shipping.commit, "draft": not self.visible,
                "prerelease": True, "published_at": None, "name": "INTERNAL HOLD - DO NOT PUBLISH",
                "assets": list(self.assets.values()), "upload_url":
                    f"https://uploads.github.com/repos/{REPO}/releases/{self.hold.release_id}/assets{{?name,label}}"}

    def assert_tag_absent(self, key):
        if not self.tag_absent:
            raise ValueError("tag already exists")

    def upload(self, key, path, size):
        self.uploads += 1
        if self.lose and not self.late:
            raise UncertainUpload("before commit")
        contents = path.read_bytes()
        obj = {"id": self.uploads, "name": path.name, "size": len(contents),
               "digest": "sha256:" + hashlib.sha256(contents).hexdigest(), "state": "uploaded"}
        self.contents[obj["id"]] = contents
        self.assets[path.name] = obj
        if self.lose:
            raise UncertainUpload("after commit")
        return obj

    def download(self, asset_id, filename):
        filename.write_bytes(self.contents[asset_id])


class PendingDraftTests(unittest.TestCase):
    def setUp(self):
        self.ident = Identity(10, "a" * 40, "0.3.7", "macos-x64", "TEAM123456")
        self.hold = Hold(self.ident, 11, 1234, 1)
        self.remote = FixtureTransport(self.hold)
        self.original = TemporaryDirectory()
        self.addCleanup(self.original.cleanup)
        self.source = Path(self.original.name) / self.hold.names("macos-x64")[0]
        self.source.write_bytes(b"synthetic submission ZIP bytes")

    def test_round_trip_across_two_workspaces_and_no_replace(self):
        receipt = retain(self.remote, self.hold, self.source)
        self.assertEqual(retain(self.remote, self.hold, self.source), receipt)
        self.assertEqual(self.remote.uploads, 1)
        with TemporaryDirectory() as clean:
            dest = Path(clean) / self.source.name
            checked_download(self.remote, self.hold, dest, receipt, download=self.remote.download)
            self.assertEqual(dest.read_bytes(), self.source.read_bytes())
            with self.assertRaisesRegex(ValueError, "occupied"):
                checked_download(self.remote, self.hold, dest, receipt, download=self.remote.download)

    def test_reconcile_lost_response_but_never_repeat_post(self):
        self.remote.lose = self.remote.late = True
        receipt = retain(self.remote, self.hold, self.source)
        self.assertEqual(retain(self.remote, self.hold, self.source), receipt)
        self.assertEqual(self.remote.uploads, 1)

    def test_lost_upload_without_exact_asset_is_an_error(self):
        self.remote.lose = True
        with self.assertRaises(UncertainUpload):
            retain(self.remote, self.hold, self.source)
        self.assertEqual(self.remote.uploads, 1)

    def test_wrong_architecture_public_shipping_or_contaminated_drafts_refused(self):
        self.remote.visible = True
        with self.assertRaisesRegex(ValueError, "private holding"):
            retain(self.remote, self.hold, self.source)
        self.remote.visible = False
        self.remote.tag_absent = False
        with self.assertRaisesRegex(ValueError, "tag already exists"):
            retain(self.remote, self.hold, self.source)
        self.remote.tag_absent = True
        wrong = self.source.parent / self.hold.names("macos-arm64")[0]
        wrong.write_bytes(self.source.read_bytes())
        with self.assertRaisesRegex(ValueError, "architecture"):
            retain(self.remote, self.hold, wrong)
        self.remote.assets["stray"] = dict(name=self.ident.filename)
        with self.assertRaisesRegex(ValueError, "unexpected holding"):
            retain(self.remote, self.hold, self.source)
        with self.assertRaisesRegex(ValueError, "must differ"):
            Hold(self.ident, self.ident.release_id, 1234, 1)
        self.assertEqual(self.remote.uploads, 0)

    def test_corrupted_download_and_replaced_asset_leave_no_restored_file(self):
        receipt = retain(self.remote, self.hold, self.source)
        with TemporaryDirectory() as clean:
            dest = Path(clean) / self.source.name
            def corrupt(_, path):
                path.write_bytes(b"modified")
            with self.assertRaisesRegex(ValueError, "recorded bytes"):
                checked_download(self.remote, self.hold, dest, receipt, download=corrupt)
            self.assertFalse(dest.exists())
            def replace(asset_id, path):
                self.remote.download(asset_id, path)
                self.remote.assets[self.source.name]["id"] += 1
            with self.assertRaisesRegex(ValueError, "ID changed"):
                checked_download(self.remote, self.hold, dest, receipt, download=replace)
            self.assertFalse(dest.exists())
