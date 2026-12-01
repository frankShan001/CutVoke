"""Generate an inside-out signing inventory from an already verified portable ZIP.

Dry run only. No keychain, network, extraction or codesign operations.
"""
from collections import Counter
import json
from pathlib import PurePosixPath
import plistlib
import stat
import struct
import sys
import tempfile
import zipfile
import shutil

CPUS = {"macos-arm64": 0x100000C, "macos-x64": 0x1000007}
BUNDLE_SUFFIXES = {".app", ".framework", ".xpc", ".appex"}
OTHER_MACH = {"feedface", "cefaedfe", "feedfacf", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"}

def require(v, message):
    if not v:
        raise ValueError(message)

def inventory(z, root, target):
    app = PurePosixPath(root,"CutVoke.app")
    raw = {}
    modes = {}
    bundles = {app}
    for i in z.infolist():
        p = PurePosixPath(i.filename)
        require(i.filename.removesuffix("/") == p.as_posix() and ".." not in p.parts and not p.is_absolute(),
                "unexpected archive path")
        if not p.is_relative_to(app):
            continue
        require(p not in modes, "duplicate archive path")
        mode = stat.S_IFMT(i.external_attr >> 16)
        modes[p] = mode
        if i.is_dir() or mode == stat.S_IFLNK:
            continue
        for parent in p.parents:
            if parent.is_relative_to(app) and parent.suffix in BUNDLE_SUFFIXES:
                bundles.add(parent)
        if i.file_size < 16:
            continue
        with z.open(i) as f:
            header = f.read(16)
        key = header[:4].hex()
        require(key not in OTHER_MACH,"unreviewed fat/32-bit/big-endian code: " + str(p))
        if key != "cffaedfe":
            continue
        _, cpu, _, typ = struct.unpack("<4I",header)
        require(cpu == CPUS[target] and typ in {2, 6, 8}, "unexpected architecture or Mach-O filetype: "+str(p))
        raw[p] = typ
    for member in modes:
        require(not any(modes.get(parent) == stat.S_IFLNK for parent in member.parents),
                "member under a symlink")
    def plist(p):
        i = z.getinfo(str(p))
        require(modes.get(p) != stat.S_IFLNK and i.file_size<=128*1024,"invalid Info.plist")
        return plistlib.loads(z.read(i))
    receipted = []
    covered_files = set()
    for container in sorted(bundles, key=str):
        if container.suffix == ".framework":
            # Sign each concrete version, not the Current symlink or duplicate leaf.
            verroot = container / "Versions"
            versions = sorted(p for p in modes if p.parent == verroot and modes[p] != stat.S_IFLNK)
            require(versions, "framework missing concrete version")
            for v in versions:
                exe = plist(v/"Resources/Info.plist")["CFBundleExecutable"]
                require("/" not in exe and bool(exe), "unexpected framework executable")
                leaf = v / exe
                require(raw.get(leaf) == 6, "missing framework binary: " + str(leaf))
                covered_files.add(leaf)
                receipted.append((v, "framework-version", leaf))
        else:
            exe = plist(container/"Contents/Info.plist")["CFBundleExecutable"]
            require("/" not in exe and bool(exe), "unexpected app executable")
            leaf = container / "Contents" / "MacOS" / exe
            require(raw.get(leaf) == 2, "missing app binary: " + str(leaf))
            covered_files.add(leaf)
            receipted.append((container, "app-bundle", leaf))
    for p, kind in raw.items():
        if p not in covered_files:
            receipted.append((p, {2:"standalone-executable",6:"dylib",8:"loadable-module"}[kind], p))
    receipted.sort(key=lambda r:(-len(r[0].parts),str(r[0])))
    require(receipted and receipted[-1][0] == app and
            len(raw)==len(receipted)==len({r[2] for r in receipted}),"signing inventory incomplete")
    def relative(p):
        return p.relative_to(app).as_posix()
    return [{"path":relative(p), "kind":k, "binary":relative(b)} for p,k,b in receipted]



