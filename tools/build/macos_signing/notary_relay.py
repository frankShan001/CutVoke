"""Owner-only entry points for preserving, submitting, and resuming a signed ZIP."""
from argparse import ArgumentParser
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from acquire_staged_archive import acquire, download_gh_asset
from draft_contract import Identity, REPO, matches, require
from notary_hold import Hold, snapshot
from notary_resume import keys, provenance, restore_accepted, submit_persisted
from notarize_macos_staging import DITTO, XCRUN, finish_accepted, install_restored_app, service_json, signed
from prepare_macos_signing import safe_inner
from stage import GitHubDraftTransport, draft_snapshot, stage


FLOW = ".github/workflows/"
SIGNING = "tools/build/macos_signing/"
ALLOWED_DIFF = {
    FLOW + "read-037-apple-notary.yml", FLOW + "macos-notary-relay.yml",
    FLOW + "macos-notary-relay-check.yml",
    *(SIGNING + name for name in (
        "notarize_macos_staging.py", "notary_relay.py", "notary_hold.py", "notary_resume.py",
        "prepare_macos_signing.py", "protected_sign_and_notarize.sh",
        "test_stage.py", "test_notary_hold.py", "test_notary_resume.py", "test_restored_app.py",
        "test_notary_relay.py",
    )),
}


def verify_dispatch(expected, *, env=os.environ, git=subprocess.check_output):
    require(matches(r"[a-f0-9]{40}", expected) and matches(r"[a-f0-9]{40}", env.get("GITHUB_SHA"))
            and env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_EVENT_NAME") == "workflow_dispatch"
            and env.get("GITHUB_ACTOR") == env.get("GITHUB_REPOSITORY_OWNER") == "frankShan001"
            and env.get("GITHUB_TRIGGERING_ACTOR") == "frankShan001",
            "only owner manual main dispatch may run the signing relay")
    head = git(["git", "rev-parse", "HEAD"]).strip().decode("ascii")
    require(head == env["GITHUB_SHA"], "wrong workflow checkout")
    git(["git", "merge-base", "--is-ancestor", expected, head])
    # No rename heuristic: the old and new names must both be considered.
    changes = git(["git", "diff", "--name-only", "--no-renames", "-z", expected, head]).split(b"\0")
    require(set(x.decode("utf8") for x in changes if x) <= ALLOWED_DIFF,
            "workflow source and candidate product source differ")


def make_hold(transport, identity, run, attempt):
    require(attempt == 1, "never rerun a signing submit; use a resume dispatch")
    draft_snapshot(transport, identity)
    # Temporary binding yields the exact tag; 0 is not an accepted hold ID.
    preliminary = Hold(identity, identity.release_id + 1, run, attempt)
    transport.assert_tag_absent(keys(preliminary)[0])
    # A POST could have succeeded without a response. Do not automatically retry.
    result = subprocess.run(["gh", "api", "--method", "POST", f"repos/{REPO}/releases", "--input", "-"],
                            input=json.dumps({"tag_name": preliminary.tag, "target_commitish": identity.commit,
                                              "name": "INTERNAL HOLD - DO NOT PUBLISH",
                                              "draft": True, "prerelease": True, "make_latest": "false",
                                              "body": "Private resumable Mac signing. Never publish this draft."}),
                            text=True, capture_output=True, timeout=60)
    require(result.returncode == 0, "holding draft creation unconfirmed; inspect drafts without retrying")
    hold = Hold(identity, json.loads(result.stdout)["id"], run, attempt)
    require(not snapshot(transport, keys(hold)[0]), "a new holding draft must be empty")
    return hold.release_id


@contextmanager
def apple_notary(team, workspace):
    apple_id = os.environ.pop("MACOS_NOTARY_APPLE_ID", None)
    password = os.environ.pop("MACOS_NOTARY_APP_PASSWORD", None)
    require(apple_id and password, "missing protected Apple notarization credentials")
    # Do not pass GH_TOKEN or signing material to Apple processes.
    environment = {k: v for k, v in os.environ.items()
                   if k not in {"GH_TOKEN", "GITHUB_TOKEN"} and not k.startswith("MACOS_P12_")}
    with TemporaryDirectory(dir=workspace, prefix=".notary-profile-") as folder:
        keychain = str(Path(folder) / "notary.keychain-db")
        profile = "cutvoke-relay"
        secret = secrets.token_hex(32)
        def command(args, seconds):
            return subprocess.run(args, env=environment, capture_output=True, text=True, timeout=seconds)
        def checked(args):
            require(command(args, 60).returncode == 0, "could not configure isolated Apple keychain")
        try:
            checked(["/usr/bin/security", "create-keychain", "-p", secret, keychain])
            checked(["/usr/bin/security", "unlock-keychain", "-p", secret, keychain])
            checked([XCRUN, "notarytool", "store-credentials", profile, "--apple-id", apple_id,
                     "--team-id", team, "--password", password, "--keychain", keychain])
            apple_id = password = secret = None

            def call(phase, *args):
                try:
                    return service_json(command([XCRUN, "notarytool", phase, *args, "--keychain", keychain,
                                                 "--keychain-profile", profile], 1200 if phase == "submit" else 90),
                                        phase)
                except subprocess.TimeoutExpired:
                    raise RuntimeError(f"Apple notarytool {phase} timed out") from None
            yield call
        finally:
            # Separate keychain, never added to the default or search list.
            command(["/usr/bin/security", "delete-keychain", keychain], 30)


