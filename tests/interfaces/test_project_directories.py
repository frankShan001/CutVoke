"""Folder ownership through real HTTP streaming, Agent tools, and export queues."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
from http.server import ThreadingHTTPServer
from urllib.parse import urlencode
import time

import pytest
from PIL import Image

from cutvoke.editing.effect_modules import EffectModuleLibrary
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import HttpApi, build_handler
from cutvoke.interfaces.agent_tools import AgentTools
from cutvoke.rendering.render import RenderService
from cutvoke.storage.project_directory import DirectoryProjectStore, ProjectLibraryStore


@pytest.fixture
def folder_api(tmp_path):
    store = ProjectLibraryStore(str(tmp_path / "library.sqlite"))
    service = EditService(store=store)
    api = HttpApi(service, RenderService(), media_dir=str(tmp_path / "shared-media"))
    server = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(api))
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    yield api, server.server_address[1], store
    server.shutdown(); server.server_close(); thread.join(); api.close(); store.close()


def request(port, method, path, value=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    binary = isinstance(value, bytes)
    connection.request(method, path, body=value if binary else json.dumps(value) if value is not None else None,
        headers={"Content-Type": "application/octet-stream" if binary else "application/json"})
    response = connection.getresponse(); payload = response.read()
    result = json.loads(payload) if "application/json" in response.getheader("Content-Type", "") else payload
    connection.close()
    return response.status, result


@pytest.mark.parametrize("directory_path", [None, "", "project.cutvoke", "project-v2.sqlite"],
                         ids=["recent", "folder", "entry", "database"])
def test_format_inspection_keeps_live_db_handles_and_token(folder_api, tmp_path, monkeypatch, directory_path):
    _, port, store = folder_api
    created, _ = request(port, "POST", "/api/v1/projects", {"projectId": "recent"})
    assert created == 201
    root = store.directory("recent")
    route = "/api/v1/projects/recent/format/inspect" if directory_path is None else "/api/v1/project-directories/inspect"
    body = {} if directory_path is None else {"path": str(root / directory_path)}
    source = tmp_path / "fixture.png"
    Image.new("RGB", (16, 16), "blue").save(source)
    status, _ = request(port, "POST", "/api/v1/projects/recent/commands", {
        "type": "clip.insert", "expectedRevision": "0", "commandId": "one",
        "payload": {"sourcePath": str(source), "trackId": "v", "createTrackKind": "video",
                    "timelineStart": {"num": 0, "den": 1}, "timelineEnd": {"num": 1, "den": 1}},
    })
    assert status == 200
    # Keep the unmodified cold format reader in a different process; its raw
    # snapshot reads must never close a live DB descriptor in the HTTP server.
    expected = json.loads(subprocess.check_output([sys.executable, "-c",
        "import json,sys; from cutvoke.storage.project_format_migration import inspect_directory; "
        "print(json.dumps(inspect_directory(sys.argv[1])))", str(root)], timeout=15))
    read_bytes = Path.read_bytes

    def prohibit_raw_database(path):
        assert not (path.parent == root and path.name.startswith("project-v2.sqlite")), path
        return read_bytes(path)

    monkeypatch.setattr(Path, "read_bytes", prohibit_raw_database)
    assert request(port, "POST", route, body) == (200, expected)
    assert request(port, "POST", route, body) == (200, expected)
    assert store.db_revision("recent") == "1"


@pytest.mark.parametrize("warm", [True, False], ids=["active", "cold"])
def test_recent_format_token_does_not_block_other_projects(folder_api, monkeypatch, warm):
    from cutvoke.storage import project_format_migration

    _, port, store = folder_api
    for pid in ("recent", "other"):
        assert request(port, "POST", "/api/v1/projects", {"projectId": pid})[0] == 201
    if not warm:
        # Indexed on disk, but no currently-open directory connection.
        with store._directory_lock:
            store._directories.pop("recent").close()
    entered, release = threading.Event(), threading.Event()
    token = project_format_migration.database_token

    def blocked_token(connection, pid, database):
        if pid == "recent" and not entered.is_set():
            entered.set()
            assert release.wait(15), "test did not release the token computation"
        return token(connection, pid, database)

    def read_other_project():
        status, project = request(port, "GET", "/api/v1/projects/other")
        assert status == 200 and project["revision"] == "0"
        status, listing = request(port, "GET", "/api/v1/projects")
        assert status == 200 and {p["id"] for p in listing["projects"] if p["available"]} == {"recent", "other"}

    monkeypatch.setattr(project_format_migration, "database_token", blocked_token)
    with ThreadPoolExecutor(max_workers=2) as pool:
        inspect = pool.submit(request, port, "POST", "/api/v1/projects/recent/format/inspect", {})
        try:
            assert entered.wait(5), "the active project inspector did not reach token hashing"
            pool.submit(read_other_project).result(timeout=5)
            assert not inspect.done()
        finally:
            release.set()
        status, result = inspect.result(timeout=5)
        assert status == 200 and result["status"] == "current"


@pytest.mark.parametrize("replacement", ["manifest", "database-alias"])
def test_cold_recent_inspection_rejects_wrong_identity_before_snapshot(folder_api, tmp_path, monkeypatch, replacement):
    from cutvoke.storage import project_format_migration

    _, port, store = folder_api
    for pid in ("recent", "other"):
        assert request(port, "POST", "/api/v1/projects", {"projectId": pid})[0] == 201
    with store._directory_lock:
        store._directories.pop("recent").close()
    root = store.directory("recent")
    route = "/api/v1/projects/recent/format/inspect"
    if replacement == "manifest":
        entry = root / "project.cutvoke"
        manifest = json.loads(entry.read_text("utf-8"))
        entry.write_text(json.dumps({**manifest, "projectId": "other"}), "utf-8")
    else:
        database = root / "project-v2.sqlite"
        try:
            # Extra hardlinks to a cold, unrelated inode are not rejected.
            os.link(database, tmp_path / "unrelated.sqlite")
            linked = root / "linked.sqlite"
            os.link(store.directory("other") / "project-v2.sqlite", linked)
        except OSError:
            pytest.skip("filesystem does not support test hardlinks")
        status, result = request(port, "POST", route, {})
        assert status == 200 and result["projectId"] == "recent"
        linked.replace(database)

    def prohibit_raw_snapshot(_database):
        raise AssertionError("the mismatched recent directory must not open a raw snapshot")

    monkeypatch.setattr(project_format_migration, "readonly", prohibit_raw_snapshot)
    status, result = request(port, "POST", route, {})
    assert status == 409 and result["error"]["code"] == "PROJECT_CONVERSION_REQUIRED"


@pytest.fixture
def explicit_cold_copy(folder_api, tmp_path):
    _, port, store = folder_api
    assert request(port, "POST", "/api/v1/projects", {"projectId": "same", "name": "Active"})[0] == 201
    location = tmp_path / "distinct-copy"
    with closing(DirectoryProjectStore(location, create_id="same")) as directory:
        service = EditService(store=directory)
        try:
            service.create_project("same")
            assert service.rename_project("same", "Independent copy")
        finally:
            service.close()
    return port, store, location


def test_explicit_format_inspection_keeps_cold_copy_separate_with_same_id(explicit_cold_copy):
    port, store, location = explicit_cold_copy
    registered = store.directory("same")
    cached = store._directories["same"]
    status, result = request(port, "POST", "/api/v1/project-directories/inspect", {"path": str(location)})
    assert status == 200 and result["name"] == "Independent copy"
    assert result["directory"] == str(location)
    assert store.directory("same") == registered and store._directories["same"] is cached
    assert store.load("same").name == "Active"


def test_explicit_format_inspection_rejects_hardlink_to_live_database(explicit_cold_copy, monkeypatch):
    from cutvoke.storage import project_format_migration

    port, store, location = explicit_cold_copy
    registered = store.directory("same")
    cached = store._directories["same"]
    database = location / "project-v2.sqlite"
    database.unlink()
    try:
        os.link(registered / "project-v2.sqlite", database)
    except OSError:
        pytest.skip("filesystem does not support test hardlinks")

    def prohibit_raw_snapshot(_database):
        raise AssertionError("an alias of the live DB must not open a raw snapshot")

    monkeypatch.setattr(project_format_migration, "readonly", prohibit_raw_snapshot)
    status, result = request(port, "POST", "/api/v1/project-directories/inspect", {"path": str(location)})
    assert status == 409 and result["error"]["code"] == "PROJECT_CONVERSION_REQUIRED"
    status, result = request(port, "POST", "/api/v1/project-directories/open", {"path": str(location)})
    assert status == 409 and "Close CutVoke" in result["error"]["message"]
    assert store.directory("same") == registered and store._directories["same"] is cached


def test_explicit_format_inspection_rejects_changed_manifest_at_live_root(folder_api, monkeypatch):
    from cutvoke.storage import project_format_migration

    _, port, store = folder_api
    assert request(port, "POST", "/api/v1/projects", {"projectId": "active"})[0] == 201
    root = store.directory("active")
    entry = root / "project.cutvoke"
    manifest = json.loads(entry.read_text("utf-8"))
    entry.write_text(json.dumps({**manifest, "projectId": "different"}), "utf-8")

    def prohibit_raw_snapshot(_database):
        raise AssertionError("a changed live manifest must not open a raw snapshot")

    monkeypatch.setattr(project_format_migration, "readonly", prohibit_raw_snapshot)
    status, result = request(port, "POST", "/api/v1/project-directories/inspect", {"path": str(root)})
    assert status == 409 and result["error"]["code"] == "PROJECT_CONVERSION_REQUIRED"


def test_open_live_project_directory_keeps_existing_store_and_workers(folder_api, monkeypatch):
    from cutvoke.storage import project_format_migration

    api, port, store = folder_api
    assert request(port, "POST", "/api/v1/projects", {"projectId": "active"})[0] == 201
    route = "/api/v1/projects/active"
    assert request(port, "GET", route)[0] == 200
    root = store.directory("active")
    live_api = api._directory_apis["active"]
    live_store = live_api.service.store

    def prohibit(_database=None):
        raise AssertionError("opening the same live directory must not copy raw files or stop workers")

    with monkeypatch.context() as scoped:
        scoped.setattr(project_format_migration, "readonly", prohibit)
        scoped.setattr(live_api, "close", prohibit)
        scoped.setattr(live_store, "close", prohibit)
        for path in (root, root / "project.cutvoke", root / "project-v2.sqlite"):
            status, opened = request(port, "POST", "/api/v1/project-directories/open", {"path": str(path)})
            assert status == 200 and opened["projectId"] == "active" and opened["directory"] == str(root)
            assert api._directory_apis["active"] is live_api
            assert store._directories["active"] is live_store
        entry = root / "project.cutvoke"
        manifest = json.loads(entry.read_text("utf-8"))
        entry.write_text(json.dumps({**manifest, "projectId": "different"}), "utf-8")
        try:
            status, rejected = request(port, "POST", "/api/v1/project-directories/open", {"path": str(root)})
            assert status == 409 and rejected["error"]["code"] == "PROJECT_CONVERSION_REQUIRED"
            assert api._directory_apis["active"] is live_api
            assert store._directories["active"] is live_store
        finally:
            entry.write_text(json.dumps(manifest), "utf-8")
    assert request(port, "GET", route)[1]["revision"] == "0"


@pytest.mark.parametrize("conflict", ["sql-schema", "json-project-id"])
def test_open_live_directory_rejects_inconsistent_database_identity(folder_api, monkeypatch, conflict):
    from cutvoke.storage import project_format_migration

    api, port, store = folder_api
    assert request(port, "POST", "/api/v1/projects", {"projectId": "active"})[0] == 201
    assert request(port, "GET", "/api/v1/projects/active")[0] == 200
    active = api._directory_apis["active"]
    child = active.service.store
    with child._lock:
        row = child._conn.execute(
            "SELECT schema_version,project_json FROM projects WHERE project_id=?", ("active",),
        ).fetchone()
        if conflict == "sql-schema":
            version, document = "1", row[1]
        else:
            version, document = row[0], json.dumps({**json.loads(row[1]), "projectId": "different"})
        child._conn.execute("UPDATE projects SET schema_version=?,project_json=? WHERE project_id=?",
                            (version, document, "active"))

    def prohibit_raw_snapshot(_database):
        raise AssertionError("a corrupted live row must fail closed without a raw snapshot")

    monkeypatch.setattr(project_format_migration, "readonly", prohibit_raw_snapshot)
    status, result = request(port, "POST", "/api/v1/project-directories/open", {"path": str(store.directory("active"))})
    assert status == 409 and result["error"]["code"] == "PROJECT_CONVERSION_REQUIRED"
    assert api._directory_apis["active"] is active and store._directories["active"] is child


def test_open_project_directory_rejects_distinct_duplicate(explicit_cold_copy):
    port, store, location = explicit_cold_copy
    registered = store.directory("same")
    status, result = request(port, "POST", "/api/v1/project-directories/open", {"path": str(location)})
    assert status == 400 and "另一个副本" in result["error"]["message"]
    assert store.directory("same") == registered


def test_open_project_directory_accepts_cold_relocation(folder_api, tmp_path):
    _, port, store = folder_api
    assert request(port, "POST", "/api/v1/projects", {"projectId": "move"})[0] == 201
    original = store.directory("move")
    with store._directory_lock:
        store._directories.pop("move").close()
    moved = original.rename(tmp_path / "new-location")
    status, result = request(port, "POST", "/api/v1/project-directories/open", {"path": str(moved)})
    assert status == 200 and result["projectId"] == "move" and result["directory"] == str(moved)
    assert store.directory("move") == moved
    assert request(port, "GET", "/api/v1/projects/move")[1]["revision"] == "0"


def test_profile_recipe_applies_to_folder_projects_and_keeps_legacy_recipe_local(folder_api, tmp_path):
    api, port, store = folder_api

    def post(route, payload):
        status, result = request(port, "POST", "/api/v1/" + route, payload)
        assert status in (200, 201), result
        return result

    def project(pid):
        status, result = request(port, "GET", f"/api/v1/projects/{pid}")
        assert status == 200, result
        return result

    def title(pid):
        return project(pid)["sequence"]["tracks"][0]["clips"][0]

    def edit(pid, op, payload, command_id, *, dry_run=False):
        return post(f"projects/{pid}/commands", {"type": op, "payload": payload,
                    "commandId": command_id, "expectedRevision": project(pid)["revision"], "dryRun": dry_run})

    shared = {"motion": [{"param": "opacity", "at": 0, "value": .2},
                         {"param": "opacity", "at": .5, "value": 1}]}
    other = EffectModuleLibrary(tmp_path / "independent-author")
    authored = other.save(shared)
    archive = tmp_path / "settings.zip"
    other.export(authored["moduleId"], str(archive))
    installed = post("agent/effect_module_import", {"path": str(archive)})["moduleId"]
    assert installed == authored["moduleId"]
    assert post("agent/effect_module_list", {"moduleId": installed})["moduleId"] == installed
    for pid in ("one", "two"):
        post("projects", {"projectId": pid, "directory": str(tmp_path / pid), "width": 160, "height": 90})
        edit(pid, "clip.insert", {"clipId": "title", "trackId": "t", "createTrackKind": "text",
             "timelineStart": {"num": 0, "den": 1}, "timelineEnd": {"num": 2, "den": 1},
             "text": {"content": "Original " + pid}}, "title")
        before = project(pid)
        apply = {"clipId": "title", "moduleId": installed}
        assert edit(pid, "effectModule.apply", apply, "preview", dry_run=True)["valid"]
        assert project(pid) == before
        edit(pid, "effectModule.apply", apply, "apply")
        styled = title(pid)
        assert styled["effects"][0]["params"]["content"] == "Original " + pid
        assert [key["value"] for key in styled["keyframes"]["opacity"]] == [.2, 1]
        edit(pid, "history.undo", {}, "undo")
        assert project(pid)["sequence"] == before["sequence"]
        assert not (store.directory(pid) / "effect-modules").exists()

    # An older project-local module stays readable only in that project.
    prior = EffectModuleLibrary(store.directory("one") / "effect-modules")
    old_id = prior.save({"motion": [{"param": "opacity", "at": 0, "value": .6}]})["moduleId"]
    assert api.project_api("one").service.effect_modules.load(old_id)
    for library in (api.service.effect_modules, api.project_api("two").service.effect_modules):
        with pytest.raises(ValueError, match="unavailable"):
            library.load(old_id)
    assert not (api.service.effect_modules.root / (old_id + ".json")).exists()


def test_scoped_upload_list_stream_and_cache_are_isolated(folder_api, tmp_path):
    api, port, store = folder_api
    for pid in ("one", "two"):
        status, data = request(port, "POST", "/api/v1/projects", {"projectId": pid,
            "directory": str(tmp_path / pid), "width": 128, "height": 72, "fps": 24})
        assert status == 201, data
    raw = io.BytesIO(); Image.new("RGB", (128, 72), "blue").save(raw, format="PNG")
    status, asset = request(port, "POST", "/api/v1/assets?" + urlencode({"name": "source.png", "projectId": "one"}), raw.getvalue())
    assert status == 201, asset
    assert Path(asset["path"]).is_relative_to(tmp_path / "one" / "media")
    for pid in ("one", "two"):
        status, data = request(port, "GET", f"/api/v1/assets?projectId={pid}")
        assert status == 200, data
        assert (asset["assetId"] in {a["assetId"] for a in data["assets"]}) == (pid == "one")
        status, cache = request(port, "GET", f"/api/v1/preview-cache?projectId={pid}")
        assert status == 200 and Path(cache["directory"]).is_relative_to(tmp_path / pid / "cache"), cache
    status, data = request(port, "GET", f"/api/v1/assets/{asset['assetId']}/media?projectId=one")
    assert status == 200 and data == raw.getvalue()
    status, data = request(port, "GET", f"/api/v1/assets/{asset['assetId']}/media?projectId=two")
    assert status == 404, data
    for _ in range(3):
        status, data = request(port, "POST", "/api/v1/assets?name=bad.png&projectId=missing", raw.getvalue())
        assert status == 400 and data["error"]["code"] == "PROJECT_DIRECTORY_UNAVAILABLE", data


def test_agent_import_and_queued_export_stay_in_project(folder_api, tmp_path):
    api, port, store = folder_api
    api.service.create_project("one", width=128, height=72)
    source = tmp_path / "source.png"; Image.new("RGB", (128, 72), "red").save(source)
    tools = AgentTools(api)
    imported = tools.call("media_import", {"projectId": "one", "paths": [str(source)]})
    assert imported["ok"], imported
    status, _ = request(port, "POST", "/api/v1/projects/one/commands", {"type": "track.add", "commandId": "track", "expectedRevision": "0", "payload": {"trackId": "v", "kind": "video"}})
    assert status == 200
    status, result = request(port, "POST", "/api/v1/projects/one/commands", {"type": "clip.insert", "commandId": "clip", "expectedRevision": "1", "payload": {
        "trackId": "v", "sourcePath": str(source), "timelineStart": {"num": "0", "den": "1"}, "timelineEnd": {"num": "1", "den": "1"}}})
    assert status == 200, result
    source.unlink()
    info = tools.call("project_directory", {"projectId": "one"})
    assert info["directory"] == str(store.directory("one"))
    status, job = request(port, "POST", "/api/v1/projects/one/exports", {"outPath": "final.mp4", "expectedRevision": "2"})
    assert status == 202, job
    for _ in range(150):
        status, job = request(port, "GET", f"/api/v1/jobs/{job['jobId']}")
        if job["status"] in ("succeeded", "failed", "cancelled"):
            break
        time.sleep(.1)
    assert status == 200 and job["status"] == "succeeded", job
    assert Path(job["outPath"]).is_relative_to(store.directory("one") / "exports")
    assert Path(job["outPath"]).is_file()
    status, data = request(port, "POST", "/api/v1/projects/one/exports", {"outPath": str(tmp_path / "outside.mp4"), "expectedRevision": "2"})
    assert status == 400, data
