"""Sign an isolated, already verified CutVoke app from a trusted binary inventory.

Caller must provide a dedicated unlocked ephemeral keychain, pinned provenance,
and a symlink-safe extraction that is private to the job. No package execution,
network credentials, notarization, or publish operation here.
"""
import argparse
import json
from pathlib import Path, PurePosixPath
import plistlib
import re
import subprocess
import sys
import tempfile

CODESIGN = "/usr/bin/codesign"
JIT = {"com.apple.security.cs.allow-jit": True}
RENDERER = "Contents/Frameworks/CutVoke Helper (Renderer).app"
EXEC = {"app-bundle", "standalone-executable"}
KINDS = EXEC | {"framework-version", "dylib", "loadable-module"}


def require(v, msg):
    if not v:
        raise ValueError(msg)


def path_for(app, value):
    p = PurePosixPath(value)
    require(not p.is_absolute() and ".." not in p.parts and p.as_posix() == value,
            "unsafe inventory path")
    full = app.joinpath(*p.parts)
    require(full.resolve(strict=True) == full, "symlink in signing inventory")
    return full


def build_commands(app, inventory, identity, keychain, entitlements):
    require(re.fullmatch(r"[0-9A-Fa-f]{40}", identity), "expected certificate SHA-1, not wildcard name")
    require(app.is_dir() and app.name == "CutVoke.app" and app.resolve(strict=True) == app,
            "invalid staging app")
    require(keychain.is_file() and not keychain.is_symlink(), "missing isolated keychain")
    require(inventory and inventory[-1] == {
        "path": ".", "kind": "app-bundle", "binary": "Contents/MacOS/CutVoke"
    }, "outer app must be last")
    require(any(row["path"] == RENDERER and row["kind"] == "app-bundle" for row in inventory),
            "required renderer helper is missing")
    seen_paths, seen_binary, prior = set(), set(), None
    commands = []
    for row in inventory:
        path, kind = row["path"], row["kind"]
        require(kind in KINDS and path not in seen_paths and row["binary"] not in seen_binary,
                "invalid or duplicate signing member")
        seen_paths.add(path)
        seen_binary.add(row["binary"])
        relative = PurePosixPath(path)
        require(prior is None or len(relative.parts) <= prior, "signed ancestor before leaves")
        prior = len(relative.parts)
        target = path_for(app, path)
        binary = path_for(app, row["binary"])
        require(binary.is_file(), "expected regular Mach-O binary")
        flags = []
        if kind == "framework-version":
            framework = target.parent.parent
            require(target.parent.name == "Versions" and framework.suffix == ".framework"
                    and binary.parent == target and target.name != "Current", "invalid framework version")
            flags = ["--bundle-version", target.name]
            target = framework
        elif kind == "app-bundle":
            require(target.suffix in {".app", ".xpc", ".appex"}
                    and binary.parent == target/"Contents"/"MacOS", "invalid app bundle")
        else:
            require(target == binary, "leaf executable must match its inventory binary")
        cmd = [CODESIGN, "--force", "--sign", identity, "--keychain", str(keychain), "--timestamp"]
        if kind in EXEC:
            cmd += ["--options", "runtime"]
        if path in {".", RENDERER}:
            cmd += ["--entitlements", str(entitlements)]
        cmd += [*flags, str(target)]
        commands.append((cmd, binary, kind))
    return commands


def signed_matches(display, team, hardened):
    lines = display.splitlines()
    if "TeamIdentifier="+team not in lines:
        return False
    if not any(line.startswith("Authority=Developer ID Application:") for line in lines):
        return False
    if not any(line.startswith("Timestamp=") for line in lines):
        return False
    return not hardened or any("flags=" in line and "(runtime)" in line for line in lines)


def main(app, plan, identity, keychain, team):
    require(sys.platform == "darwin", "real signing requires macOS")
    require(re.fullmatch(r"[A-Z0-9]{10}",team), "expected an exact Apple Team ID")
    with tempfile.TemporaryDirectory(prefix="cv-entitlements-") as td:
        entitlements = Path(td)/"jit.plist"
        entitlements.write_bytes(plistlib.dumps(JIT))
        commands = build_commands(app, plan, identity, keychain, entitlements)
        for cmd, _, _ in commands:
            subprocess.run(cmd, check=True, timeout=180)
        for _, binary, kind in commands:
            subprocess.run([CODESIGN,"--verify","--strict",str(binary)], check=True, timeout=30)
            result = subprocess.run([CODESIGN,"--display","--verbose=4",str(binary)],
                                    capture_output=True,text=True,check=True,timeout=30)
            require(signed_matches(result.stdout+result.stderr, team, kind in EXEC),
                    "wrong issuer, timestamp or hardened runtime: "+str(binary.relative_to(app)))
        subprocess.run([CODESIGN,"--verify","--deep","--strict","--verbose=2",str(app)],
                       check=True,timeout=180)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("app", type=Path)
    ap.add_argument("inventory",type=Path)
    ap.add_argument("--identity",required=True)
    ap.add_argument("--keychain",type=Path,required=True)
    ap.add_argument("--team",required=True)
    a=ap.parse_args()
    main(a.app,json.loads(a.inventory.read_bytes())["plan"],a.identity,a.keychain,a.team)


