"""Prepare (do not execute) an unsigned portable ZIP from an approved main build."""
import argparse
from collections import deque
import hashlib
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import unicodedata
import zipfile

from inspect_macos_signing import inventory, require

GIB = 1024 ** 3
REPO = "frankShan001/CutVoke"
REPO_ID = 1371830626
WORKFLOW = 386213262


def digest(path):
    """Hash package bytes with bounded memory, including on Python 3.10."""
    sha256 = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024**2), b""):
            sha256.update(block)
    return sha256.hexdigest()


def validate_run(run, artifacts, run_id, sha, target):
    require(run["id"] == run_id and run["workflow_id"] == WORKFLOW
            and run["path"] == ".github/workflows/unix-packages.yml"
            and run["repository"]["id"] == run["head_repository"]["id"] == REPO_ID
            and run["event"] == "push" and run["head_branch"] == "main"
            and run["head_sha"] == sha and run["status"] == "completed"
            and run["conclusion"] == "success", "not the exact successful main packaging run")
    matches = [a for a in artifacts if a["name"] == "CutVoke-" + target]
    require(len(matches) == 1, "expected one exact Mac artifact")
    a = matches[0]
    aw = a["workflow_run"]
    require(not a["expired"] and aw["id"] == run_id and aw["head_sha"] == sha
            and aw["head_repository_id"] == aw["repository_id"] == REPO_ID
            and aw["head_branch"] == "main"
            and re.fullmatch(r"sha256:[0-9a-f]{64}", a["digest"])
            and type(a["id"]) is int and a["id"] > 0 and 0 < a["size_in_bytes"] <= GIB,
            "invalid source artifact metadata")
    return a


def archive_paths(z):
    paths, dirs, aliases = {}, set(), {}
    for i in z.infolist():
        name = i.orig_filename
        p = tuple(name.removesuffix("/").split("/"))
        require(i.filename == name and len(name) <= 2048 and not i.flag_bits & 1
                and all(x not in {"", ".", ".."} and not any(c in "\\:" or ord(c) < 32 for c in x)
                        for x in p), "unsafe ZIP path")
        require(p not in paths and i.file_size <= 2 * GIB, "duplicate or oversized ZIP member")
        mode = i.external_attr >> 16
        t = stat.S_IFMT(mode)
        require(t in (0, stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK) and not mode & 0o7000
                and (not i.is_dir() or t in (0, stat.S_IFDIR))
                and (t != stat.S_IFDIR or i.is_dir()), "unsafe ZIP file type or mode")
        paths[p] = i, ("dir" if i.is_dir() else "link" if t == stat.S_IFLNK else "file")
        for n in range(1, len(p) + 1):
            parent = p[:n]
            folded = tuple(unicodedata.normalize("NFD", x.casefold()) for x in parent)
            require(aliases.setdefault(folded, parent) == parent, "case or Unicode ZIP path collision")
            if n < len(p):
                dirs.add(parent)
    require(len(paths) <= 60000 and sum(i.file_size for i, _ in paths.values()) <= 4*GIB,
            "oversized ZIP expansion")
    require(all(d not in paths or paths[d][1] == "dir" for d in dirs), "ZIP member below non-directory")
    return paths, dirs


def safe_inner(z, root, *, app_only=False):
    paths, dirs = archive_paths(z)
    base = (root,) if app_only else (root, "CutVoke.app")
    require(not app_only or base in dirs, "missing app bundle in notary archive")
    links = {}
    for p, (i, kind) in paths.items():
        require(p[0] == root or p == ("__MACOSX",) or p[:2] == ("__MACOSX", root),
                "unexpected portable archive root")
        if kind != "link":
            continue
        require(p[:len(base)] == base and i.file_size <= 4096, "unexpected bundle symlink")
        value = z.read(i).decode("utf8")
        require(value and not value.startswith("/") and
                not any(c in "\\:" or ord(c) < 32 for c in value), "invalid symlink target")
        links[p] = value.split("/")
    for p, target in links.items():
        cursor, pending, traversals = p[:-1], deque(target), 0
        while pending:
            part = pending.popleft()
            if part in ("", "."):
                continue
            if part == "..":
                require(len(cursor) > len(base), "symlink leaves app bundle")
                cursor = cursor[:-1]
                continue
            cursor += (part,)
            if cursor in links:
                traversals += 1
                require(traversals <= 64, "symlink cycle")
                pending.extendleft(reversed(links[cursor]))
                cursor = cursor[:-1]
            else:
                kind = paths.get(cursor, (None, None))[1]
                require(cursor in dirs or kind in {"dir", "file"}, "dangling symlink")
                require(not pending or cursor in dirs or kind == "dir", "symlink walks through a file")


