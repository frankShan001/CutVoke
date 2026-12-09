from cutvoke.editing.service import EditService
from cutvoke.interfaces import cli, httpapi
from cutvoke.storage import export_queue
from cutvoke.storage.project_directory import open_project_store


def test_serve_reconciles_interrupted_queue_rows_before_first_read(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    db = tmp_path / "projects.sqlite"
    store = open_project_store(db)
    service = EditService(store=store)
    project = service.create_project("fixture")
    rows = {
        "dead-running": ("queue:31:101:dead-running", "running"),
        "dead-queued": ("queue:31:101:dead-queued", "queued"),
        "recycled-pid": ("queue:32:201:recycled-pid", "running"),
        "live": ("queue:33:301:live", "running"),
        "unreadable": ("queue:34:401:unreadable", "queued"),
        "invalid-owner": ("queue:33:unknown:invalid-owner", "running"),
        "legacy": ("queue:unowned", "running"),
        "synchronous": ("sync-request-hash", "running"),
        "terminal": ("queue:31:101:terminal", "cancelled"),
    }
    try:
        for job_id, (request_hash, status) in rows.items():
            store.create_export_job(job_id=job_id, project_id=project.project_id, revision=project.revision,
                request_hash=request_hash, out_path=str(tmp_path / f"{job_id}.mp4"),
                quality="high", status=status)
    finally:
        service.close()
        store.close()

    stamps = {31: "dead", 32: "202", 33: "301", 34: "unknown"}
    monkeypatch.setattr(export_queue, "_process_stamp", stamps.__getitem__)
    def no_worker(*_args, **_kwargs):
        raise AssertionError("serve must not start an export worker to reconcile the ledger")
    monkeypatch.setattr(export_queue.ExportQueue, "start", no_worker)

    def inspect_first_reads(api, **_options):
        assert api.service._export_queue is None
        assert api.handle("GET", "/api/v1/jobs/dead-running", {})[1]["error"]["code"] == "INTERRUPTED"
        project_rows = api.handle("GET", "/api/v1/projects/fixture/exports", {})[1]["jobs"]
        results = {row["jobId"]: row["status"] for row in project_rows}
        assert results == {job: "interrupted" if job in {"dead-running", "dead-queued", "recycled-pid"} else status
                           for job, (_identity, status) in rows.items()}
        assert api.service._export_queue is None

    monkeypatch.setattr(httpapi, "serve", inspect_first_reads)
    args = cli.build_parser().parse_args(["serve", "--data", str(db)])
    assert cli.cmd_serve(args) == 0


def test_recovery_does_not_overwrite_a_concurrent_terminal_result(tmp_path, monkeypatch):
    store = open_project_store(tmp_path / "projects.sqlite")
    service = EditService(store=store)
    try:
        project = service.create_project("fixture")
        store.create_export_job(job_id="cancelled-concurrently", project_id=project.project_id,
            revision=project.revision, request_hash="queue:31:101:cancelled-concurrently",
            out_path=str(tmp_path / "destination.mp4"), quality="high", status="running")

        def observe_dead_owner(pid):
            assert pid == 31
            assert store.finish_export_job("cancelled-concurrently", status="cancelled", expected_status="running")
            return "dead"

        monkeypatch.setattr(export_queue, "_process_stamp", observe_dead_owner)
        export_queue.recover_interrupted_exports(store)
        assert store.get_export_job("cancelled-concurrently")["status"] == "cancelled"
    finally:
        service.close()
        store.close()


def test_serve_ignores_unrelated_terminal_history_when_recovering(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    db = tmp_path / "projects.sqlite"
    store = open_project_store(db)
    service = EditService(store=store)

    def seed(project, job, identity, status):
        store.create_export_job(job_id=job, project_id=project.project_id,
            revision=project.revision, request_hash=identity,
            out_path=str(tmp_path / f"{job}.mp4"), quality="high", status=status)

    try:
        target = service.create_project("fixture")
        seed(target, "dead-running", "queue:31:101:dead-running", "running")
        seed(target, "dead-queued", "queue:31:101:dead-queued", "queued")
        seed(target, "live", "queue:33:301:live", "running")
        seed(target, "sync", "synchronous-hash", "running")
        for project_id in ("history-one", "history-two"):
            other = service.create_project(project_id)
            for i in range(500):
                job = f"{project_id}-{i}"
                seed(other, job, f"queue:31:101:{job}", "succeeded")
    finally:
        service.close()
        store.close()

    monkeypatch.setattr(export_queue, "_process_stamp", {31: "dead", 33: "301"}.__getitem__)

    def first_reads(api, **_options):
        assert api.service._export_queue is None
        expected = {"dead-running": "interrupted", "dead-queued": "interrupted",
                    "live": "running", "sync": "running"}
        listed = api.handle("GET", "/api/v1/projects/fixture/exports", {})[1]["jobs"]
        assert {row["jobId"]: row["status"] for row in listed} == expected
        assert {job: api.handle("GET", f"/api/v1/jobs/{job}", {})[1]["status"]
                for job in expected} == expected
        assert api.handle("GET", "/api/v1/jobs/history-two-499", {})[1]["status"] == "succeeded"
        assert api.service._export_queue is None

    monkeypatch.setattr(httpapi, "serve", first_reads)
    args = cli.build_parser().parse_args(["serve", "--data", str(db)])
    assert cli.cmd_serve(args) == 0
