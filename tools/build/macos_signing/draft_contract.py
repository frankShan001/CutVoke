"""Offline identity checks before staging one exact signed Mac package."""
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
from uuid import UUID
from zipfile import ZipFile

REPO = "frankShan001/CutVoke"
SIGNED = "Developer ID Application; notarized and stapled"
PLATFORMS = ("macos-arm64", "macos-x64")
SHA256 = r"[0-9a-f]{64}"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


@dataclass(frozen=True)
class Identity:
    release_id: int
    commit: str
    version: str
    platform: str
    team: str

    def __post_init__(self):
        require(type(self.release_id) is int and self.release_id > 0, "invalid release ID")
        require(matches(r"[a-f0-9]{40}", self.commit), "invalid source commit")
        require(matches(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", self.version), "invalid release version")
        require(self.platform in PLATFORMS, "invalid macOS platform")
        require(matches(r"[A-Z0-9]{10}", self.team), "invalid signing team")

    @property
    def filename(self):
        return f"CutVoke-{self.version}-{self.platform}.zip"

    @property
    def tag(self):
        return f"v{self.version}"


def bind_draft(identity, release, *, verified_tag_absent):
    require(verified_tag_absent is True, "tag absence not established")
    require(type(release.get("id")) is int and release["id"] == identity.release_id and
            release.get("target_commitish") == identity.commit and
            release.get("tag_name") == identity.tag, "draft identity mismatch")
    require(release.get("draft") is True and release.get("prerelease") is True and
            "published_at" in release and release["published_at"] is None, "not an unpublished prerelease draft")
    assets = release.get("assets")
    require(isinstance(assets, list) and all(isinstance(a, dict) for a in assets), "missing draft asset inventory")
    names = [a.get("name") for a in assets]
    allow = {f"CutVoke-{identity.version}-{target}.zip" for target in PLATFORMS}
    require(all(isinstance(n, str) and n in allow for n in names) and len(names) == len(set(names)),
            "unexpected or duplicate draft assets")
    base = f"https://uploads.github.com/repos/{REPO}/releases/{identity.release_id}/assets"
    url = release.get("upload_url")
    require(isinstance(url, str) and url.casefold() == (base + "{?name,label}").casefold(), "untrusted draft asset endpoint")
    return base


def verify_archive(identity, root):
    root = Path(root)
    receipt, archive = root / "download-info.json", root / identity.filename
    for path in (receipt, archive):
        require(path.is_file() and not path.is_symlink(), "missing regular signer output")
    require(receipt.stat().st_size <= 65536, "oversized signing receipt")
    info = json.loads(receipt.read_bytes())
    require(isinstance(info, dict), "invalid signing receipt")
    fields = {"commit": identity.commit, "version": identity.version, "platform": identity.platform,
              "signingTeamId": identity.team, "signature": SIGNED}
    require(all(info.get(k) == v for k, v in fields.items()) and info.get("filename") == archive.name,
            "signing receipt identity mismatch")
    require(info.get("quarantinedFinderLaunchAccepted") is False, "unexpected acceptance assertion")
    require(matches(SHA256, info.get("unsignedPortableSha256")) and matches(SHA256, info.get("sha256")), "malformed hashes")
    submission = info.get("notarySubmissionId")
    require(matches(r"[a-fA-F0-9-]{36}", submission) and str(UUID(submission)) == submission.lower(), "invalid notary ID")
    size = archive.stat().st_size
    require(0 < size < 2 * 1024**3 and type(info.get("bytes")) is int and info["bytes"] == size, "archive size differs from receipt")
    digest = hashlib.sha256()
    with archive.open("rb") as stream:
        for block in iter(lambda: stream.read(2**20), b""):
            digest.update(block)
    require(digest.hexdigest() == info["sha256"], "archive digest differs from receipt")
    with ZipFile(archive) as bundle:
        members = [m for m in bundle.infolist() if m.filename == archive.stem + "/build-info.json"]
        require(len(members) == 1 and 0 < members[0].file_size <= 65536, "invalid embedded build metadata")
        with bundle.open(members[0]) as stream:
            embedded = json.loads(stream.read(65537))
    fields.update(notarySubmissionId=submission, unsignedPortableSha256=info["unsignedPortableSha256"])
    require(isinstance(embedded, dict) and all(embedded.get(k) == v for k, v in fields.items()), "embedded build identity mismatch")
    return archive, size, digest.hexdigest()


def verify_uploaded(identity, asset, size, digest):
    require(type(asset.get("id")) is int and asset["id"] > 0 and asset.get("name") == identity.filename, "wrong uploaded asset")
    require(asset.get("state") == "uploaded" and type(asset.get("size")) is int and asset["size"] == size and
            matches(SHA256, digest) and asset.get("digest") == "sha256:" + digest,
            "uploaded asset does not match the local archive")
