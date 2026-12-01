"""Bounded installation from approved Ubuntu archives, with a same-bytes timeout fallback.

Run after an authenticated, fail-on-any-error apt update, inside the workflow's
9-minute process-group deadline. Only task-local source/index copies are changed.
Both routes preserve APT Release/Packages/deb authentication. Probe bytes are not install evidence.
"""
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import tempfile
import os
from urllib.parse import urlsplit

MIRROR_URI = 'mirror+file:/etc/apt/apt-mirrors.txt'
PROBE_BYTES = 1024 * 1024


class _ProbeTimeout(ValueError):
    """Curl reported its bounded transfer timeout (exit 28)."""


class _CanonicalTimeout(RuntimeError):
    """The configured HTTPS archive timed out on both bounded attempts."""


def candidates(text):
    urls, seen = [], set()
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        url = line.split()[0]
        parsed = urlsplit(url)
        # Exact hosts observed in GitHub-hosted Ubuntu runner mirror lists.
        # select() still requires and probes only the configured HTTPS canonical archive.
        official = parsed.hostname in ('archive.ubuntu.com', 'azure.archive.ubuntu.com',
                                       'us-east-1.ec2.archive.ubuntu.com',
                                       'us-east-2.ec2.archive.ubuntu.com',
                                       'us-west-2.ec2.archive.ubuntu.com', 'security.ubuntu.com')
        if (not official or parsed.scheme not in ('http', 'https') or parsed.port is not None
                or parsed.username or parsed.password or parsed.path != '/ubuntu/'
                or parsed.query or parsed.fragment or parsed.hostname in seen):
            raise ValueError('unsupported or duplicate runner mirror')
        seen.add(parsed.hostname)
        # Recognize the configured archive candidates; select() probes canonical
        # only. Preserve all suites including noble-security below.
        if parsed.hostname != 'security.ubuntu.com':
            urls.append(url)
    if not 1 <= len(urls) <= 2:
        raise ValueError('expected one or two configured official archive candidates')
    return urls


def package_metadata(text):
    fields = dict(line.split(': ', 1) for line in text.splitlines() if ': ' in line and not line.startswith(' '))
    filename = fields.get('Filename', '')
    path = PurePosixPath(filename)
    if (fields.get('Package') != 'ffmpeg' or fields.get('Architecture') != 'amd64'
            or not re.fullmatch(r'(?:\d+:)?6\.1(?:[.~-].*)?', fields.get('Version', ''))
            or not re.fullmatch(r'pool/universe/f/ffmpeg/ffmpeg_[A-Za-z0-9.+~_-]+_amd64\.deb', filename)
            or '..' in path.parts or not re.fullmatch(r'[0-9a-f]{64}', fields.get('SHA256', ''))
            or not PROBE_BYTES <= int(fields.get('Size', '0')) <= 20 * 1024 * 1024):
        raise ValueError('unexpected signed-index FFmpeg metadata')
    return filename, int(fields['Size'])


def probe(url, filename, size, directory, run=subprocess.run):
    # A timed-out request can leave partial headers/body. Each attempt must
    # qualify on its own response, even when the enclosing task dir is reused.
    with tempfile.TemporaryDirectory(prefix='qualification-', dir=directory) as temp:
        body, headers = Path(temp) / 'probe.deb.part', Path(temp) / 'probe.headers'
        result = run(['curl', '--disable', '--fail', '--silent', '--show-error',
                      '--proto', '=http,https', '--max-redirs', '0', '--connect-timeout', '5',
                      '--max-time', '15', '--range', f'0-{PROBE_BYTES - 1}',
                      '--max-filesize', str(PROBE_BYTES), '--output', str(body),
                      '--dump-header', str(headers), '--write-out', '%{http_code} %{time_total} %{time_starttransfer}',
                      url + filename], capture_output=True, text=True, timeout=17)
        if result.returncode == 28:
            raise _ProbeTimeout('bounded probe failed (28)')
        if result.returncode:
            raise ValueError(f'bounded probe failed ({result.returncode})')
        status, elapsed, *timing = result.stdout.split(maxsplit=2)
        if (status != '206' or not body.is_file() or body.stat().st_size != PROBE_BYTES
                or not re.search(rf'^content-range:\s*bytes 0-{PROBE_BYTES - 1}/{size}\s*$',
                                 headers.read_text(), re.I | re.M)):
            raise ValueError('probe range/size mismatch or redirect')
        seconds = float(elapsed)
        qualified = 0 < seconds <= 4
        elapsed_ms = ttfb_ms = None
        if 0 < seconds <= 15:
            elapsed_ms = round(seconds * 1000)
            # Only curl's decimal timing is informational. Never print the token
            # or use it to qualify the transfer or decide a retry.
            if timing and re.fullmatch(r'[0-9]{1,2}(?:\.[0-9]{1,6})?', timing[0]):
                first_byte = float(timing[0])
                if first_byte <= seconds:
                    ttfb_ms = round(first_byte * 1000)
        print(json.dumps({'probe': 'qualified-range', 'outcome': 'pass' if qualified else 'below-floor',
                          'elapsed_ms': elapsed_ms, 'ttfb_ms': ttfb_ms}), flush=True)
        if not qualified:
            raise ValueError('probe below 256 KiB/s qualification floor')
        return seconds


