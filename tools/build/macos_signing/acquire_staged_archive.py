"""Read back and authenticate one exact release-draft ZIP, with no remote writes."""

from argparse import ArgumentParser
import hashlib
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from draft_contract import Identity, REPO, SHA256, SIGNED, matches, require, verify_uploaded
from prepare_macos_signing import safe_inner, small
from stage import GitHubDraftTransport, draft_snapshot


def select_asset(draft, identity):
    matches_name = [asset for asset in draft["assets"] if asset["name"] == identity.filename]
    require(len(matches_name) == 1, "expected exactly one candidate asset on the bound draft")
    asset = matches_name[0]
    size, checksum = asset.get("size"), asset.get("digest")
    require(type(size) is int and 0 < size < 2 * 1024**3 and matches("sha256:" + SHA256, checksum),
            "draft archive has no valid size or SHA-256")
    verify_uploaded(identity, asset, size, checksum[7:])
    return asset


def download_gh_asset(asset_id, path):
    require(type(asset_id) is int and asset_id > 0, "invalid draft asset ID")
    # A well-formed fixed API request only; never take a URL from asset metadata.
    # GitHub CLI follows the documented binary response / signed asset redirect.
    with path.open("xb") as stream:
        subprocess.run(["gh", "api", "--method", "GET", f"repos/{REPO}/releases/assets/{asset_id}",
                        "-H", "Accept: application/octet-stream"], stdout=stream, check=True, timeout=600)


def check_payload(path, identity, asset):
    require(path.stat().st_size == asset["size"], "draft download length mismatch")
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(2**20), b""):
            checksum.update(block)
    require("sha256:" + checksum.hexdigest() == asset["digest"], "draft download SHA-256 mismatch")
    root = Path(identity.filename).stem
    with ZipFile(path) as archive:
        safe_inner(archive, root)
        info = json.loads(small(archive, root + "/build-info.json"))
    expected = {"commit": identity.commit, "version": identity.version, "platform": identity.platform,
                "signingTeamId": identity.team, "signature": SIGNED}
    require(isinstance(info, dict) and all(info.get(k) == v for k, v in expected.items()),
            "embedded draft archive claims do not match exact candidate")
    return checksum.hexdigest()


def require_signer_receipt(identity, receipt):
    keys = {"draft_id", "asset_id", "commit", "version", "platform", "bytes", "sha256"}
    require(isinstance(receipt, dict) and set(receipt) == keys, "missing or incomplete signer receipt")
    require(type(receipt["draft_id"]) is int and receipt["draft_id"] == identity.release_id and
            type(receipt["asset_id"]) is int and receipt["asset_id"] > 0 and
            type(receipt["bytes"]) is int and 0 < receipt["bytes"] < 2 * 1024**3 and matches(SHA256, receipt["sha256"]),
            "invalid signer receipt identity, size or hash")
    require(receipt["commit"] == identity.commit and receipt["version"] == identity.version and
            receipt["platform"] == identity.platform, "signer receipt belongs to a different candidate")


def require_receipt_match(asset, receipt):
    require(asset["id"] == receipt["asset_id"] and asset["size"] == receipt["bytes"] and
            asset["digest"] == "sha256:" + receipt["sha256"], "draft asset differs from the signer receipt")


def acquire(transport, identity, destination, receipt, *, download=download_gh_asset):
    dest = Path(destination)
    require(dest.name == identity.filename and not dest.exists() and not dest.is_symlink(), "refusing wrong or occupied local path")
    require_signer_receipt(identity, receipt)
    asset = select_asset(draft_snapshot(transport, identity), identity)
    require_receipt_match(asset, receipt)
    with TemporaryDirectory(dir=dest.parent, prefix="cutvoke-draft-") as folder:
        temporary = Path(folder) / identity.filename
        download(asset["id"], temporary)
        sha = check_payload(temporary, identity, asset)
        current = select_asset(draft_snapshot(transport, identity), identity)
        require(current["id"] == asset["id"], "draft asset ID changed during download")
        require_receipt_match(current, receipt)
        verify_uploaded(identity, current, asset["size"], sha)
        os.link(temporary, dest)  # Same filesystem; atomic, never replaces a local file.
    return sha


def main():
    cli = ArgumentParser(description=__doc__)
    cli.add_argument("--preflight-only", action="store_true")
    cli.add_argument("release_id", type=int)
    cli.add_argument("commit")
    cli.add_argument("version")
    cli.add_argument("platform")
    cli.add_argument("team")
    cli.add_argument("destination")
    a = cli.parse_args()
    require(os.environ.get("GITHUB_REPOSITORY") == REPO and os.environ.get("GITHUB_REF") == "refs/heads/main" and
            os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch" and
            os.environ.get("GITHUB_ACTOR") == os.environ.get("GITHUB_REPOSITORY_OWNER") == "frankShan001" and
            os.environ.get("GITHUB_SHA") == a.commit, "wrong candidate signing dispatch")
    require(not any(os.environ.get(k) for k in ("MACOS_P12_BASE64", "MACOS_P12_PASSWORD", "MACOS_NOTARY_APPLE_ID",
                                                  "MACOS_NOTARY_APP_PASSWORD")),
            "draft acquisition must be independent of signing credentials")
    transport = GitHubDraftTransport(os.environ.get("GH_TOKEN"))
    identity = Identity(a.release_id, a.commit, a.version, a.platform, a.team)
    if a.preflight_only:
        draft_snapshot(transport, identity)
        print("Read-only job token can access the bound unpublished draft metadata; asset bytes are not yet tested")
        return
    try:
        receipt = json.loads(os.environ.get("STAGED_RECEIPT", ""))
    except ValueError as error:
        raise ValueError("missing or unreadable signer job receipt") from error
    sha = acquire(transport, identity, a.destination, receipt)
    print(f"Verified draft bytes SHA-256: {sha}; app launch has not been tested")


if __name__ == "__main__":
    main()
