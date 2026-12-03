import json
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from draft_contract import Identity, REPO
from notary_hold import Hold
from notary_relay import make_hold, verify_dispatch
from test_notary_hold import FixtureTransport


class RelayContracts(unittest.TestCase):
    def setUp(self):
        self.origin = "a" * 40
        self.head = "b" * 40
        self.env = {"GITHUB_SHA": self.head, "GITHUB_REPOSITORY": REPO, "GITHUB_REF": "refs/heads/main",
                    "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_ACTOR": "frankShan001",
                    "GITHUB_TRIGGERING_ACTOR": "frankShan001", "GITHUB_REPOSITORY_OWNER": "frankShan001"}
        self.ship = Identity(10, self.origin, "0.3.7", "macos-arm64", "TEAM123456")
        self.hold = Hold(self.ship, 11, 24, 1)

    def git(self, changes, *, descendant=True):
        def command(args):
            if args == ["git", "rev-parse", "HEAD"]:
                return self.head.encode("ascii") + b"\n"
            if args == ["git", "merge-base", "--is-ancestor", self.origin, self.head]:
                if not descendant:
                    raise subprocess.CalledProcessError(1, args)
                return b""
            self.assertEqual(args, ["git", "diff", "--name-only", "--no-renames", "-z", self.origin, self.head])
            return changes
        return command

    def test_only_reviewed_workflow_files_can_differ_from_candidate(self):
        verify_dispatch(self.origin, env=self.env, git=self.git(b".github/workflows/read-037-apple-notary.yml\0"))
        with self.assertRaisesRegex(ValueError, "product source differ"):
            verify_dispatch(self.origin, env=self.env, git=self.git(b"src/cutvoke/version.py\0"))
        with self.assertRaises(subprocess.CalledProcessError):
            verify_dispatch(self.origin, env=self.env, git=self.git(b"", descendant=False))

    def test_wrong_actor_or_event_is_rejected_before_git_commands(self):
        for name, bad in (("GITHUB_TRIGGERING_ACTOR", "someone-else"), ("GITHUB_EVENT_NAME", "pull_request"),
                          ("GITHUB_REF", "refs/heads/staging"), ("GITHUB_SHA", "main")):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "owner manual main"):
                verify_dispatch(self.origin, env={**self.env, name: bad}, git=lambda _: self.fail("called git"))

    def test_reservation_creates_only_separate_unpublished_hold(self):
        remote = FixtureTransport(self.hold)
        with patch("notary_relay.draft_snapshot") as shipping, patch("notary_relay.subprocess.run") as gh:
            gh.return_value = SimpleNamespace(returncode=0, stdout=json.dumps({"id": 11}))
            self.assertEqual(make_hold(remote, self.ship, 24, 1), 11)
            shipping.assert_called_once_with(remote, self.ship)
            args, kwargs = gh.call_args
            self.assertEqual(args[0][-3:], [f"repos/{REPO}/releases", "--input", "-"])
            payload = json.loads(kwargs["input"])
            self.assertEqual(payload["tag_name"], self.hold.tag)
            self.assertEqual(payload["target_commitish"], self.origin)
            self.assertTrue(payload["draft"])
            self.assertTrue(payload["prerelease"])
            self.assertEqual(payload["make_latest"], "false")
            with self.assertRaisesRegex(ValueError, "never rerun"):
                make_hold(remote, self.ship, 24, 2)
            self.assertEqual(gh.call_count, 1)

    def test_ambiguous_reservation_is_not_retried(self):
        remote = FixtureTransport(self.hold)
        with patch("notary_relay.draft_snapshot"), patch("notary_relay.subprocess.run") as gh:
            gh.return_value = SimpleNamespace(returncode=1, stdout="")
            with self.assertRaisesRegex(ValueError, "creation unconfirmed"):
                make_hold(remote, self.ship, 24, 1)
            gh.assert_called_once()
