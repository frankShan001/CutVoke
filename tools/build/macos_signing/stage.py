"""Stage one verified Mac archive on an existing bound release draft only."""

from argparse import ArgumentParser
from http.client import HTTPException, HTTPSConnection
import json
import os
import re
from urllib.parse import urlencode

from draft_contract import Identity, REPO, bind_draft, require, verify_archive, verify_uploaded


ROOT = f"/repos/{REPO}"
MAX_RESPONSE = 2**20


class UncertainUpload(RuntimeError):
    """No dependable POST response; re-read the bound draft without retrying."""


class GitHubDraftTransport:
    def __init__(self, token):
        require(isinstance(token, str) and re.fullmatch(r"[A-Za-z0-9_.-]+", token), "missing or invalid job token")
        self._token = token

    def _request(self, host, path, *, archive=None, size=None):
        # Fixed GitHub hosts, ordinary TLS checks, no redirects or broad token reuse.
        connection = HTTPSConnection(host, timeout=180)
        headers = {"Authorization": "Bearer " + self._token, "Accept": "application/vnd.github+json",
                   "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "CutVoke-signed-draft-staging"}
        try:
            if archive is not None:
                headers.update({"Content-Type": "application/zip", "Content-Length": str(size)})
                with archive.open("rb") as stream:
                    connection.request("POST", path, body=stream, headers=headers)
            else:
                connection.request("GET", path, headers=headers)
            response = connection.getresponse()
            status = response.status
            if status not in (200, 201):
                return status, None
            data = response.read(MAX_RESPONSE + 1)
            require(len(data) <= MAX_RESPONSE, "GitHub response exceeds metadata budget")
            payload = json.loads(data)
            require(isinstance(payload, dict), "GitHub returned an unexpected response format")
            return status, payload
        finally:
            connection.close()

    def assert_tag_absent(self, identity):
        status, _ = self._request("api.github.com", f"{ROOT}/git/ref/tags/{identity.tag}")
        require(status == 404, f"tag absence not confirmed (HTTP {status})")

    def release(self, identity):
        status, payload = self._request("api.github.com", f"{ROOT}/releases/{identity.release_id}")
        require(status == 200, f"bound release is not readable (HTTP {status})")
        return payload

    def upload(self, identity, archive, size):
        query = urlencode({"name": identity.filename})
        try:
            status, payload = self._request("uploads.github.com", f"{ROOT}/releases/{identity.release_id}/assets?{query}",
                                            archive=archive, size=size)
        except (HTTPException, OSError, ValueError) as error:
            raise UncertainUpload("GitHub upload response was lost or unreadable") from error
        if status >= 500 or status == 422:
            raise UncertainUpload(f"GitHub upload returned HTTP {status}")
        require(status == 201, f"upload was not confirmed (HTTP {status}); inspect the draft before retrying")
        return payload


def draft_snapshot(transport, identity):
    # A successful read of the draft with the same token rules out a blind
    # tag 404 from a wrong repository or entirely unauthenticated connection.
    draft = transport.release(identity)
    transport.assert_tag_absent(identity)
    bind_draft(identity, draft, verified_tag_absent=True)
    return draft


def matching_asset(draft, identity):
    asset = next((a for a in draft["assets"] if a["name"] == identity.filename), None)
    if asset and asset.get("state") == "starter" and type(asset.get("size")) is int and asset["size"] == 0:
        asset_id = asset.get("id")
        require(type(asset_id) is int and asset_id > 0, "incomplete asset has no valid ID")
        raise ValueError(f"Draft {identity.release_id} contains empty starter asset {asset_id} ({identity.filename}); "
                         "no asset was deleted or replaced")
    return asset


def stage(transport, identity, root):
    archive, size, digest = verify_archive(identity, root)
    draft = draft_snapshot(transport, identity)
    staged = matching_asset(draft, identity)
    if staged is None:
        try:
            staged = transport.upload(identity, archive, size)
        except UncertainUpload as error:
            # A lost response may nonetheless have written the correct asset.
            # Never repeat the POST; accept only a freshly re-read exact match.
            staged = matching_asset(draft_snapshot(transport, identity), identity)
            if staged is None:
                raise UncertainUpload(f"No matching asset visible in draft {identity.release_id} after {error}; "
                                      "original ZIP left untouched; no retry was attempted") from error
    verify_uploaded(identity, staged, size, digest)
    final = draft_snapshot(transport, identity)
    matches = [a for a in final["assets"] if a["name"] == identity.filename]
    require(len(matches) == 1 and matches[0].get("id") == staged["id"], "draft asset changed during staging")
    verify_uploaded(identity, matches[0], size, digest)
    return {"draft_id": identity.release_id, "asset_id": staged["id"], "commit": identity.commit,
            "version": identity.version, "platform": identity.platform, "bytes": size, "sha256": digest}


def main():
    p = ArgumentParser(description=__doc__)
    p.add_argument("--preflight-only", action="store_true")
    p.add_argument("release_id", type=int)
    p.add_argument("commit")
    p.add_argument("version")
    p.add_argument("platform")
    p.add_argument("team")
    p.add_argument("root")
    a = p.parse_args()
    require(os.environ.get("GITHUB_REPOSITORY") == REPO and os.environ.get("GITHUB_REF") == "refs/heads/main" and
            os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch" and
            os.environ.get("GITHUB_ACTOR") == os.environ.get("GITHUB_REPOSITORY_OWNER") == "frankShan001",
            "only the owner main dispatch may stage an archive")
    require(not any(os.environ.get(k) for k in ("MACOS_P12_BASE64", "MACOS_P12_PASSWORD", "MACOS_NOTARY_APPLE_ID",
                                                  "MACOS_NOTARY_APP_PASSWORD")),
            "staging must be isolated from the signing credentials")
    identity = Identity(a.release_id, a.commit, a.version, a.platform, a.team)
    require(os.environ.get("GITHUB_SHA") == identity.commit,
            "stage source must be the exact workflow dispatch commit")
    transport = GitHubDraftTransport(os.environ.get("GH_TOKEN"))
    if a.preflight_only:
        draft = draft_snapshot(transport, identity)
        require(matching_asset(draft, identity) is None, "the draft already has an archive for this architecture")
        return
    result = stage(transport, identity, a.root)
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
