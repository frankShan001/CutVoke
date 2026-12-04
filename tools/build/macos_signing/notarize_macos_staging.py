"""Notarize and privately repackage an already distribution-signed CutVoke app.

The runner must already hold a dedicated notarytool profile and the exact
validated stage. This command neither creates credentials nor publishes.
"""
from argparse import ArgumentParser
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic, sleep

from prepare_macos_signing import digest, require, safe_inner
from sign_staged_macos import signed_matches
import zipfile

XCRUN = "/usr/bin/xcrun"
DITTO = "/usr/bin/ditto"
CODESIGN = "/usr/bin/codesign"


def run(args, seconds, *, checked=True, capture=False):
    return subprocess.run(args,timeout=seconds,check=checked,capture_output=capture,text=True)


def signed(app, team):
    run([CODESIGN,"--verify","--deep","--strict",str(app)],180)
    p=run([CODESIGN,"--display","--verbose=4",str(app)],30,capture=True)
    require(signed_matches(p.stdout+p.stderr,team,True),"app lacks the pinned Developer ID signature")


SUBMISSION_ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
FINAL_STATUSES = {"Accepted", "Invalid", "Rejected"}


def service_json(result, phase):
    if result.returncode != 0:
        raise RuntimeError(f"Apple notarytool {phase} failed (exit {result.returncode})")
    try:
        body = json.loads(result.stdout)
    except (ValueError, TypeError):
        raise RuntimeError(f"Apple notarytool {phase} returned no readable JSON") from None
    if not isinstance(body, dict):
        raise RuntimeError(f"Apple notarytool {phase} returned an unexpected JSON shape")
    return body


def notary_call(args, seconds, phase):
    try:
        reply = run(args, seconds, checked=False, capture=True)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"Apple notarytool {phase} did not respond within {seconds}s") from None
    return service_json(reply, phase)


def record_status(checkpoint, submission, request_id, status):
    tmp = checkpoint.with_suffix(".tmp")
    tmp.write_text(json.dumps({"submissionName": submission.name, "id": request_id,
                               "status": status})+"\n", "utf8")
    tmp.replace(checkpoint)


def submit_and_poll(submission, profile, keychain, checkpoint, *, max_wait=2400, interval=30):
    auth = ["--keychain", str(keychain), "--keychain-profile", profile]
    command = [XCRUN, "notarytool"]
    # This name identifies the upload in Apple history even if the runner expires.
    # Do not publish the UUID, raw CLI output, credentials, or notary history.
    print(f"Submitting Apple notarization: {submission.name}", flush=True)
    response = notary_call(command+["submit", str(submission)]+auth+["--output-format", "json"],
                           1200, "submit")
    request_id = response.get("id")
    require(isinstance(request_id, str) and SUBMISSION_ID.fullmatch(request_id),
            "Apple notarytool submit returned no valid submission ID")
    record_status(checkpoint, submission, request_id, "Submitted")
    print("Apple upload confirmed; checking processing status", flush=True)
    deadline = monotonic()+max_wait
    previous = None
    consecutive_errors = 0
    while deadline-monotonic() >= 1:
        seconds = min(45, int(deadline-monotonic()))
        if seconds < 1:
            break
        try:
            status = notary_call(command+["info", request_id]+auth+["--output-format", "json"],
                                 seconds, "info")
        except RuntimeError as exc:
            consecutive_errors += 1
            print(str(exc), flush=True)
            if consecutive_errors >= 3:
                raise RuntimeError("Apple submission recorded; repeated status lookup failures") from None
        else:
            found = status.get("id")
            require(isinstance(found, str) and found.lower() == request_id.lower(),
                    "Apple status receipt does not match the uploaded submission")
            current = status.get("status")
            require(isinstance(current, str) and current in FINAL_STATUSES | {"In Progress"},
                    "Apple returned an unknown notarization status")
            consecutive_errors = 0
            if current != previous:
                record_status(checkpoint, submission, request_id, current)
                print(f"Apple notarization status: {current}", flush=True)
                previous = current
            if current in FINAL_STATUSES:
                return request_id, current
        remaining = deadline-monotonic()
        if remaining > 0:
            sleep(min(interval, remaining))
    raise RuntimeError("Apple submission recorded; acceptance not confirmed before the polling deadline")