def select(urls, filename, size, directory, probe_fn=probe):
    # Fixed policy, not a speed contest: small ranges did not predict full
    # dependency throughput. Only use this source if the runner configured it.
    canonical = 'https://archive.ubuntu.com/ubuntu/'
    if canonical not in urls:
        raise RuntimeError('Configured HTTPS canonical archive missing; installation not attempted')
    try:
        try:
            elapsed = probe_fn(canonical, filename, size, directory)
        except _ProbeTimeout:
            # Retry only curl's transient timeout on this same configured URL.
            # Both attempts are covered by the existing process-group deadline.
            print(json.dumps({'mirror': canonical, 'probe': 'retry', 'attempt': 2,
                              'curlExit': 28}), flush=True)
            elapsed = probe_fn(canonical, filename, size, directory)
    except _ProbeTimeout as exc:
        raise _CanonicalTimeout('Canonical transfer qualification failed after two timeouts; no fallback or installation inside select') from exc
    except (ValueError, OSError, subprocess.TimeoutExpired) as exc:
        print(json.dumps({'mirror': canonical, 'probe': 'failed', 'reason': str(exc)}), flush=True)
        raise RuntimeError('Canonical transfer qualification failed; no fallback or installation') from exc
    print(json.dumps({'mirror': canonical, 'bytes': PROBE_BYTES, 'seconds': elapsed,
                      'qualification': 'partial transfer only, not complete installation evidence'}), flush=True)
    return canonical


def source_copy(etc, target, selected):
    # Fail closed on unfamiliar runner layouts rather than broad text rewrites.
    original = etc / 'sources.list'
    if original.exists() and any(l.strip() and not l.lstrip().startswith('#') for l in original.read_text().splitlines()):
        raise ValueError('expected deb822-only Ubuntu runner sources')
    parts = etc / 'sources.list.d'
    ubuntu = parts / 'ubuntu.sources'
    text = ubuntu.read_text()
    if MIRROR_URI not in text:
        raise ValueError('expected runner mirror URI')
    for block in re.split(r'\n\s*\n', text.strip()):
        active = '\n'.join(line for line in block.splitlines() if not line.lstrip().startswith('#'))
        if not active.strip():
            continue
        if (not re.search(r'^Signed-By: /usr/share/keyrings/ubuntu-archive-keyring\.gpg\s*$', active, re.M)
                or re.search(r'^(Trusted|Allow-Insecure|Allow-Weak|Allow-Downgrade-To-Insecure):', active, re.M | re.I)):
            raise ValueError('unexpected Ubuntu source authentication/layout')
    # Exact URI token replacement; suites, components and Signed-By unchanged.
    for line in text.splitlines():
        if MIRROR_URI in line and (not line.startswith('URIs: ') or line.split()[1:] != [MIRROR_URI]):
            raise ValueError('unsupported mirror URI placement')
    (target / 'sources.list').write_text('')
    copied = target / 'sources.list.d'
    copied.mkdir()
    for file in parts.iterdir():
        if file.suffix in ('.list', '.sources'):
            contents = file.read_text()
            if file != ubuntu and MIRROR_URI in contents:
                raise ValueError('unexpected additional mirror source')
            (copied / file.name).write_text(contents.replace(MIRROR_URI, selected) if file == ubuntu else contents)
    lists = target / 'lists'
    (lists / 'partial').mkdir(parents=True)
    target.chmod(0o755)
    return ['-o', f'Dir::Etc::sourcelist={target / "sources.list"}',
            '-o', f'Dir::Etc::sourceparts={copied}', '-o', f'Dir::State::lists={lists}']


