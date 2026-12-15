"""Rehearse inside-out signing on disposable macOS without credentials."""
from argparse import ArgumentParser
import json
from pathlib import Path
import plistlib
import subprocess
import tempfile

from sign_staged_macos import build_commands, CODESIGN, JIT


def main():
    p = ArgumentParser(description=__doc__)
    p.add_argument("staging", type=Path)
    a = p.parse_args()
    receipt = json.loads((a.staging/"receipt.json").read_bytes())
    app = a.staging / receipt["root"] / "CutVoke.app"
    with tempfile.TemporaryDirectory() as temp:
        entitlements = Path(temp) / "jit.plist"
        entitlements.write_bytes(plistlib.dumps(JIT))
        # Validate paths and ordering via the same planner. Explicitly use
        # ad hoc signatures and no timestamp; no distribution credentials.
        unused = Path(temp) / "unused"
        unused.touch()
        commands = build_commands(app, receipt["plan"], "0"*40, unused, entitlements)
        for planned, _, _ in commands:
            cmd = [CODESIGN, "--force", "--sign", "-", "--timestamp=none", *planned[7:]]
            subprocess.run(cmd, check=True,timeout=90)
        for _, binary, _ in commands:
            subprocess.run([CODESIGN,"--verify","--strict",str(binary)],check=True,timeout=30)
        subprocess.run([CODESIGN,"--verify","--deep","--strict",str(app)],check=True,timeout=120)
    result = subprocess.run([CODESIGN,"--display","--verbose=4",str(app)],
                            check=True,capture_output=True,text=True,timeout=30)
    details = result.stdout + result.stderr
    if "Signature=adhoc" not in details or not any("flags=" in l and "runtime" in l for l in details.splitlines()):
        raise RuntimeError("expected the outer app to have an ad hoc Hardened Runtime signature")
    print(json.dumps({"adHocOnly":True,"cutvokePublisherSignature":False,
                      "codesignedItems":len(receipt["plan"]),"source":receipt["commit"]}))


if __name__ == "__main__":
    main()
