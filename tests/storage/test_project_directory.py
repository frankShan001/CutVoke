from pathlib import Path
import json
import shutil
from contextlib import closing

import pytest

from cutvoke.domain.model import Project
from cutvoke.editing.service import EditService
from cutvoke.domain.protocol import Command
from cutvoke.storage.project_directory import ProjectLibraryStore, DirectoryProjectStore, ENTRY
from cutvoke.storage.store import ProjectStore
from cutvoke.storage.project_directory_migration import plan_migration, migrate_project, rollback_migration
from cutvoke.storage.store import RevisionConflict
from cutvoke.storage.project_format import ProjectFormatError
from cutvoke.storage.project_format_migration import inspect_database, convert_copy


def project_with_media(pid, source):
    return Project.from_dict({"schemaVersion": "2", "projectId": pid, "revision": "0",
        "sequence": {"id": "s", "width": 128, "height": 72, "fps": {"num": "24", "den": "1"},
            "tracks": [{"id": "v", "kind": "video", "clips": [{"id": "c",
                "assetRef": {"assetId": "test-source", "sourcePath": str(source)},
                "timelineStart": {"num": "0", "den": "1"},
                "timelineEnd": {"num": "1", "den": "1"},
                "sourceStart": {"num": "0", "den": "1"}}]}]}})


def test_new_projects_are_independent_and_survive_a_move(tmp_path):
    source = tmp_path / "source.png"
    from PIL import Image
    Image.new("RGB", (128, 72), "blue").save(source)
    library = ProjectLibraryStore(str(tmp_path / "library.sqlite"))
    one = project_with_media("one", source)
    two = project_with_media("two", source)
    library.commit(one)
    library.commit(two)
    first = library.directory("one")
    second = library.directory("two")
    assert first != second
    assert Path(one.sequence.tracks[0].clips[0].asset_ref.source_path).is_relative_to(first / "media")
    assert Path(two.sequence.tracks[0].clips[0].asset_ref.source_path).is_relative_to(second / "media")
    assert (first / ENTRY).is_file()
    assert len(list((first / "media").iterdir())) == 1
    service = EditService(store=library)
    service.execute(Command(type="track.add", project_id="one", expected_revision="0", payload={"kind": "audio"}))
    assert library.peek_history("one", 0) is not None
    revision = library.load("one").revision
    service.close()
    library.close()
    moved = tmp_path / "another disk" / "我的工程"
    moved.parent.mkdir()
    shutil.move(str(first), moved)
    source.unlink()
    reopened = DirectoryProjectStore(moved)
    loaded = reopened.load("one")
    assert loaded.revision == revision
    asset = Path(loaded.sequence.tracks[0].clips[0].asset_ref.source_path)
    assert asset.is_relative_to(moved / "media") and asset.is_file()
    service = EditService(store=reopened)
    service.execute(Command(type="history.undo", project_id="one", expected_revision=revision, payload={}))
    restored = reopened.load("one")
    assert len(restored.sequence.tracks) == 1
    assert Path(restored.sequence.tracks[0].clips[0].asset_ref.source_path).is_file()
    service.close()
    reopened.close()


def test_legacy_catalogue_requires_conversion_and_new_directory_is_indexed(tmp_path):
    db = tmp_path / "library.sqlite"
    legacy = ProjectStore(str(db))
    service = EditService(store=legacy)
    service.create_project("old")
    service.close()
    legacy.close()
    library = ProjectLibraryStore(str(db))
    with pytest.raises(ProjectFormatError, match="CONVERSION_REQUIRED"):
        library.load("old")
    service = EditService(store=library)
    service.create_project("new")
    assert library.directory("old") is None
    assert library.directory("new") is not None
    assert {p["storageKind"] for p in library.list_projects()} == {"legacy", "directory"}
    service.close()
    library.close()


