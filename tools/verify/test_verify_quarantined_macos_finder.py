import json
from pathlib import Path
from subprocess import CompletedProcess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import verify_quarantined_macos_finder as finder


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


if __name__ == "__main__":
    unittest.main()