def require_accepted_submission(log, request_id, submission_name, submission_sha256):
    """Bind Apple's acceptance to the exact ZIP sent, before stapling."""
    require(isinstance(log, dict) and log.get("status") == "Accepted",
            "Apple did not accept the signed Mac payload")
    found = log.get("jobId")
    require(isinstance(request_id, str) and SUBMISSION_ID.fullmatch(request_id)
            and isinstance(found, str) and found.lower() == request_id.lower(),
            "Apple notary log does not match the submission ID")
    require(log.get("archiveFilename") == submission_name,
            "Apple notary log does not match the archive name")
    found = log.get("sha256")
    require(isinstance(submission_sha256, str) and re.fullmatch(r"[a-f0-9]{64}", submission_sha256)
            and isinstance(found, str) and found.lower() == submission_sha256,
            "Apple notary log does not match the submitted archive checksum")
    require(not log.get("issues"), "Apple reported notarization findings; review notary-log before proceeding")


def notarize(staging, profile, keychain, team, out, *, max_wait=2400):
    require(sys.platform=="darwin","notarytool is macOS only")
    require(re.fullmatch(r"[A-Z0-9]{10}",team) and re.fullmatch(r"[A-Za-z0-9_.-]+",profile),
            "invalid Apple team or notary profile")
    require(keychain.is_file() and not keychain.is_symlink(), "missing isolated keychain")
    receipt=json.loads((staging/"receipt.json").read_bytes())
    name=receipt["root"]
    require(re.fullmatch(r"CutVoke-\d+\.\d+\.\d+-macos-(arm64|x64)",name),"invalid stage name")
    root=staging/name
    app=root/"CutVoke.app"
    require(app.is_dir() and not app.is_symlink(),"missing staged app")
    signed(app,team)
    out.mkdir(mode=0o700)
    with TemporaryDirectory(prefix="cutvoke-notary-") as temp:
        temp=Path(temp)
        run_id = os.environ.get("GITHUB_RUN_ID", "")
        attempt = os.environ.get("GITHUB_RUN_ATTEMPT", "")
        require(re.fullmatch(r"[0-9]{1,20}", run_id) and re.fullmatch(r"[0-9]{1,6}", attempt),
                "missing GitHub run identity for Apple submission")
        commit = receipt.get("commit")
        require(isinstance(commit, str) and re.fullmatch(r"[0-9a-f]{40}", commit),
                "missing verified commit for Apple submission")
        submission = temp/f"{name}-{commit[:12]}-{run_id}-{attempt}.zip"
        run([DITTO,"-c","-k","--sequesterRsrc","--keepParent",str(app),str(submission)],180)
        submission_sha256 = digest(submission)
        submission_id, status = submit_and_poll(
            submission, profile, keychain, out/"notary-state.json", max_wait=max_wait)
        log = notary_call([XCRUN,"notarytool","log",submission_id,"--keychain",str(keychain),
                           "--keychain-profile",profile],90,"log")
        # Store exact service JSON on the protected runner; never print or upload it.
        (out/"notary-log.json").write_text(json.dumps(log,indent=2)+"\n","utf8")
        require(status == "Accepted", "Apple did not accept the signed Mac payload")
        require_accepted_submission(log, submission_id, submission.name, submission_sha256)
        require(digest(submission) == submission_sha256, "submitted archive changed before stapling")
        finish_accepted(staging, receipt, submission_id, team, out, temp)