def test_missing_media_and_external_export_are_rejected(tmp_path):
    store = DirectoryProjectStore(tmp_path / "project", create_id="one")
    with pytest.raises(ValueError, match="素材缺失"):
        store.commit(project_with_media("one", tmp_path / "missing.mp4"))
    assert store.load("one") is None
    with pytest.raises(ValueError, match="exports"):
        store.export_path(str(tmp_path / "outside.mp4"))
    assert Path(store.export_path("final.mp4")) == store.root / "exports" / "final.mp4"
    store.close()


def legacy_library(tmp_path):
    from PIL import Image
    source = tmp_path / "original.png"
    Image.new("RGB", (128, 72), "red").save(source)
    database = tmp_path / "legacy.sqlite"
    store = ProjectStore(str(database))
    store.save(project_with_media("old", source))
    service = EditService(store=store)
    service.execute(Command(type="track.add", project_id="old", expected_revision="0", payload={"kind": "audio"}))
    service.close(); store.close()
    # A frozen legacy snapshot fixture, not implicit conversion by a new API.
    import sqlite3
    with closing(sqlite3.connect(database)) as conn:
        conn.execute("UPDATE projects SET schema_version='1'")
        for table,column in [('projects','project_json'),('history','snapshot_json')]:
            for rowid,raw in conn.execute(f'SELECT rowid,{column} FROM {table}').fetchall():
                data=json.loads(raw.replace('signed-local','local'));data['schemaVersion']='1'
                conn.execute(f'UPDATE {table} SET {column}=? WHERE rowid=?',(json.dumps(data),rowid))
        conn.commit()
    return ProjectLibraryStore(str(database)), source


def convert(library, destination=None, token=None):
    source=library.legacy_source or library.path
    plan=inspect_database(source,'old')
    result=convert_copy(source,'old',token or plan['token'],destination or library.projects_root/'copy',shared=library)
    library.open_directory(result['directory'])
    return result



def test_conversion_keeps_history_and_refuses_destructive_rollback(tmp_path):
    library, source = legacy_library(tmp_path)
    original=Path(library.legacy_source).read_bytes()
    result=convert(library,tmp_path/'我的工程');pid=result['projectId']
    root=Path(result['directory']);child=library._target(pid)
    assert source.is_file() and Path(library.legacy_source).read_bytes()==original
    assert library.directory('old') is None and pid!='old'
    assert child.load(pid).revision=='1'
    assert child.get_asset('test-source')['path'].startswith(str(root/'media'))
    assert str(source) not in str(library.peek_history(pid,0))
    with pytest.raises(ProjectFormatError): rollback_migration(library,pid)
    assert (root/ENTRY).is_file() and source.is_file()
    with ProjectStore(library.legacy_source) as old:
        assert old.load('old').sequence.tracks[0].clips[0].asset_ref.source_path==str(source)
    library.close()


def test_migrated_folder_moves_without_original_library_and_can_undo_and_render(tmp_path):
    from cutvoke.rendering.render import RenderService
    import subprocess
    library, source = legacy_library(tmp_path)
    result = convert(library)
    pid=result["projectId"]
    original_root = Path(result["directory"])
    library.close(); source.unlink()
    moved = tmp_path / "moved-project"
    shutil.move(str(original_root), moved)
    independent = DirectoryProjectStore(moved)
    service = EditService(store=independent)
    service.execute(Command(type="history.undo", project_id=pid, expected_revision="1", payload={}))
    project = independent.load(pid)
    assert len(project.sequence.tracks) == 1
    output = independent.export_path("portable.mp4")
    RenderService().render(project, output)
    subprocess.run(["ffmpeg", "-v", "error", "-i", output, "-f", "null", "-"], check=True, capture_output=True)
    assert Path(output).is_relative_to(moved / "exports") and Path(output).stat().st_size > 100
    service.close(); independent.close()


