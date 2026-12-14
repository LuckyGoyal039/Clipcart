"""Job-type dispatch, the CPU-only analyzer mode, and the claim / reference SQL contracts."""

from __future__ import annotations

import re
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from clipcart_local import analyze, db, worker
from clipcart_local.db import CLAIM_SQL, REFERENCE_ORDER, REFERENCE_SQL, REFERENCE_WHERE, PgRepo
from clipcart_local.worker import EXIT_CONFIG, EXIT_INTERRUPTED, EXIT_NO_GPU, EXIT_OK, HANDLERS, Runtime, StopFlag, run_loop
from fake_photos import CHAR, FakePhotoRepo, FlakyStorage, IdentityFaces, person_png

REPO_ROOT = Path(__file__).resolve().parents[3]


def ws(sql: str) -> str:
    return re.sub(r"\s+", " ", sql).strip()


# ------------------------------------------------------------------- routing
def test_handlers_registry():
    assert HANDLERS["generate"] is worker.process_job
    assert HANDLERS["analyze_photos"] is analyze.process_analyze
    assert set(HANDLERS) <= set(db.JOB_TYPES) | {"train_lora", "generate_story"}  # story: cloud media pool only


def _rt(repo, storage=None):
    return Runtime(repo=repo, storage=storage or FlakyStorage(), engine=None, faces=IdentityFaces())


def test_unknown_type_is_a_final_failure():
    repo = FakePhotoRepo()
    jid = repo.add_job({"x": 1}, type="train_lora")
    assert run_loop(_rt(repo), StopFlag(), once=True) == EXIT_OK
    j = repo.jobs[jid]
    assert j["status"] == "failed" and j["last_error"].startswith("VALIDATION_FAILED/unknown_job_type")


def test_loop_routes_analyze_jobs_to_the_analyzer():
    repo = FakePhotoRepo()
    repo.add_character()
    store = FlakyStorage()
    p = repo.add_photo(1)
    store.objects[repo.photos[p]["storage_key"]] = (person_png(1, 1), "image/png")
    jid = repo.add_job()
    assert run_loop(_rt(repo, store), StopFlag(), once=True) == EXIT_OK
    assert repo.jobs[jid]["status"] == "done" and repo.photos[p]["status"] == "accepted"


def test_ctrl_c_mid_job_releases_and_photos_are_repicked():
    repo = FakePhotoRepo()
    repo.add_character()
    store = FlakyStorage()
    p = repo.add_photo(1)
    store.objects[repo.photos[p]["storage_key"]] = (person_png(1, 1), "image/png")
    jid = repo.add_job()
    store.get_error = KeyboardInterrupt()
    rt = _rt(repo, store)
    assert run_loop(rt, StopFlag(), once=True) == EXIT_INTERRUPTED
    j = repo.jobs[jid]
    assert j["status"] == "waiting" and j["attempts"] == 0 and j["locked_by"] is None
    assert repo.photos[p]["status"] == "analyzing"
    store.get_error = None
    assert run_loop(rt, StopFlag(), once=True) == EXIT_OK
    assert repo.photos[p]["status"] == "accepted" and repo.jobs[jid]["status"] == "done"


def test_lost_lock_in_the_loop_is_not_a_crash():
    repo = FakePhotoRepo()
    repo.add_character()
    store = FlakyStorage()
    p = repo.add_photo(1)
    store.objects[repo.photos[p]["storage_key"]] = (person_png(1, 1), "image/png")
    jid = repo.add_job()
    repo.on_finalize = lambda r, job: r.jobs[job["id"]].update(status="failed", locked_by=None)
    assert run_loop(_rt(repo, store), StopFlag(), once=True) == EXIT_OK
    assert repo.jobs[jid]["status"] == "failed" and repo.photos[p]["status"] == "analyzing"
    assert "reset_analyzing" not in repo.calls


# ------------------------------------------------------------------- --types and CPU-only startup
class _Conn:
    def __init__(self) -> None:
        self.sql: list[tuple[str, Any]] = []

    def execute(self, sql, params=None):
        self.sql.append((sql, params))
        return SimpleNamespace(fetchone=lambda: None, fetchall=lambda: [], rowcount=0)

    def transaction(self):
        import contextlib

        return contextlib.nullcontext()

    def close(self):
        pass


