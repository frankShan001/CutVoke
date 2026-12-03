"""Validate a private draft and immutable receipts for a pending Apple submission."""
from dataclasses import dataclass
from pathlib import Path

from draft_contract import Identity, REPO, SHA256, matches, require
from prepare_macos_signing import digest
from stage import UncertainUpload


@dataclass(frozen=True)
class Hold:
    shipping: Identity
    release_id: int
    run: int
    attempt: int

    def __post_init__(self):
        require(type(self.release_id) is int and self.release_id > 0
                and self.release_id != self.shipping.release_id, "holding draft must differ from shipping draft")
        for value in (self.run, self.attempt):
            require(type(value) is int and 0 < value < 10**20, "invalid original signing run identity")

    @property
    def tag(self):
        return f"cutvoke-notary-hold-v{self.shipping.version}-{self.shipping.commit[:12]}-{self.run}-{self.attempt}"

    def names(self, platform):
        require(platform in {"macos-x64", "macos-arm64"}, "invalid held platform")
        app = f"CutVoke-{self.shipping.version}-{platform}-{self.shipping.commit[:12]}-{self.run}-{self.attempt}.zip"
        # Distinct prefix prevents confusion with final shipping ZIPs.
        return (f"pending-{app}", f"prepared-{app}.json", f"submitted-{app}.json")


@dataclass(frozen=True)
class HoldAsset:
    hold: Hold
    filename: str

    @property
    def release_id(self):
        return self.hold.release_id

    @property
    def tag(self):
        return self.hold.tag


def snapshot(transport, key):
    release = transport.release(key)
    transport.assert_tag_absent(key)
    candidates = {n for p in ("macos-arm64", "macos-x64") for n in key.hold.names(p)}
    require(isinstance(release, dict) and type(release.get("id")) is int
            and release["id"] == key.release_id and release.get("tag_name") == key.tag
            and release.get("target_commitish") == key.hold.shipping.commit, "wrong holding draft")
    require(release.get("draft") is True and release.get("prerelease") is True
            and "published_at" in release and release["published_at"] is None
            and release.get("name") == "INTERNAL HOLD - DO NOT PUBLISH", "not a private holding draft")
    expected = f"https://uploads.github.com/repos/{REPO}/releases/{key.release_id}/assets"
    url = release.get("upload_url")
    require(isinstance(url, str) and url.casefold() == (expected + "{?name,label}").casefold(),
            "untrusted holding upload endpoint")
    assets = release.get("assets")
    require(isinstance(assets, list) and all(isinstance(a, dict) and isinstance(a.get("name"), str)
            and a["name"] in candidates for a in assets), "unexpected holding asset")
    mapping = {a["name"]: a for a in assets}
    require(len(mapping) == len(assets), "duplicate holding asset")
    return mapping


def check_asset(asset, filename, size, sha):
    require(isinstance(asset, dict) and type(asset.get("id")) is int and asset["id"] > 0
            and asset.get("state") == "uploaded" and asset.get("name") == filename
            and type(asset.get("size")) is int and asset["size"] == size
            and asset.get("digest") == "sha256:" + sha, "holding asset is incomplete or has different bytes")
    return asset["id"]


def retain(transport, hold, path):
    """POST one immutable asset at most once; verify its current visible metadata."""
    path = Path(path)
    require(path.name in hold.names(hold.shipping.platform), "not an asset for this architecture")
    require(path.is_file() and not path.is_symlink(), "missing regular holding file")
    key = HoldAsset(hold, path.name)
    size = path.stat().st_size
    limit = 65537 if path.suffix == ".json" else 2 * 1024**3
    require(0 < size < limit, "invalid holding size")
    sha = digest(path)
    existing = snapshot(transport, key).get(key.filename)
    if existing is None:
        try:
            existing = transport.upload(key, path, size)
        except UncertainUpload:
            # No automatic replay: the original POST could have succeeded.
            existing = snapshot(transport, key).get(key.filename)
            if existing is None:
                raise
    asset_id = check_asset(existing, key.filename, size, sha)
    current = snapshot(transport, key).get(key.filename)
    require(check_asset(current, key.filename, size, sha) == asset_id, "holding asset ID changed")
    require(path.stat().st_size == size and digest(path) == sha, "holding file changed during transfer")
    return asset_id, size, sha


def checked_download(transport, hold, path, expected, *, download):
    """Restore one exact A/B asset into an empty private workspace."""
    path = Path(path)
    require(path.name in hold.names(hold.shipping.platform)
            and not path.exists() and not path.is_symlink(), "wrong or occupied holding restore path")
    require(isinstance(expected, tuple) and len(expected) == 3, "missing expected holding receipt")
    asset_id, size, sha = expected
    limit = 65537 if path.suffix == ".json" else 2 * 1024**3
    require(type(asset_id) is int and asset_id > 0 and type(size) is int and 0 < size < limit
            and matches(SHA256, sha), "invalid holding receipt")
    key = HoldAsset(hold, path.name)
    require(check_asset(snapshot(transport, key).get(key.filename), key.filename, size, sha)
            == asset_id, "holding receipt identifies different asset")
    from tempfile import TemporaryDirectory
    import os
    with TemporaryDirectory(dir=path.parent, prefix=".notary-hold-") as tmp:
        fetched = Path(tmp) / path.name
        download(asset_id, fetched)
        require(fetched.is_file() and not fetched.is_symlink() and fetched.stat().st_size == size
                and digest(fetched) == sha, "holding download differs from recorded bytes")
        require(check_asset(snapshot(transport, key).get(key.filename), key.filename, size, sha)
                == asset_id, "holding asset ID changed during restore")
        os.link(fetched, path)
