"""Compare an Ubuntu snapshot's FFmpeg dependency closure with live authenticated APT."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

KEYRING = "/usr/share/keyrings/ubuntu-archive-keyring.gpg"
MIRROR = "mirror+file:/etc/apt/apt-mirrors.txt"
EXPECTED_VERSION = "7:6.1.1-3ubuntu5"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def apt_sources(root, destination):
    lists = root / "lists"
    archives = root / "archives"
    for p in (root, lists, archives, lists/"partial", archives/"partial"):
        p.mkdir(mode=0o755)
    text = Path("/etc/apt/sources.list.d/ubuntu.sources").read_text()
    suites = set()
    blocks = []
    for stanza in re.split(r"\n\s*\n", text.strip()):
        lines = [line for line in stanza.splitlines() if line.strip() and not line.lstrip().startswith("#")]
        if not lines:
            continue
        entries = [line.split(": ", 1) for line in lines]
        require(all(len(pair) == 2 for pair in entries), "unexpected APT header")
        fields = dict(entries)
        require(len(fields) == len(entries) and fields.get("Signed-By") == KEYRING
                and fields.get("Types") == "deb" and fields.get("URIs") == MIRROR
                and set(fields) <= {"Types","URIs","Suites","Components","Signed-By"},
                "unexpected hosted runner APT configuration")
        suites.update(fields["Suites"].split())
        fields["URIs"] = destination
        blocks.append("\n".join(f"{k}: {v}" for k, v in fields.items()))
    require(suites == {"noble","noble-updates","noble-backports","noble-security"},
            "required Noble archive suites, including security, missing")
    (root/"ubuntu.sources").write_text("\n\n".join(blocks)+"\n")
    opts = ["-o",f"Dir::Etc::sourcelist={root/'ubuntu.sources'}",
            "-o","Dir::Etc::sourceparts=-",
            "-o",f"Dir::State::lists={lists}",
            "-o",f"Dir::Cache::archives={archives}",
            "-o","Dir::Cache::pkgcache=","-o","Dir::Cache::srcpkgcache=",
            "-o","APT::Update::Error-Mode=any","-o","Acquire::Retries=1",
            "-o","Acquire::http::Timeout=25","-o","Acquire::https::Timeout=25",
            "-o","Acquire::Languages=none","-o","APT::Get::AllowUnauthenticated=false",
            "-o","Acquire::AllowInsecureRepositories=false",
            "-o","Acquire::AllowDowngradeToInsecureRepositories=false"]
    return opts


def command(args, collect=False):
    p = subprocess.run(args, check=True, capture_output=collect, text=True)
    return p.stdout if collect else ""


def candidates(out):
    installed, removed = {}, []
    for line in out.splitlines():
        if line.startswith("Remv "):
            removed.append(line)
        if line.startswith("Inst "):
            m = re.fullmatch(r"Inst (\S+) (?:\[[^]]+\] )?\((\S+) .*\)(?: \[.*\])?",line)
            require(m, "unexpected simulated install row")
            name, version = m.groups()
            require(name not in installed, "duplicate planned package")
            installed[name] = version
    require(not removed and installed.get("ffmpeg") == EXPECTED_VERSION,
            "expected exact FFmpeg and no package removals")
    return installed


def hashes(packages, opts):
    manifest = []
    # Fetch all planned identities from authenticated apt metadata.
    for n, v in sorted(packages.items()):
        text = command(["apt-cache",*opts,"show","--no-all-versions",f"{n}={v}"],True)
        rows = set()
        for block in text.strip().split("\n\n"):
            fields = dict(line.split(": ",1) for line in block.splitlines() if ": " in line
                          and not line.startswith(" "))
            if fields.get("Package") == n.split(":")[0] and fields.get("Version") == v:
                vals = tuple(fields.get(k,"") for k in ("Architecture","Filename","Size","SHA256"))
                require(vals[0] in {"amd64","all"} and vals[1].startswith("pool/")
                        and vals[2].isdigit() and re.fullmatch(r"[0-9a-f]{64}",vals[3]),
                        "missing authenticated package hash")
                rows.add(vals)
        require(len(rows)==1, "missing or inconsistent authenticated package metadata")
        manifest.append((n,v,*rows.pop()))
    return manifest


def main():
    require(os.geteuid()==0, "run only on the disposable APT test runner")
    stamp=(datetime.now(timezone.utc)-timedelta(hours=2)).strftime("%Y%m%dT%H%M%SZ")
    uri=f"https://snapshot.ubuntu.com/ubuntu/{stamp}/"
    with tempfile.TemporaryDirectory(prefix="cutvoke-apt-snapshot-") as td:
        root=Path(td)
        root.chmod(0o755)
        live=apt_sources(root/"live",MIRROR)
        snap=apt_sources(root/"snapshot",uri)
        for label,opts in [("live",live),("snapshot",snap)]:
            print(f"Authenticating {label} APT indexes",flush=True)
            command(["apt-get",*opts,"update"])
            policy=command(["apt-cache",*opts,"policy","ffmpeg"],True)
            print(policy,flush=True)
            require(re.search(r"Candidate:\s*"+re.escape(EXPECTED_VERSION)+r"\s*$",policy,re.M),
                    "live or snapshot candidate changed; do not install")
            if label=="snapshot":
                require(re.search(r"(?m)^\s+\d+\s+" + re.escape(uri.rstrip("/")) + r"/?\s+noble(?:-[a-z]+)?/[^\s]+\s", policy), "snapshot was not used")
        a=hashes(candidates(command(["apt-get",*live,"--simulate","install","ffmpeg"],True)),live)
        b=hashes(candidates(command(["apt-get",*snap,"--simulate","install","ffmpeg"],True)),snap)
        print(json.dumps({"matched":a==b,"packages":len(a),
                          "hashedClosure":hashlib.sha256(json.dumps(a).encode()).hexdigest(),
                          "snapshot":stamp, "securitySuiteIncluded":True}),flush=True)
        if a!=b:
            aa,bb=set(a),set(b)
            print(json.dumps({"liveOnly":sorted(aa-bb)[:10],"snapshotOnly":sorted(bb-aa)[:10]}),flush=True)
            raise SystemExit("authenticated dependency closure differs; no install")
        command(["apt-get",*snap,"install","--yes","--no-remove","ffmpeg="+EXPECTED_VERSION])
        command(["python3","tools/verify/check_ffmpeg61.py"])


if __name__=="__main__":
    main()