@pytest.fixture
def startup(monkeypatch):
    """main() with every external dependency faked; records what was built."""
    seen: dict[str, Any] = {}
    from clipcart_local import config, storage

    monkeypatch.setattr(config.Settings, "from_env", classmethod(lambda cls, path=None, environ=None: SimpleNamespace(
        database_url="x", worker_id="host:1")))
    monkeypatch.setattr(db, "connect", lambda url, schema=None: _Conn())

    class Repo(PgRepo):
        def __init__(self, *a, **kw):
            super().__init__(*a, **kw)
            seen["types"] = self.types
            seen["email_like"] = self.email_like

        def missing_tables(self):
            return []

        def reset_stale(self, prefix, older_than=timedelta(minutes=10)):
            seen["reset_types"] = self.types
            return []

    monkeypatch.setattr(db, "PgRepo", Repo)
    monkeypatch.setattr(storage.S3Storage, "from_settings", classmethod(lambda cls, s: FlakyStorage()))

    def no_gpu_models(offload):
        raise AssertionError("load_models must not run in analyzer mode")

    monkeypatch.setattr(worker, "load_models", no_gpu_models)
    import clipcart_core.face as face_mod

    class Faces:
        def __init__(self, models_dir, threads=2):
            seen["faces_dir"] = models_dir

    monkeypatch.setattr(face_mod, "InsightFaceAnalyzer", Faces)
    monkeypatch.setattr(face_mod, "face_models_present", lambda d: True)
    monkeypatch.setattr(worker.StopFlag, "install", lambda self: None)
    return seen


def test_analyzer_mode_never_touches_cuda_or_sdxl(startup, monkeypatch):
    import torch

    def boom():
        raise AssertionError("torch.cuda must not be queried in analyzer mode")

    monkeypatch.setattr(torch.cuda, "is_available", boom)
    code = worker.main(["--types", "analyze_photos", "--once", "--no-wait-tables", "--user-email-like", "e2e-%"])
    assert code == EXIT_OK
    assert startup["types"] == ["analyze_photos"] and startup["reset_types"] == ["analyze_photos"]
    assert startup["email_like"] == "e2e-%" and "faces_dir" in startup


def test_default_mode_needs_cuda(startup, monkeypatch):
    import torch

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    assert worker.main(["--once", "--no-wait-tables"]) == EXIT_NO_GPU


@pytest.mark.parametrize("value", ["", "bogus", "generate,bogus", " , "])
def test_bad_types_are_a_config_error(startup, value):
    assert worker.main(["--types", value, "--once"]) == EXIT_CONFIG


def test_parse_types():
    assert worker.parse_types("analyze_photos, generate,analyze_photos") == ("analyze_photos", "generate")
    assert worker.parse_types("generate,analyze_photos,generate_video,generate_talking") == worker.DEFAULT_TYPES
    assert worker.parse_types("generate_talking") == ("generate_talking",)
    assert worker.parse_types("generate_video") == ("generate_video",)


# ------------------------------------------------------------------- SQL contracts
def test_claim_sql_filters_types_prioritises_analysis_and_excludes_running_character():
    s = ws(CLAIM_SQL)
    assert "j.type = ANY(%(types)s) AND j.status = 'waiting'" in s
    assert "ORDER BY (j.type = 'analyze_photos') DESC, j.created_at" in s
    assert ("NOT (j.type = 'analyze_photos' AND EXISTS ( SELECT 1 FROM jobs r WHERE r.type = 'analyze_photos' "
            "AND r.status = 'running' AND r.payload->>'characterId' = j.payload->>'characterId'))") in s
    assert "FOR UPDATE SKIP LOCKED" in s and "%(email)s::text IS NULL" in s


def test_claim_and_reset_pass_the_types():
    conn = _Conn()
    r = PgRepo(conn, "host:1", types=("analyze_photos",), email_like="e2e-%@test.clipcart.local")
    r.claim()
    sql, params = conn.sql[-1]
    assert params["types"] == ["analyze_photos"] and params["email"] == "e2e-%@test.clipcart.local"
    r.reset_stale("host:")
    sql, params = conn.sql[-1]
    assert "type = ANY(%(types)s)" in ws(sql) and params["types"] == ["analyze_photos"]
    assert PgRepo(_Conn(), "w").types == ["generate", "analyze_photos", "generate_video", "generate_talking",
                                          "face_compare"]


def test_reference_photo_follows_rule_a7():
    s = ws(REFERENCE_SQL)
    assert REFERENCE_WHERE == "status = 'accepted' AND role <> 'holdout'"
    assert REFERENCE_ORDER == "quality DESC NULLS LAST, created_at, id"
    assert f"WHERE character_id = %s AND {REFERENCE_WHERE} ORDER BY {REFERENCE_ORDER} LIMIT 1" in s
    conn = _Conn()
    PgRepo(conn, "w").reference_photo(CHAR)
    assert conn.sql[-1][0] is REFERENCE_SQL


