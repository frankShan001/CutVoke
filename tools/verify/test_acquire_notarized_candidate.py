import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import acquire_notarized_candidate as candidate


class AcquireNotarizedCandidateTests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.destination = Path(self.temporary.name) / "portable"
        self.environment = {
            "GITHUB_REPOSITORY": "frankShan001/CutVoke",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "GITHUB_ACTOR": "frankShan001",
            "GITHUB_TRIGGERING_ACTOR": "frankShan001",
            "GITHUB_REPOSITORY_OWNER": "frankShan001",
            "EXPECTED_DRAFT": "42", "EXPECTED_SOURCE": "a" * 40, "EXPECTED_VERSION": "0.3.7",
            "EXPECTED_TARGET": "macos-arm64", "EXPECTED_TEAM": "ABCDEF1234",
            "EXPECTED_DIGEST": "b" * 64, "GH_TOKEN": "fixture",
        }

    def verify(self, digest="b" * 64):
        with (patch.dict(os.environ, self.environment, clear=True),
              patch.object(candidate.sys, "argv", ["candidate", str(self.destination)]),
              patch.object(candidate, "GitHubDraftTransport") as transport,
              patch.object(candidate, "draft_snapshot"),
              patch.object(candidate, "select_asset", return_value={
                  "id": 43, "size": 123, "digest": "sha256:" + digest,
              }),
              patch.object(candidate, "acquire", return_value="b" * 64) as acquire):
            try:
                candidate.main()
            finally:
                self.transport = transport
                self.acquire = acquire

    def test_pins_asset_git_source_digest_and_platform(self):
        self.verify()
        transport, identity, path, receipt = self.acquire.call_args.args
        self.assertIs(transport, self.transport.return_value)
        self.assertEqual(identity.filename, "CutVoke-0.3.7-macos-arm64.zip")
        self.assertEqual(path, self.destination / identity.filename)
        self.assertEqual(receipt, {"draft_id": 42, "asset_id": 43, "commit": "a" * 40,
                                   "version": "0.3.7", "platform": "macos-arm64",
                                   "bytes": 123, "sha256": "b" * 64})
        self.assertEqual(json.loads((self.destination / "download-info.json").read_text())["signingTeamId"],
                         "ABCDEF1234")

    def test_mismatched_digest_never_downloads(self):
        with self.assertRaisesRegex(ValueError, "draft digest differs"):
            self.verify(digest="c" * 64)
        self.acquire.assert_not_called()
        self.assertFalse(self.destination.exists())

    def test_other_rerunner_never_gets_transport(self):
        self.environment["GITHUB_TRIGGERING_ACTOR"] = "contributor"
        with self.assertRaisesRegex(ValueError, "owner/main only"):
            self.verify()
        self.transport.assert_not_called()

    def test_apple_credentials_never_get_transport(self):
        self.environment["MACOS_NOTARY_APP_PASSWORD"] = "fixture-not-a-password"
        with self.assertRaisesRegex(ValueError, "without Apple credentials"):
            self.verify()
        self.transport.assert_not_called()


if __name__ == "__main__":
    unittest.main()
