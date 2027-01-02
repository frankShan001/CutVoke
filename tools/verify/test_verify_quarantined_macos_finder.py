import errno
import json
from pathlib import Path
from subprocess import CompletedProcess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile, ZipInfo

import verify_quarantined_macos_finder as finder


class ArchiveUtilityTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.archive = Path(temp.name) / "CutVoke-0.3.7-macos-arm64.zip"
        self.app = self.archive.parent / self.archive.stem / finder.APP
        self.member = (Path(self.archive.stem) / finder.APP / finder.ENGINE).as_posix()

    def make_zip(self, name, mode=0o100755):
        info = ZipInfo(name)
        info.create_system = 3
        info.external_attr = mode << 16
        with ZipFile(self.archive, "w") as zipped:
            zipped.writestr(info, "fixture")

    def test_uses_system_gui_and_requires_exact_extracted_engine(self):
        self.make_zip(self.member)

        def expand(*args):
            self.assertEqual(args, ("/usr/bin/open", "-b", "com.apple.archiveutility", str(self.archive)))
            engine = self.app / finder.ENGINE
            engine.parent.mkdir(parents=True)
            engine.touch()
            engine.chmod(0o755)

        with patch.object(finder, "mac_run", side_effect=expand):
            self.assertEqual(finder.expand_with_archive_utility(self.archive), self.app)

    def test_probe_inventory_requires_app_only_layout(self):
        member = (Path(finder.APP) / finder.ENGINE).as_posix()
        self.make_zip(member)
        self.assertEqual(finder.archive_app(self.archive, bundle_only=True), self.archive.parent / finder.APP)
        with self.assertRaisesRegex(finder.VerificationError, "contracted app path"):
            finder.archive_app(self.archive)

    def test_probe_verifies_unchanged_app_before_repack(self):
        self.make_zip(self.member)
        destination = self.archive.parent / "private-comparator.zip"
        calls = []
        def invoke(*args, **_):
            calls.append(args[1])
            if args[1] == "-c":
                destination.touch()
        with patch.object(finder, "mac_run", side_effect=invoke), \
             patch.object(finder, "verify_app", side_effect=lambda app, team: calls.append(team)), \
             patch.object(finder, "fingerprint", return_value=(b"sealed",)):
            self.assertEqual(finder.create_app_probe(self.archive, self.archive.parent, destination, "team"),
                             (b"sealed",))
        self.assertEqual(calls, ["-x", "team", "-c"])

    def test_control_uses_same_archiver_and_checks_payload(self):
        root = self.archive.parent
        stamp = "0081;0;CutVoke QA;"
        def expand(archive):
            with ZipFile(archive) as source:
                member = "cutvoke-control/message.txt"
                output = root / member
                output.parent.mkdir()
                output.write_bytes(source.read(member))
        with patch.object(finder, "mark_zip_quarantine") as mark, patch.object(finder, "open_archive", side_effect=expand):
            finder.expand_control(root, stamp)
        mark.assert_called_once_with(root / "control.zip", stamp)

    def test_permission_reports_stage_without_absolute_path(self):
        self.make_zip(self.member)
        problem = PermissionError(errno.EACCES, "test private value", "/Users/private/data")
        with patch.object(finder, "open_archive", side_effect=problem):
            with self.assertRaisesRegex(finder.VerificationError, r"^production ZIP open: PermissionError \(errno 13\)$"):
                finder.expand_with_archive_utility(self.archive)

    def test_control_retries_denied_read_but_still_requires_exact_payload(self):
        with patch.object(finder, "mark_zip_quarantine"), patch.object(finder, "open_archive"), \
             patch.object(Path, "is_file", return_value=True), \
             patch.object(Path, "read_bytes", side_effect=[PermissionError(errno.EACCES, "busy"), b"wrong"]), \
             patch.object(finder.time, "sleep") as sleep:
            with self.assertRaisesRegex(finder.VerificationError, "payload changed"):
                finder.expand_control(self.archive.parent, "stamp")
        sleep.assert_called_once()

    def test_first_open_needs_ready_config_even_after_standard_confirmation(self):
        config = self.archive.parent / "profile/mcp-config.json"
        with patch.object(finder, "app_processes", return_value=["CutVoke"]), \
             patch.object(finder, "mac_run", return_value="confirmed") as prompt, \
             patch.object(finder.time, "monotonic", side_effect=[0, 0, 6, 6, 30, 30, 126]), \
             patch.object(finder.time, "sleep"):
            with self.assertRaisesRegex(finder.VerificationError, "did not reach the editor"):
                finder.wait_for_first_launch(config)
        prompt.assert_called_once_with("/usr/bin/osascript", "-e", finder.OPEN_CONFIRMATION, timeout=8)

    def test_first_open_does_not_touch_ui_after_profile_creation(self):
        config = self.archive.parent / "mcp-config.json"
        with patch.object(finder, "app_processes", return_value=["CutVoke"]), \
             patch.object(finder, "mac_run") as prompt, \
             patch.object(finder.time, "monotonic", side_effect=[0, 0, 6, 6, 9]), \
             patch.object(finder.time, "sleep", side_effect=lambda _: config.write_text("{}")):
            finder.wait_for_first_launch(config)
        prompt.assert_not_called()

    def test_transient_progress_window_error_does_not_mask_next_check(self):
        config = self.archive.parent / "profile/mcp-config.json"
        closed = finder.VerificationError("osascript returned 1; macOS codes: -1728")
        with patch.object(finder, "app_processes", return_value=["CutVoke"]), \
             patch.object(finder, "mac_run", side_effect=[closed, "confirmed"]) as prompt, \
             patch.object(finder.time, "monotonic", side_effect=[0, 0, 6, 6, 30, 30, 126]), \
             patch.object(finder.time, "sleep"):
            with self.assertRaisesRegex(finder.VerificationError, "did not reach the editor"):
                finder.wait_for_first_launch(config)
        self.assertEqual(prompt.call_count, 2)

    def test_transient_extraction_denial_waits_for_executable(self):
        self.make_zip(self.member)
        denied = PermissionError(errno.EACCES, "still expanding")
        with patch.object(finder, "open_archive") as launch, \
             patch.object(Path, "is_file", side_effect=[denied, True, True]), \
             patch.object(finder.os, "access", side_effect=[False, True]) as access, \
             patch.object(finder.time, "sleep") as sleep:
            self.assertEqual(finder.expand_with_archive_utility(self.archive), self.app)
        launch.assert_called_once_with(self.archive)
        self.assertEqual(sleep.call_count, 2)
        access.assert_called_with(self.app / finder.ENGINE, finder.os.X_OK)

    def test_persistent_extraction_denial_times_out(self):
        self.make_zip(self.member)
        with patch.object(finder, "open_archive"), \
             patch.object(Path, "is_file", side_effect=PermissionError(errno.EACCES, "denied")), \
             patch.object(finder.time, "monotonic", side_effect=[0, 1, 211]), \
             patch.object(finder.time, "sleep") as sleep:
            with self.assertRaisesRegex(finder.VerificationError, "did not produce the executable"):
                finder.expand_with_archive_utility(self.archive)
        sleep.assert_called_once()

    def test_unrelated_extraction_denial_fails_immediately(self):
        self.make_zip(self.member)
        with patch.object(finder, "open_archive"), \
             patch.object(Path, "is_file", side_effect=PermissionError(errno.EPERM, "denied")), \
             patch.object(finder.time, "sleep") as sleep:
            with self.assertRaisesRegex(finder.VerificationError, "production expansion status: PermissionError"):
                finder.expand_with_archive_utility(self.archive)
        sleep.assert_not_called()

    def test_cleanup_does_not_mask_body_exception(self):
        with patch.object(finder.shutil, "rmtree", side_effect=PermissionError(errno.EACCES, "cleanup denied")):
            with self.assertRaisesRegex(finder.VerificationError, "primary failure"):
                with finder.isolated_fixture(self.archive.parent):
                    raise finder.VerificationError("primary failure")

    def test_wrong_wrapper_or_nonexecutable_archive_member_stops_before_open(self):
        for name, mode in [("wrong/" + self.member, 0o100755), (self.member, 0o100644)]:
            with self.subTest(name=name, mode=mode), patch.object(finder, "mac_run") as run:
                self.make_zip(name, mode)
                with self.assertRaisesRegex(finder.VerificationError, "contracted app path"):
                    finder.expand_with_archive_utility(self.archive)
                run.assert_not_called()


class RelocatedMCPTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.engine = root / "Applications" / finder.APP / finder.ENGINE
        self.engine.parent.mkdir(parents=True)
        self.engine.touch()
        self.profile = root / "profile"
        self.profile.mkdir()
        self.config = {
            "command": str(self.engine),
            "args": ["mcp", "--data", str(self.profile / "projects.sqlite")],
            "env": {
                "CUTVOKE_HOME": str(self.profile),
                "CUTVOKE_FONT_CACHE": str(self.profile / "fonts"),
                "CUTVOKE_GPU_ACCELERATION": "1",
            },
        }

    def test_external_mcp_uses_generated_args_and_supplies_no_token(self):
        stdout = "\n".join(map(json.dumps, [
            {"id": 1, "result": {"protocolVersion": "2024-11-05"}},
            {"id": 2, "result": {"tools": [{"name": "runtime"}, {"name": "media_import"}]}},
        ]))
        with patch.object(finder.subprocess, "run", return_value=CompletedProcess([], 0, stdout, "")) as run:
            finder.verify_mcp(self.config, self.engine, self.profile)
        self.assertEqual(run.call_args.args[0], [str(self.engine), *self.config["args"]])
        self.assertNotIn("GH_TOKEN", run.call_args.kwargs["env"])
        self.assertEqual([json.loads(line)["method"] for line in run.call_args.kwargs["input"].splitlines()],
                         ["initialize", "notifications/initialized", "tools/list"])

    def test_stale_command_stops_before_execution(self):
        stale = self.profile / "stale-engine"
        stale.touch()
        self.config["command"] = str(stale)
        with patch.object(finder.subprocess, "run") as run:
            with self.assertRaisesRegex(finder.VerificationError, "outside the installed app"):
                finder.verify_mcp(self.config, self.engine, self.profile)
        run.assert_not_called()

    def test_invalid_reply_fails_closed(self):
        stdout = json.dumps({"id": 1, "result": {"protocolVersion": "2024-11-05"}})
        with patch.object(finder.subprocess, "run", return_value=CompletedProcess([], 0, stdout, "")):
            with self.assertRaisesRegex(finder.VerificationError, "did not reply successfully"):
                finder.verify_mcp(self.config, self.engine, self.profile)

    def test_manual_command_does_not_pass_automatic_path_check(self):
        stale = {**self.config, "command": str(self.profile / "temporary")}
        with patch.object(finder, "verify_mcp") as verify:
            with self.assertRaisesRegex(finder.VerificationError, "manual command required"):
                finder.verify_installed_mcp(stale, self.engine, self.profile)
        verify.assert_called_once_with(self.config, self.engine, self.profile)
        self.assertNotEqual(stale["command"], self.config["command"])

    def test_installed_config_is_used_directly(self):
        with patch.object(finder, "verify_mcp") as verify:
            finder.verify_installed_mcp(self.config, self.engine, self.profile)
        self.assertIs(verify.call_args.args[0], self.config)


if __name__ == "__main__":
    unittest.main()