def small(z, name):
    i = z.getinfo(name)
    require(i.file_size <= 1024**2, "oversized metadata")
    return z.read(i)


def stage(wrapper, out, sha, target, version, run, artifact, *, extract=False):
    require(re.fullmatch(r"[0-9a-f]{40}", sha) and re.fullmatch(r"\d+\.\d+\.\d+", version)
            and target in {"macos-x64", "macos-arm64"}, "bad version, architecture or SHA")
    require(wrapper.is_file() and not wrapper.is_symlink()
            and wrapper.stat().st_size == artifact["size_in_bytes"]
            and "sha256:" + digest(wrapper) == artifact["digest"], "wrong GitHub archive bytes")
    root = f"CutVoke-{version}-{target}"
    portable = root + ".zip"
    expected = {"commit":sha, "version":version, "platform":target,
                "runUrl":f"https://github.com/{REPO}/actions/runs/{run}",
                "signature":"ad-hoc; no Developer ID; not notarized"}
    with zipfile.ZipFile(wrapper) as w, tempfile.TemporaryDirectory(dir=out.parent) as td:
        paths, _ = archive_paths(w)
        required = {portable, "SHA256SUMS.txt", "download-info.json"}
        optional = {"native-runtime.json", target + "-verification.json"}
        names = {p[0] for p in paths if len(p) == 1}
        require(len(names) == len(paths) and required <= names <= required | optional
                and all(k == "file" for _, k in paths.values()), "wrong GitHub archive layout")
        meta = json.loads(small(w, "download-info.json"))
        require(all(meta.get(k) == v for k, v in expected.items()) and meta["filename"] == portable
                and meta["bytes"] == w.getinfo(portable).file_size, "wrong package delivery identity")
        inner_digest = meta["sha256"]
        require(re.fullmatch(r"[0-9a-f]{64}", inner_digest) and
                small(w, "SHA256SUMS.txt") == f"{inner_digest}  {portable}\n".encode("ascii"),
                "bad checksum sidecar")
        tmp = Path(td) / portable
        with w.open(portable) as src, tmp.open("xb") as dst:
            shutil.copyfileobj(src, dst, 1024**2)
        require(digest(tmp) == inner_digest, "wrong portable archive bytes")
        with zipfile.ZipFile(tmp) as z:
            safe_inner(z, root)
            embedded = json.loads(small(z, root + "/build-info.json"))
            require(all(embedded.get(k) == v for k, v in expected.items())
                    and all(meta.get(k) == v for k, v in embedded.items()), "wrong embedded source identity")
            plan = inventory(z, root, target)
        out.mkdir(mode=0o700)
        if extract:
            subprocess.run(["/usr/bin/ditto","-x","-k",str(tmp),str(out)],check=True,timeout=180)
        receipt = {"artifactId":artifact["id"], "sourceArtifact":artifact["digest"],
                   "portableSha256":inner_digest,"root":root, **expected,"plan":plan}
        (out/"receipt.json").write_text(json.dumps(receipt,indent=2)+"\n", encoding="utf8")
        return receipt


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("run_json",type=Path)
    p.add_argument("artifacts_json",type=Path)
    p.add_argument("run",type=int)
    p.add_argument("sha")
    p.add_argument("target")
    p.add_argument("version")
    p.add_argument("--wrapper",type=Path)
    p.add_argument("--out",type=Path)
    p.add_argument("--extract",action="store_true")
    a = p.parse_args()
    artifact = validate_run(json.loads(a.run_json.read_bytes()), json.loads(a.artifacts_json.read_bytes())["artifacts"],
                            a.run, a.sha, a.target)
    if a.wrapper is None:
        print(artifact["id"])
    else:
        report = stage(a.wrapper,a.out,a.sha,a.target,a.version,a.run,artifact,extract=a.extract)
        print(json.dumps({k:v for k,v in report.items() if k!="plan"}))


if __name__ == "__main__":
    main()

