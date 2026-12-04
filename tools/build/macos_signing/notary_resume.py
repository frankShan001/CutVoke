"""Persist before submit and resume from an immutable receipt without re-uploading."""
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from draft_contract import SHA256, matches, require
from notary_hold import HoldAsset, checked_download, retain, snapshot
from notarize_macos_staging import SUBMISSION_ID, require_accepted_submission
from prepare_macos_signing import digest


def keys(hold):
    return [HoldAsset(hold, name) for name in hold.names(hold.shipping.platform)]


def provenance(hold, prep):
    fields = {field: prep.get(field) for field in ("artifactId", "sourceArtifact", "portableSha256",
                                                  "root", "commit", "version", "platform", "runUrl")}
    identity = hold.shipping
    root = identity.filename.removesuffix(".zip")
    require((fields["root"], fields["commit"], fields["version"], fields["platform"])
            == (root, identity.commit, identity.version, identity.platform),
            "original package receipt has wrong candidate")
    require(type(fields["artifactId"]) is int and fields["artifactId"] > 0
            and matches("sha256:" + SHA256, fields["sourceArtifact"])
            and matches(SHA256, fields["portableSha256"])
            and matches(r"https://github\.com/frankShan001/CutVoke/actions/runs/[1-9][0-9]*", fields["runUrl"]),
            "invalid original package receipt")
    return fields


def store_json(transport, hold, path, data):
    with path.open("x", encoding="utf-8") as output:
        json.dump(data, output, sort_keys=True)
    return retain(transport, hold, path)


def restore_json(transport, hold, path, assets, *, download):
    metadata = assets.get(path.name)
    require(isinstance(metadata, dict), "holding receipt is missing")
    checksum = metadata.get("digest")
    require(matches("sha256:" + SHA256, checksum), "holding receipt checksum missing")
    checked_download(transport, hold, path, (metadata.get("id"), metadata.get("size"), checksum[7:]), download=download)
    value = json.loads(path.read_bytes())
    require(isinstance(value, dict), "invalid holding receipt")
    return value


def submit_persisted(transport, hold, submission, prep, *, download, submit):
    """Called under a serialized owner workflow, once per original run/attempt/platform."""
    submission = Path(submission)
    pending, prepared, submitted = keys(hold)
    original = provenance(hold, prep)
    require("pending-" + submission.name == pending.filename and submission.is_file()
            and not submission.is_symlink(), "wrong signed submission archive")
    remote = snapshot(transport, pending)
    require(not any(k.filename in remote for k in (pending, prepared, submitted)),
            "prior attempt exists; resume by receipt or Apple history instead of resubmitting")
    with TemporaryDirectory(dir=submission.parent, prefix=".notary-submit-") as tmp:
        local = Path(tmp)
        archive = local / pending.filename
        os.link(submission, archive)
        payload = retain(transport, hold, archive)
        record = {"schema": 1, "payload": list(payload), "source": original,
                  "submissionName": submission.name, "holdingDraft": hold.release_id,
                  "run": hold.run, "attempt": hold.attempt}
        prepared_asset = store_json(transport, hold, local / prepared.filename, record)
        # Test actual readability with the protected token before Apple's first upload.
        # Verifying metadata alone did not prove the draft was downloadable.
        confirmed = local / "readback"
        confirmed.mkdir()
        checked_download(transport, hold, confirmed / pending.filename, payload, download=download)
        checked_download(transport, hold, confirmed / prepared.filename, prepared_asset, download=download)
        require(digest(submission) == payload[2], "preserved signed payload changed before submission")
        # If submit raises or its response is lost, a later invocation must never submit here again.
        reply = submit(submission)
        request_id = reply.get("id") if isinstance(reply, dict) else None
        require(matches(SUBMISSION_ID, request_id),
                "Apple receipt is unconfirmed; inspect history without another submit")
        store_json(transport, hold, local / submitted.filename,
                   {**record, "requestId": request_id.lower()})
        return request_id.lower()


def restore_accepted(transport, hold, dest, prep, *, download, status, log, history=None):
    """Read only. Return the accepted ID and exact restored ZIP, or fail closed."""
    dest = Path(dest)
    pending, prepared, submitted = keys(hold)
    require(dest.name == pending.filename.removeprefix("pending-")
            and not dest.exists() and not dest.is_symlink(), "wrong or occupied continuation path")
    assets = snapshot(transport, pending)
    with TemporaryDirectory(dir=dest.parent, prefix=".notary-resume-") as tmp:
        local = Path(tmp)
        record = restore_json(transport, hold, local / prepared.filename, assets, download=download)
        expected = {"schema": 1, "source": provenance(hold, prep), "submissionName": dest.name,
                    "holdingDraft": hold.release_id, "run": hold.run, "attempt": hold.attempt}
        require(set(record) == set(expected) | {"payload"} and all(record[k] == v for k, v in expected.items()),
                "holding receipt belongs to a different candidate")
        payload = record["payload"]
        require(isinstance(payload, list) and len(payload) == 3 and type(payload[0]) is int and payload[0] > 0
                and type(payload[1]) is int and 0 < payload[1] < 2 * 1024**3 and matches(SHA256, payload[2]),
                "malformed signed ZIP receipt")
        if submitted.filename in assets:
            ack = restore_json(transport, hold, local / submitted.filename, assets, download=download)
            request_id = ack.get("requestId")
            require(matches(SUBMISSION_ID, request_id)
                    and set(ack) == set(record) | {"requestId"}
                    and all(ack[k] == val for k, val in record.items()), "Apple receipt differs from the prepared record")
        else:
            require(history is not None, "Apple receipt not recorded; verify history before continuing")
            reply = history()
            rows = reply.get("history") if isinstance(reply, dict) else None
            require(isinstance(rows, list) and len(rows) <= 100, "unexpected Apple history")
            found = [row for row in rows if isinstance(row, dict) and row.get("name") == dest.name]
            require(len(found) == 1 and matches(SUBMISSION_ID, found[0].get("id")),
                    "Apple history has no unique submission with this archive name")
            request_id = found[0]["id"]
        request_id = request_id.lower()
        current = status(request_id)
        require(isinstance(current, dict) and isinstance(current.get("id"), str)
                and current["id"].lower() == request_id.lower(), "Apple status returned another submission")
        require(current.get("status") == "Accepted", "Apple has not accepted this submission")
        require_accepted_submission(log(request_id), request_id, dest.name, payload[2])
        archived = local / pending.filename
        checked_download(transport, hold, archived, tuple(payload), download=download)
        os.link(archived, dest)
        return request_id