def install_restored_app(staging, receipt, archive, team):
    """Restore a verified Apple's submission into a fresh verified unsigned stage."""
    name = receipt["root"]
    require(re.fullmatch(r"CutVoke-\d+\.\d+\.\d+-macos-(arm64|x64)", name), "invalid stage name")
    root = staging / name
    original = root / "CutVoke.app"
    require(root.is_dir() and not root.is_symlink() and original.is_dir() and not original.is_symlink(),
            "missing fresh candidate bundle")
    with zipfile.ZipFile(archive) as z:
        safe_inner(z, "CutVoke.app", app_only=True)
    with TemporaryDirectory(dir=staging, prefix=".restored-app-") as work:
        unpacked = Path(work) / "unpacked"
        unpacked.mkdir(mode=0o700)
        run([DITTO, "-x", "-k", str(archive), str(unpacked)], 180)
        candidate = unpacked / "CutVoke.app"
        require(candidate.is_dir() and not candidate.is_symlink(), "missing restored app")
        signed(candidate, team)
        saved = Path(work) / "previous"
        original.rename(saved)
        try:
            candidate.rename(original)
        except OSError:
            saved.rename(original)
            raise


def finish_accepted(staging, receipt, submission_id, team, out, temp):
    """Staple and package only after the caller has verified Apple accepted the exact payload."""
    name = receipt["root"]
    root = staging / name
    app = root / "CutVoke.app"
    signed(app, team)
    run([XCRUN,"stapler","staple",str(app)],180)
    run([XCRUN,"stapler","validate",str(app)],180)
    signed(app,team)

    # Only the distribution root metadata is written after stapling.
    build=root/"build-info.json"
    info=json.loads(build.read_bytes())
    require(info["commit"]==receipt["commit"] and info["platform"]==receipt["platform"]
            and info["version"]==receipt["version"],"unexpected staged provenance")
    info.update({"signature":"Developer ID Application; notarized and stapled","signingTeamId":team,
                 "notarySubmissionId":submission_id,"unsignedPortableSha256":receipt["portableSha256"]})
    build.write_text(json.dumps(info,indent=2)+"\n","utf8")
    manifest=root/"file-manifest.json"
    hashes={p.relative_to(root).as_posix():digest(p)
            for p in sorted(root.rglob("*")) if p!=manifest and p.is_file()}
    manifest.write_text(json.dumps(hashes,indent=2)+"\n","utf8")
    zipped=temp/(name+".zip")
    run([DITTO,"-c","-k","--sequesterRsrc","--keepParent",str(root),str(zipped)],180)
    with zipfile.ZipFile(zipped) as z:
        safe_inner(z,name)
    clean=temp/"clean"
    clean.mkdir()
    run([DITTO,"-x","-k",str(zipped),str(clean)],180)
    shipped=clean/name/"CutVoke.app"
    signed(shipped,team)
    run([XCRUN,"stapler","validate",str(shipped)],180)
    run(["/usr/bin/syspolicy_check","distribution",str(shipped)],180)
    ship=out/zipped.name
    shutil.copyfile(zipped,ship)
    sha=digest(ship)
    require(sha==digest(zipped),"final copy digest mismatch")
    (out/"SHA256SUMS.txt").write_text(f"{sha}  {ship.name}\n","ascii")
    info.update({"bytes":ship.stat().st_size,"sha256":sha,"filename":ship.name,
                 "files":len(hashes)+1,"quarantinedFinderLaunchAccepted":False})
    (out/"download-info.json").write_text(json.dumps(info,indent=2)+"\n","utf8")


if __name__=="__main__":
    p=ArgumentParser(description=__doc__)
    p.add_argument("staging",type=Path)
    p.add_argument("profile")
    p.add_argument("keychain",type=Path)
    p.add_argument("team")
    p.add_argument("out",type=Path)
    p.add_argument("--wait-seconds", type=int, choices=(2400, 7200), default=2400,
                   help="Apple status polling budget; the release job waits longer than rehearsal")
    a=p.parse_args()
    notarize(a.staging,a.profile,a.keychain,a.team,a.out,max_wait=a.wait_seconds)