def package_signed(stage_dir, receipt, hold):
    provenance(hold, receipt)
    app = stage_dir / receipt["root"] / "CutVoke.app"
    signed(app, hold.shipping.team)
    archive = stage_dir.parent / keys(hold)[0].filename.removeprefix("pending-")
    require(not archive.exists() and not archive.is_symlink(), "signed archive destination occupied")
    subprocess.run([DITTO, "-c", "-k", "--sequesterRsrc", "--keepParent", str(app), str(archive)],
                   check=True, timeout=180)
    with ZipFile(archive) as z:
        safe_inner(z, "CutVoke.app", app_only=True)
    return archive


def stage_accepted(transport, identity, root, stage_dir, receipt, submission, request_id):
    install_restored_app(stage_dir, receipt, submission, identity.team)
    out = root / "verified-notarized"
    out.mkdir(mode=0o700)
    with TemporaryDirectory(dir=root, prefix=".notary-package-") as temp:
        finish_accepted(stage_dir, receipt, request_id, identity.team, out, Path(temp))
    signer_receipt = stage(transport, identity, out)
    download = root / "private-acceptance"
    download.mkdir(mode=0o700)
    final_archive = download / identity.filename
    sha = acquire(transport, identity, final_archive, signer_receipt)
    unpacked = download / "unpacked"
    unpacked.mkdir(mode=0o700)
    subprocess.run([DITTO, "-x", "-k", str(final_archive), str(unpacked)], check=True, timeout=180)
    app = unpacked / receipt["root"] / "CutVoke.app"
    signed(app, identity.team)
    subprocess.run([XCRUN, "stapler", "validate", str(app)], check=True, timeout=180)
    subprocess.run(["/usr/bin/syspolicy_check", "distribution", str(app)], check=True, timeout=180)
    print(f"Private archive read back and checked: {sha}. Independent Finder launch still required.")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("reserve", "preflight", "pack", "submit", "resume"))
    a = parser.parse_args()
    env = os.environ
    require(not any(env.get(k) for k in ("MACOS_P12_PASSWORD", "MACOS_P12_BASE64")),
            "release relay must never receive the signing key")
    commit = env["RAW_COMMIT"]
    verify_dispatch(commit)
    identity = Identity(int(env["RAW_RELEASE_ID"]), commit, env["RAW_VERSION"],
                        env["TARGET"], env["EXPECTED_TEAM"])
    require(identity.team == env["MACOS_TEAM_ID"], "unexpected signing team")
    require(matches(r"[1-9][0-9]{0,17}", env.get("ORIGIN_RUN")) and
            matches(r"[1-9][0-9]{0,5}", env.get("ORIGIN_ATTEMPT")), "invalid original run")
    run, attempt = int(env["ORIGIN_RUN"]), int(env["ORIGIN_ATTEMPT"])
    if a.mode != "resume" and env.get("RELAY_MODE") == "submit":
        require((env["ORIGIN_RUN"], env["ORIGIN_ATTEMPT"]) ==
                (env["GITHUB_RUN_ID"], env["GITHUB_RUN_ATTEMPT"]) and attempt == 1,
                "initial signing is allowed only on the original attempt")
    if a.mode == "reserve":
        require(env.get("RELAY_MODE") == "submit", "must not create holding drafts during resume")
        print(make_hold(GitHubDraftTransport(env.get("GH_TOKEN")), identity, run, attempt))
        return
    require(sys.platform == "darwin" and os.uname().machine ==
            {"macos-x64": "x86_64", "macos-arm64": "arm64"}[identity.platform], "wrong Mac signing runner")
    hold = Hold(identity, int(env["HOLD_ID"]), run, attempt)
    stage_dir = Path(env["RUNNER_TEMP"]) / "sign-stage"
    if a.mode == "pack":
        require(env.get("RELAY_MODE") == "submit" and not env.get("GH_TOKEN")
                and not env.get("MACOS_NOTARY_APP_PASSWORD"), "packing must be isolated")
        package_signed(stage_dir, json.loads((stage_dir / "receipt.json").read_bytes()), hold)
        return
    transport = GitHubDraftTransport(env.get("GH_TOKEN"))
    draft_snapshot(transport, identity)
    snapshot(transport, keys(hold)[0])
    if a.mode == "preflight":
        return
    require(a.mode == env.get("RELAY_MODE"), "wrong relay phase")
    receipt = json.loads((stage_dir / "receipt.json").read_bytes())
    root = stage_dir.parent
    original = root / keys(hold)[0].filename.removeprefix("pending-")
    with apple_notary(identity.team, root) as apple:
        if a.mode == "submit":
            submit_persisted(transport, hold, original, receipt, download=download_gh_asset,
                             submit=lambda path: apple("submit", str(path), "--output-format", "json"))
            print("Signed ZIP preserved and Apple submission recorded. This run does not wait or publish.")
            return
        request_id = restore_accepted(transport, hold, original, receipt, download=download_gh_asset,
                                      status=lambda id_: apple("info", id_, "--output-format", "json"),
                                      log=lambda id_: apple("log", id_),
                                      history=lambda: apple("history", "--output-format", "json"))
    stage_accepted(transport, identity, root, stage_dir, receipt, original, request_id)


if __name__ == "__main__":
    main()