def require(condition, message):
    if not condition:
        raise ValueError(message)


def snapshot_sources(root, destination, etc=Path('/etc/apt')):
    lists = root / "lists"
    archives = root / "archives"
    for p in (root, lists, archives, lists/"partial", archives/"partial"):
        p.mkdir(mode=0o755)
    original = etc / "sources.list"
    require(not original.exists() or not any(
        line.strip() and not line.lstrip().startswith("#")
        for line in original.read_text().splitlines()
    ), "unexpected legacy APT source")
    parts = etc / "sources.list.d"
    # Both plans use only this isolated, Ubuntu-keyring-bound configuration.
    # Do not admit the hosted image's unrelated third-party source files.
    text = (parts / "ubuntu.sources").read_text()
    suites = set()
    blocks = []
    for stanza in re.split(r"\n\s*\n", text.strip()):
        lines = [line for line in stanza.splitlines() if line.strip() and not line.lstrip().startswith("#")]
        if not lines:
            continue
        entries = [line.split(": ", 1) for line in lines]
        require(all(len(pair) == 2 for pair in entries), "unexpected APT header")
        fields = dict(entries)
        require(len(fields) == len(entries) and fields.get("Signed-By") == "/usr/share/keyrings/ubuntu-archive-keyring.gpg"
                and fields.get("Types") == "deb"
                and fields.get("URIs") in {MIRROR_URI, "http://security.ubuntu.com/ubuntu/",
                                           "https://security.ubuntu.com/ubuntu/"}
                and set(fields) <= {"Types","URIs","Suites","Components","Signed-By"},
                "unexpected hosted runner APT configuration")
        pockets = fields["Suites"].split()
        require(not (set(pockets) & suites) and len(set(pockets)) == len(pockets),
                "duplicate Ubuntu archive suite")
        require(fields["URIs"] == MIRROR_URI or pockets == ["noble-security"],
                "unexpected dedicated Ubuntu security suite")
        suites.update(pockets)
        if destination is not None:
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
            "-o","Acquire::AllowDowngradeToInsecureRepositories=false",
            "-o", "Acquire::Check-Valid-Until=true", "-o", "Acquire::Check-Date=true"]
    return opts


def command(args, collect=False):
    p = subprocess.run(args, check=True, capture_output=collect, text=True)
    return p.stdout if collect else ""


def planned_packages(out, expected_version):
    installed, removed = {}, []
    for line in out.splitlines():
        if line.startswith("Remv "):
            removed.append(line)
        if line.startswith("Inst "):
            m = re.fullmatch(r"Inst (\S+) (?:\[[^]]+\] )?\((\S+) .*\)(?: \[.*\])?",line)
            require(m, "unexpected simulated install row")
            name, row_version = m.groups()
            require(name not in installed, "duplicate planned package")
            installed[name] = row_version
    require(not removed and installed.get("ffmpeg") == expected_version,
            "expected exact FFmpeg and no package removals")
    return installed


def package_identities(packages, opts, apt=command):
    manifest = []
    # Fetch all planned identities from authenticated apt metadata.
    for n, v in sorted(packages.items()):
        text = apt(["apt-cache",*opts,"show","--no-all-versions",f"{n}={v}"],True)
        rows = set()
        for block in text.strip().split("\n\n"):
            fields = dict(line.split(": ",1) for line in block.splitlines() if ": " in line
                          and not line.startswith(" "))
            if fields.get("Package") == n.split(":")[0] and fields.get("Version") == v:
                vals = tuple(fields.get(k,"") for k in ("Architecture","Filename","Size","SHA256"))
                require(vals[0] in {"amd64","all"} and re.fullmatch(r"pool/(?:[A-Za-z0-9.+~_-]+/)+[A-Za-z0-9.+~_-]+\.deb", vals[1])
                        and re.fullmatch(r"[1-9][0-9]*", vals[2]) and re.fullmatch(r"[0-9a-f]{64}",vals[3]),
                        "missing authenticated package hash")
                rows.add(vals)
        require(len(rows)==1, "missing or inconsistent authenticated package metadata")
        manifest.append((n,v,*rows.pop()))
    return manifest


