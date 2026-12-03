"""Bind and download a signed candidate without remote writes or publishing evidence."""
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "build" / "macos_signing"))
from acquire_staged_archive import acquire, select_asset  # noqa: E402
from draft_contract import Identity, REPO, SHA256, matches, require  # noqa: E402
from stage import GitHubDraftTransport, draft_snapshot  # noqa: E402


def main():
    env = os.environ
    actor = env.get("GITHUB_ACTOR")
    require(env.get("GITHUB_REPOSITORY") == REPO
            and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_EVENT_NAME") == "workflow_dispatch"
            and actor == env.get("GITHUB_REPOSITORY_OWNER") == env.get("GITHUB_TRIGGERING_ACTOR") == REPO.split("/")[0],
            "owner/main only")
    require(not any(env.get(key) for key in (
        "MACOS_P12_BASE64", "MACOS_P12_PASSWORD", "MACOS_NOTARY_APPLE_ID", "MACOS_NOTARY_APP_PASSWORD",
    )), "acceptance must run without Apple credentials")
    identity = Identity(int(env["EXPECTED_DRAFT"]), env["EXPECTED_SOURCE"], env["EXPECTED_VERSION"],
                        env["EXPECTED_TARGET"], env["EXPECTED_TEAM"])
    checksum = env["EXPECTED_DIGEST"]
    require(matches(SHA256, checksum), "invalid expected digest")
    transport = GitHubDraftTransport(env.get("GH_TOKEN"))
    asset = select_asset(draft_snapshot(transport, identity), identity)
    require(asset["digest"] == "sha256:" + checksum, "draft digest differs from the verified candidate")
    receipt = {"draft_id": identity.release_id, "asset_id": asset["id"], "commit": identity.commit,
               "version": identity.version, "platform": identity.platform, "bytes": asset["size"],
               "sha256": checksum}
    dest = Path(sys.argv[1])
    dest.mkdir(parents=True, exist_ok=False)
    assert acquire(transport, identity, dest / identity.filename, receipt) == checksum
    info = {**receipt, "filename": identity.filename, "signingTeamId": identity.team,
            "signature": "Developer ID Application; notarized and stapled"}
    (dest / "download-info.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
    print("Exact draft archive independently downloaded and checked; no app launch yet.")


if __name__ == "__main__":
    main()