def test_stale_migration_and_edited_rollback_are_rejected(tmp_path):
    library, source=legacy_library(tmp_path)
    plan=inspect_database(library.legacy_source,'old')
    source.write_bytes(source.read_bytes()+b'change')
    with pytest.raises(ProjectFormatError,match='changed'):
        convert(library,token=plan['token'])
    result=convert(library);pid=result['projectId']
    service=EditService(store=library)
    service.execute(Command(type='track.add',project_id=pid,expected_revision='1',payload={'kind':'audio'}))
    with pytest.raises(ProjectFormatError):rollback_migration(library,pid)
    assert library.load(pid).revision=='2' and library.directory('old') is None
    service.close();library.close()


def test_offline_directory_never_falls_back_to_old_snapshot(tmp_path):
    library, _ = legacy_library(tmp_path)
    result = convert(library)
    pid=result["projectId"]
    database = library.path
    library.close()
    moved = tmp_path / "relocated"
    shutil.move(result["directory"], moved)
    library = ProjectLibraryStore(database)
    assert next(p for p in library.list_projects() if p["id"]==pid)["available"] is False
    with pytest.raises(ValueError, match="离线或已移动"):
        library.load(pid)
    library.open_directory(moved / ENTRY)
    assert library.load(pid).revision == "1" and next(p for p in library.list_projects() if p["id"]==pid)["available"]
    library.close()


def test_list_projects_does_not_raw_read_a_live_database(tmp_path, monkeypatch):
    with closing(ProjectLibraryStore(tmp_path / "library.sqlite")) as library:
        service = EditService(store=library)
        try:
            service.create_project("open")
            root = library.directory("open")
            db_files = {"project-v2.sqlite", "project-v2.sqlite-wal", "project-v2.sqlite-journal"}
            read_bytes = Path.read_bytes

            def prohibit_raw_snapshot(path):
                assert not (path.parent == root and path.name in db_files), "read via the live SQLite store"
                return read_bytes(path)

            monkeypatch.setattr(Path, "read_bytes", prohibit_raw_snapshot)
            initial, = library.list_projects()
            assert initial["available"] and initial["revision"] == "0"
            service.execute(Command(type="track.add", project_id="open", expected_revision="0",
                                    payload={"kind": "audio"}))
            assert library.list_projects()[0]["revision"] == "1"

            entry = root / ENTRY
            manifest = json.loads(entry.read_text("utf-8"))
            entry.write_text(json.dumps({**manifest, "projectId": "different"}), "utf-8")
            assert not library.list_projects()[0]["available"]
            entry.write_text(json.dumps(manifest), "utf-8")
            assert library.list_projects()[0]["available"]
        finally:
            service.close()


def test_list_projects_detects_replaced_open_database(tmp_path):
    with closing(ProjectLibraryStore(tmp_path / "library.sqlite")) as library:
        service = EditService(store=library)
        try:
            service.create_project("open")
            database = Path(library._target("open").path)
            replacement = database.with_suffix(".replacement")
            library._target("open").backup_to(str(replacement))
            try:
                replacement.replace(database)
            except PermissionError:
                pytest.skip("platform does not allow replacing an open SQLite file")
            assert not library.list_projects()[0]["available"]
        finally:
            service.close()


def test_failed_copy_never_switches_and_blocks_opening_partial_folder(tmp_path,monkeypatch):
    library,_=legacy_library(tmp_path)
    original=Path(library.legacy_source).read_bytes()
    def fail(*args,**kwargs):raise OSError('disk full')
    monkeypatch.setattr(DirectoryProjectStore,'collect_file',fail)
    with pytest.raises(OSError,match='disk full'):convert(library)
    assert library.directory('old') is None
    with pytest.raises(ProjectFormatError):library.open_directory(library.projects_root/'copy')
    assert Path(library.legacy_source).read_bytes()==original
    with pytest.raises(ProjectFormatError):library.load('old')
    library.close()