def install_snapshot(root, version, apt=command):
    # The workflow's fail-on-any-error APT update must already have succeeded.
    # Never accept older or changed bytes simply because a snapshot is signed.
    stamp = (datetime.now(timezone.utc) - timedelta(hours=2)).strftime("%Y%m%dT%H%M%SZ")
    uri = f"https://snapshot.ubuntu.com/ubuntu/{stamp}/"
    require(os.geteuid() == 0, "snapshot installation requires the CI runner")
    live = snapshot_sources(root / "live", None)
    opts = snapshot_sources(root / "snapshot", uri)
    for source in (live, opts):
        apt(["apt-get", *source, "update"])
    live_policy = apt(["apt-cache", *live, "policy", "ffmpeg"], True)
    policy = apt(["apt-cache", *opts, "policy", "ffmpeg"], True)
    candidate = r"(?m)^\s*Candidate: " + re.escape(version) + r"\s*$"
    require(re.search(candidate, live_policy) and re.search(candidate, policy)
            and re.search(r"(?m)^\s+\d+\s+" + re.escape(uri.rstrip("/")) +
                          r"/?\s+noble(?:-[a-z]+)?/[^\s]+\s", policy),
            "snapshot is not the approved source for the live FFmpeg version")
    names = []
    for sources in (live, opts):
        plan = apt(["apt-get", *sources, "--simulate", "install", f"ffmpeg={version}"], True)
        names.append(package_identities(planned_packages(plan, version), sources, apt))
    require(names[0] == names[1], "authenticated live and snapshot dependency identities differ")
    print(json.dumps({"snapshot": stamp, "matchedPackages": len(names[0]),
                      "closureSha256": hashlib.sha256(json.dumps(names[0]).encode()).hexdigest()}), flush=True)
    apt(["apt-get", *opts, "install", "--yes", "--no-remove", f"ffmpeg={version}"])


def main():
    run = subprocess.run
    def command(args, timeout=60):
        return run(args, check=True, text=True, capture_output=True, timeout=timeout).stdout
    urls = candidates(Path('/etc/apt/apt-mirrors.txt').read_text())
    policy = command(['apt-cache', 'policy', 'ffmpeg'])
    print(policy, flush=True)
    match = re.search(r'^\s*Candidate:\s*(\S+)$', policy, re.M)
    if not match:
        raise ValueError('no FFmpeg candidate')
    metadata = command(['apt-cache', 'show', '--no-all-versions', f'ffmpeg={match[1]}'])
    filename, size = package_metadata(metadata)
    print(command(['apt-get', '--simulate', 'install', '-y', 'ffmpeg']), flush=True)
    with tempfile.TemporaryDirectory(prefix='cutvoke-apt-') as temp:
        root = Path(temp)
        try:
            selected = select(urls, filename, size, root)
        except _CanonicalTimeout:
            print(json.dumps({'qualification': 'two canonical timeouts', 'route': 'authenticated snapshot parity'}),
                  flush=True)
            root.chmod(0o755)
            install_snapshot(root, match[1])
            return
        options = source_copy(Path('/etc/apt'), root, selected)
        options += ['-o', 'Acquire::Retries=1', '-o', 'Acquire::http::Timeout=30',
                    '-o', 'Acquire::https::Timeout=30', '-o', 'APT::Update::Error-Mode=any']
        print(json.dumps({'selected': selected, 'probePackage': filename,
                          'authentication': 'APT Release/Packages/deb validation, no overrides'}), flush=True)
        # Any signature, update, solver or install error stops; only probe timeouts can switch sources.
        # Only the workflow's process-group deadline terminates APT. An inner
        # direct-child timeout could orphan acquire/dpkg subprocesses.
        run(['apt-get', *options, 'update'], check=True)
        run(['apt-get', *options, 'install', '-y', 'ffmpeg'], check=True)


if __name__ == '__main__':
    main()
