"""Exercise the protected signer's keychain lifecycle without real credentials."""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SIGNER = (Path(__file__).resolve().parents[2] / "tools" / "build" /
          "macos_signing" / "protected_sign_and_notarize.sh")
SECURITY = r'''
set -eu
case "$1" in
  list-keychains)
    login="/Users/qa/With Spaces/login.keychain-db"
    system="/Library/Keychains/System.keychain"
    if [[ $# == 3 ]]; then
      case "$MODE" in
        malformed) echo "unexpected unquoted entry";;
        empty) :;;
        *) printf '    "%s"\n    "%s"\n' "$login" "$system";;
      esac
    elif [[ "$5" == "$RUNNER_TEMP"/cutvoke-keychain.*/signing.keychain-db ]]; then
      [[ $# == 7 && "$6" == "$login" && "$7" == "$system" ]]
      echo install >>"$TEST_LOG"
      [[ "$MODE" != fail-set ]]
    else
      [[ $# == 6 && "$5" == "$login" && "$6" == "$system" ]]
      echo restore >>"$TEST_LOG"
    fi;;
  create-keychain) touch "${@: -1}";;
  set-keychain-settings|unlock-keychain|import|set-key-partition-list) :;;
  find-identity) printf '  1) %s "Developer ID Application: Fixture"\n' "$MACOS_CERT_SHA1";;
  delete-keychain) echo delete >>"$TEST_LOG"; rm -f "$2";;
  *) exit 64;;
esac
'''


@unittest.skipIf(sys.platform == "win32" or shutil.which("bash") is None,
                 "POSIX Bash required")
class ProtectedSigningKeychainTests(unittest.TestCase):
    def test_signer_restores_runner_search_list(self):
        for mode in ("ok", "fail-set", "fail-sign", "malformed", "empty"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                check_lifecycle(Path(directory), mode)

    def test_formal_wait_reaches_notarizer(self):
        with tempfile.TemporaryDirectory() as directory:
            check_lifecycle(Path(directory), "ok", wait_seconds="7200")


def check_lifecycle(tmp_path, mode, *, wait_seconds=None):
    # Replace commands only in a test-local copy, never the production signer.
    def executable(name, body):
        path = tmp_path / name
        path.write_text("#!/bin/bash\n" + body, encoding="utf-8")
        path.chmod(0o700)
        return path

    executable("uname", "echo Darwin\n")
    security = executable("fixture-security", SECURITY)
    xcrun = executable("fixture-xcrun", 'echo credentials >>"$TEST_LOG"\n')
    script = SIGNER.read_text(encoding="utf-8")
    script = script.replace("/usr/bin/security", f'"{security}"')
    script = script.replace("/usr/bin/xcrun", f'"{xcrun}"')
    fixture = tmp_path / "sign.sh"
    fixture.write_text(script, encoding="utf-8")

    stage = tmp_path / "sign-stage"
    stage.mkdir()
    (stage / "receipt.json").write_text(
        json.dumps({"root": "CutVoke-0.3.7-macos-x64"}), encoding="utf-8"
    )
    build = tmp_path / "tools" / "build" / "macos_signing"
    build.mkdir(parents=True)
    (build / "prepare_macos_signing.py").touch()
    (build / "sign_staged_macos.py").write_text(
        'import os\nwith open(os.environ["TEST_LOG"],"a") as log: log.write("sign\\n")\n'
        'raise SystemExit(os.environ["MODE"] == "fail-sign")\n',
        encoding="utf-8",
    )
    (build / "notarize_macos_staging.py").write_text(
        'import json, os, pathlib, sys\n'
        'with open(os.environ["TEST_LOG"],"a") as log: log.write("notarize\\n")\n'
        'assert sys.argv[6:] == ["--wait-seconds", os.environ["EXPECTED_WAIT_SECONDS"]]\n'
        'p=pathlib.Path(sys.argv[5]); p.mkdir()\n'
        '(p/"download-info.json").write_text(json.dumps(dict.fromkeys(('
        '"commit","version","platform","sha256","bytes","quarantinedFinderLaunchAccepted"),0)))\n',
        encoding="utf-8",
    )
    log = tmp_path / "events"
    log.touch()
    env = dict(
        os.environ,
        PATH=f"{tmp_path}{os.pathsep}{os.environ['PATH']}",
        MODE=mode,
        TEST_LOG=str(log),
        RUNNER_TEMP=str(tmp_path),
        GITHUB_WORKSPACE=str(tmp_path),
        GITHUB_REPOSITORY="frankShan001/CutVoke",
        GITHUB_REF="refs/heads/main",
        GITHUB_EVENT_NAME="workflow_dispatch",
        GITHUB_REPOSITORY_OWNER="frankShan001",
        GITHUB_ACTOR="frankShan001",
        MACOS_P12_BASE64=base64.b64encode(b"x" * 512).decode("ascii"),
        MACOS_P12_PASSWORD="fixture",
        MACOS_NOTARY_APPLE_ID="fixture",
        MACOS_NOTARY_APP_PASSWORD="fixture",
        MACOS_CERT_SHA1="A" * 40,
        MACOS_TEAM_ID="A" * 10,
    )
    env.pop("CUTVOKE_NOTARY_WAIT_SECONDS", None)
    env["EXPECTED_WAIT_SECONDS"] = wait_seconds or "2400"
    if wait_seconds is not None:
        env["CUTVOKE_NOTARY_WAIT_SECONDS"] = wait_seconds
    result = subprocess.run(
        ["bash", str(fixture)], capture_output=True, text=True, env=env, timeout=15
    )
    assert (result.returncode == 0) == (mode == "ok"), result.stderr
    events = log.read_text(encoding="utf-8").splitlines()
    assert not list(tmp_path.glob("cutvoke-keychain.*"))
    if mode in {"malformed", "empty"}:
        assert not events
    else:
        expected = {
            "ok": ["install", "sign", "credentials", "notarize", "restore"],
            "fail-sign": ["install", "sign", "restore"],
            "fail-set": ["install", "restore"],
        }[mode]
        assert events[:len(expected)] == expected
        assert events[len(expected):] and set(events[len(expected):]) == {"delete"}


if __name__ == '__main__':
    unittest.main()