def test_whole_library_move_relocates_internal_folders_and_preserves_external_ones(tmp_path):
    from cutvoke.storage.storage_migration import migrate_library
    from PIL import Image
    base = tmp_path / "library"; base.mkdir()
    source = tmp_path / "source.png"; Image.new("RGB", (128, 72), "green").save(source)
    library = ProjectLibraryStore(str(base / "library.sqlite"))
    library.commit(project_with_media("internal", source))
    external = tmp_path / "custom-project"
    library.create_in_directory(project_with_media("external", source), str(external))
    previous = library.directory("internal")
    library.close()
    moved = tmp_path / "new-library"
    new_database = migrate_library(str(base / "library.sqlite"), str(moved))
    base.rename(tmp_path / "old-library-backup")
    library = ProjectLibraryStore(new_database)
    assert library.directory("internal") == moved / previous.relative_to(base)
    assert library.directory("external") == external
    project = library.load("internal")
    assert Path(project.sequence.tracks[0].clips[0].asset_ref.source_path).is_file()
    assert str(base) not in project.sequence.tracks[0].clips[0].asset_ref.source_path
    assert library.load("external").project_id == "external"
    library.close()


def test_conflicting_commit_does_not_change_asset_ledger(tmp_path):
    from PIL import Image
    first = tmp_path / "first.png"; Image.new("RGB", (128, 72), "green").save(first)
    second = tmp_path / "second.png"; Image.new("RGB", (128, 72), "red").save(second)
    store = DirectoryProjectStore(tmp_path / "project", create_id="one")
    store.commit(project_with_media("one", first))
    original_asset = store.get_asset("test-source")
    project = project_with_media("one", second)
    project.revision = "2"
    with pytest.raises(RevisionConflict):
        store.commit(project, expected_prev_revision="1")
    assert store.get_asset("test-source") == original_asset
    assert store.load("one").revision == "0"
    store.close()


def test_source_path_only_insert_gets_a_persistent_project_asset_identity(tmp_path):
    from PIL import Image
    import hashlib
    source = tmp_path / '原始素材.png'
    Image.new('RGB', (128, 72), 'blue').save(source)
    raw = source.read_bytes()
    store = DirectoryProjectStore(tmp_path / 'project', create_id='one')
    try:
        project = project_with_media('one', source)
        project.sequence.tracks[0].clips[0].asset_ref.asset_id = ''
        store.commit(project)
        identity = 'asset_' + hashlib.sha256(raw).hexdigest()
        reference = store.load('one').sequence.tracks[0].clips[0].asset_ref
        assert reference.asset_id == identity
        assert project.sequence.tracks[0].clips[0].asset_ref.asset_id == identity
        asset = store.get_asset(identity)
        assert asset['name'] == source.name
        assert Path(asset['path']).read_bytes() == raw
        assert Path(asset['path']).is_relative_to(store.root / 'media')
        source.unlink()
        service = EditService(store=store)
        service.execute(Command(type='track.add', project_id='one', expected_revision='0', payload={'kind':'audio'}))
        service.execute(Command(type='history.undo', project_id='one', expected_revision='1', payload={}))
        assert store.load('one').sequence.tracks[0].clips[0].asset_ref.asset_id == identity
        assert store.get_asset(identity)['name'] == '原始素材.png'
    finally:
        store.close()