def test_analyze_lock_matches_the_web_app():
    from clipcart_local.photos_db import LOCK_SQL

    assert "pg_advisory_xact_lock(hashtext('analyze:' ||" in LOCK_SQL


def test_reference_rule_is_the_same_string_in_the_web_app():
    """Rule A7 in two places: the web app's isReference / referencePhotoId use these exact strings."""
    ts = (REPO_ROOT / "apps" / "web" / "src" / "server" / "photo-analysis.ts").read_text(encoding="utf-8")
    assert f'REFERENCE_WHERE_SQL = "{REFERENCE_WHERE}"' in ts
    assert f'REFERENCE_ORDER_SQL = "{REFERENCE_ORDER}"' in ts
    assert "hashtext(${\"analyze:\" + characterId})" in ts  # same advisory lock key as photos_db.LOCK_SQL


def test_reject_reasons_match_the_web_schema_and_openapi():
    from clipcart_core.photo_analysis import REJECT_REASONS

    schema = (REPO_ROOT / "apps" / "web" / "src" / "db" / "schema.ts").read_text(encoding="utf-8")
    check = "IN (" + ",".join(f"'{r}'" for r in REJECT_REASONS) + ")"
    assert check in schema
    openapi = (REPO_ROOT / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8")
    assert "enum: [" + ", ".join(REJECT_REASONS) + ", null]" in openapi


# ------------------------------------------------------------------- regressions (hostile round 1)
class _ScriptedConn(_Conn):
    """Returns `rows` for the first RETURNING statement; records every statement."""

    def __init__(self, rows) -> None:
        super().__init__()
        self.rows = rows

    def execute(self, sql, params=None):
        self.sql.append((sql, params))
        rows = self.rows if "RETURNING" in sql else []
        return SimpleNamespace(fetchone=lambda: rows[0] if rows else None, fetchall=lambda: rows, rowcount=len(rows))


def test_reset_stale_resets_photos_of_an_analyze_job_that_failed_for_good():
    from clipcart_local.db import RESET_ANALYZING_SQL

    rows = [
        {"id": "j1", "type": "analyze_photos", "status": "failed", "payload": {"characterId": CHAR}},
        {"id": "j2", "type": "analyze_photos", "status": "waiting", "payload": {"characterId": CHAR}},
        {"id": "j3", "type": "analyze_photos", "status": "failed", "payload": {"characterId": "not-a-uuid"}},
        {"id": "j4", "type": "generate", "status": "failed",
         "payload": {"generationId": "0b8d3a52-5d55-4b8e-9b1c-3f6f0c1d2e3f"}},  # a real uuid: a malformed id is skipped
    ]
    conn = _ScriptedConn(rows)
    PgRepo(conn, "host:1").reset_stale("host:")
    resets = [p for s, p in conn.sql if s is RESET_ANALYZING_SQL]
    assert resets == [("WORKER_CRASHED", CHAR)]  # only the final failure with a valid character
    assert "RETURNING id, type, status, payload" in ws(conn.sql[0][0])
    assert any("UPDATE generations SET status='failed'" in s for s, _ in conn.sql)
    assert "status = 'analyzing'" in ws(RESET_ANALYZING_SQL) and "'error'" in RESET_ANALYZING_SQL


def test_analyze_claims_are_serialized_by_a_transaction_lock():
    from clipcart_local.db import CLAIM_LOCK_SQL

    conn = _Conn()
    PgRepo(conn, "w", types=("analyze_photos",)).claim()
    assert [s for s, _ in conn.sql] == [CLAIM_LOCK_SQL, CLAIM_SQL]
    gen_only = _Conn()
    PgRepo(gen_only, "w", types=("generate",)).claim()
    assert [s for s, _ in gen_only.sql] == [CLAIM_SQL]  # a GPU-only worker never waits on it


def test_finalize_locks_the_character_before_its_photos():
    """Same lock order as a character/user delete (character row, then the cascade to photos): no deadlock."""
    from clipcart_local.photos_db import LOCK_CHARACTER_SQL, LOCK_SQL, PhotoRepo

    conn = _ScriptedConn([])
    with pytest.raises(Exception):  # the scripted conn cannot mark the job done (rowcount 0 -> LostLock)
        PhotoRepo(conn, "w").finalize({"id": "j1"}, CHAR, 0, 0)
    order = [s for s, _ in conn.sql]
    assert order[0] == LOCK_SQL and order[1] == LOCK_CHARACTER_SQL
    assert "FOR UPDATE" in order[2] and "character_photos" in order[2]