def test_path_only_migration_retains_original_media_names_in_current_and_undo_refs(tmp_path):
    from PIL import Image
    source = tmp_path / '迁移前的原始名字.png'
    Image.new('RGB', (128, 72), 'red').save(source)
    database = tmp_path / 'legacy.sqlite'
    legacy = ProjectStore(str(database))
    project = project_with_media('old', source)
    project.sequence.tracks[0].clips[0].asset_ref.asset_id = ''
    legacy.save(project)
    service = EditService(store=legacy)
    service.execute(Command(type='track.add', project_id='old', expected_revision='0', payload={'kind':'audio'}))
    service.close(); legacy.close()
    import sqlite3
    with closing(sqlite3.connect(database)) as conn:
        conn.execute("UPDATE projects SET schema_version='1'")
        for table,column in [('projects','project_json'),('history','snapshot_json')]:
            for rowid,raw in conn.execute(f'SELECT rowid,{column} FROM {table}').fetchall():
                data=json.loads(raw.replace('signed-local','local'));data['schemaVersion']='1'
                conn.execute(f'UPDATE {table} SET {column}=? WHERE rowid=?',(json.dumps(data),rowid))
        conn.commit()
    library = ProjectLibraryStore(str(database))
    try:
        result=convert(library);pid=result['projectId']
        child = library._target(pid)
        assets = child.list_assets()
        assert len(assets) == 1 and assets[0]['name'] == source.name
        assert Path(assets[0]['path']).read_bytes() == source.read_bytes()
        assert Path(assets[0]['path']).is_relative_to(child.root / 'media')
        service = EditService(store=library)
        service.execute(Command(type='history.undo', project_id=pid, expected_revision='1', payload={}))
        assert child.list_assets()[0]['name'] == source.name
        service.close()
    finally:
        library.close()


@pytest.mark.parametrize('mode', ['linear', 'smooth'])
def test_effect_geometry_path_is_not_a_file_and_declared_dependencies_remain_owned(tmp_path, mode):
    from PIL import Image
    source, texture, lut = tmp_path/'source.png', tmp_path/'texture.png', tmp_path/'grade.cube'
    Image.new('RGB',(128,72),'red').save(source)
    Image.new('RGBA',(16,16),'blue').save(texture)
    lut.write_text('LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n')
    store = DirectoryProjectStore(tmp_path/'project', create_id='one')
    try:
        project = project_with_media('one', source)
        store.commit(project)
        service = EditService(store=store)
        service.execute(Command(type='effect.add', project_id='one', expected_revision='0',
            payload={'clipId':project.sequence.tracks[0].clips[0].id,
                     'effectId':'cutvoke.fx.subjectLock','params':{'path':mode}}))
        saved = store.load('one')
        assert saved.sequence.tracks[0].clips[0].effects[0]['params']['path'] == mode
        saved.sequence.tracks[0].clips[0].effects.extend([
            {'effectId':'cutvoke.fx.lut','params':{'file':str(lut)}},
            {'effectId':'cutvoke.fx.scene3d','params':{'objects':[{'id':'textured','shape':'plane','texturePath':str(texture)}]}}])
        store.save(saved)
        effects = store.load('one').sequence.tracks[0].clips[0].effects
        owned_lut = Path(effects[1]['params']['file'])
        owned_texture = Path(effects[2]['params']['objects'][0]['texturePath'])
        assert owned_lut.is_relative_to(store.root/'media') and owned_lut.read_bytes() == lut.read_bytes()
        assert owned_texture.is_relative_to(store.root/'media') and owned_texture.read_bytes() == texture.read_bytes()
        service.execute(Command(type='history.undo', project_id='one', expected_revision='1', payload={}))
        assert not store.load('one').sequence.tracks[0].clips[0].effects
        service.execute(Command(type='history.redo', project_id='one', expected_revision='2', payload={}))
        assert store.load('one').sequence.tracks[0].clips[0].effects[0]['params']['path'] == mode
        service.close()
    finally:
        store.close()


def test_retired_migration_functions_cannot_bypass_explicit_conversion(tmp_path):
    library,_=legacy_library(tmp_path)
    original=Path(library.legacy_source).read_bytes()
    for call in (lambda:plan_migration(library,'old'),lambda:migrate_project(library,'old',token='x'),lambda:rollback_migration(library,'old')):
        with pytest.raises(ProjectFormatError):call()
    assert Path(library.legacy_source).read_bytes()==original
    library.close()
