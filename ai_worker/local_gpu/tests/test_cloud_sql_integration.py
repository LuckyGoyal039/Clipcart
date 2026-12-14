"""Opt-in (`pytest -m integration`): the cloud worker's REAL SQL against Postgres (Neon dev), in a throwaway schema.

The schema is built from apps/web/src/db/migrations/0001_init_schema.sql (with "public". rewritten to the
throwaway schema) and dropped in `finally`, so nothing it creates is visible to (or claimable by) any worker
draining public.jobs. No GPU, no object storage, no Modal.

Checks: ledger sum = generations.cost_usd = jobs.result.costUsd with pipeline 'modal'; an overhead row
(kind 'generate', job_id NULL, user_id NULL) passes the CHECK; sweep scoping; fail_overdue SKIP LOCKED;
requeue-modal release semantics.
"""

from __future__ import annotations

import io
import json
import re
import sys
import uuid
from datetime import timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

pytestmark = [pytest.mark.integration, pytest.mark.timeout(300)]

PYTHON_DIR = Path(__file__).resolve().parents[2]
WORKER_SRC = PYTHON_DIR / "worker" / "src"
if str(WORKER_SRC) not in sys.path:
    sys.path.insert(0, str(WORKER_SRC))
SCHEMA_SQL = PYTHON_DIR.parent / "apps" / "web" / "src" / "db" / "migrations" / "0001_init_schema.sql"


@pytest.fixture(scope="module")
def scratch():
    from clipcart_local import db
    from clipcart_local.config import Settings

    settings = Settings.from_env()
    # A session-level search_path needs a direct (non-pooled) connection: PgBouncer transaction mode drops SET
    # between statements. Neon's direct host is the pooled host without "-pooler".
    url = settings.database_url.replace("-pooler.", ".")
    schema = f"cloud_it_{uuid.uuid4().hex[:10]}"
    admin = db.connect(url)
    admin.execute(f'CREATE SCHEMA "{schema}"')
    try:
        admin.execute(f'SET search_path TO "{schema}", public')
        assert admin.execute("SELECT current_schema() AS s").fetchone()["s"] == schema
        sql = SCHEMA_SQL.read_text(encoding="utf-8").replace('"public".', f'"{schema}".')
        for stmt in sql.split("--> statement-breakpoint"):
            if stmt.strip():
                admin.execute(stmt)
        yield {"schema": schema, "connect": lambda: db.connect(url, schema)}
    finally:
        admin.execute("SET search_path TO public")
        admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
        admin.close()


def _seed(conn: Any, *, job: dict | None = None, gen_status: str = "queued") -> tuple[str, str, str]:
    uid = f"it-{uuid.uuid4().hex[:8]}"
    conn.execute(
        'INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (%s, %s, %s, false, now(), now())',
        (uid, "it", f"e2e-cloud-it-{uid}@test.clipcart.local"),
    )
    cid = conn.execute(
        "INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) VALUES (%s, 'it', 'v1', now()) RETURNING id",
        (uid,),
    ).fetchone()["id"]
    gid = conn.execute(
        """INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, seed, settings, status)
           VALUES (%s, %s, 'sdxl', 'instantid', 'portrait', 1, '{}'::jsonb, %s) RETURNING id""",
        (uid, cid, gen_status),
    ).fetchone()["id"]
    j = {"status": "waiting", "attempts": 0, "locked_by": None, "type": "generate", "run_after_s": 0, "locked_age_s": None}
    j.update(job or {})
    jid = conn.execute(
        """INSERT INTO jobs (type, status, payload, attempts, locked_by, locked_at, run_after)
           VALUES (%(type)s, %(status)s, %(payload)s::jsonb, %(attempts)s, %(locked_by)s,
                   CASE WHEN %(age)s::float8 IS NULL THEN NULL ELSE now() - make_interval(secs => %(age)s::float8) END,
                   now() + make_interval(secs => %(run_after)s::float8)) RETURNING id""",
        {"type": j["type"], "status": j["status"], "payload": json.dumps({"generationId": str(gid)}),
         "attempts": j["attempts"], "locked_by": j["locked_by"], "age": j["locked_age_s"], "run_after": j["run_after_s"]},
    ).fetchone()["id"]
    return uid, str(gid), str(jid)


def _job(conn: Any, jid: str) -> dict:
    return conn.execute("SELECT * FROM jobs WHERE id = %s", (jid,)).fetchone()


def _gen(conn: Any, gid: str) -> dict:
    return conn.execute("SELECT * FROM generations WHERE id = %s", (gid,)).fetchone()


def _clear_queue(conn: Any) -> None:
    conn.execute("DELETE FROM usage_events")
    conn.execute("DELETE FROM jobs")


def test_ledger_sum_equals_generation_cost_and_job_result(scratch):
    from clipcart_local.policy import Failure

    from clipcart_worker.cloud.ledger_repo import CloudRepo

    conn = scratch["connect"]()
    _clear_queue(conn)
    uid, gid, jid = _seed(conn)
    repo = CloudRepo(conn, worker_id="modal:it:1")
    repo.pending_load_s = 12.0
    job = repo.claim()
    assert str(job["id"]) == jid and job["locked_by"] == "modal:it:1"
    # attempt 1: retryable failure -> waiting, charged, no cost written yet
    assert repo.finish_failure(job, gid, Failure("STORAGE_ERROR", "upload_failed", "x", True), timedelta(seconds=0)) == "waiting"
    assert _gen(conn, gid)["cost_usd"] is None
    # attempt 2: success
    job2 = repo.claim()
    gen = repo.load_generation(gid)
    # multi-image interface: each image is saved under the lock (heartbeat), then one finish for the job
    before = _job(conn, jid)["locked_at"]
    for pos in range(2):
        repo.save_image(job2, gid, {"position": pos, "seed": 1 + pos, "storage_key": f"k{pos}", "thumb_key": f"t{pos}",
                                    "width": 8, "height": 8, "face_detected": True, "arcface_score": 0.5})
    assert _job(conn, jid)["locked_at"] >= before
    assert conn.execute("SELECT count(*) AS n FROM usage_events WHERE job_id = %s", (jid,)).fetchone()["n"] == 1
    stats = {"runMs": 5, "coldStartMs": 0, "gpuType": "A10", "jobResult": {"generationId": gid}}
    repo.finish_success(job2, gen, stats)
    assert conn.execute("SELECT count(*) AS n FROM generation_images WHERE generation_id = %s", (gid,)).fetchone()["n"] == 2
    rows = conn.execute("SELECT * FROM usage_events WHERE job_id = %s ORDER BY id", (jid,)).fetchall()
    assert len(rows) == 2 and all(r["kind"] == "generate" and r["user_id"] == uid and r["gpu_type"] == "A10" for r in rows)
    assert rows[0]["gpu_seconds"] >= Decimal("12")  # load seconds on the first attempt only
    total = sum((r["cost_usd"] for r in rows), Decimal(0))
    g, j = _gen(conn, gid), _job(conn, jid)
    assert g["cost_usd"] == total > 0 and g["status"] == "succeeded"
    assert Decimal(j["result"]["costUsd"]) == total and j["result"]["pipeline"] == "modal" and j["result"]["gpuType"] == "A10"
    assert Decimal(j["result"]["gpuSeconds"]) == sum((r["gpu_seconds"] for r in rows), Decimal(0))
    assert j["result"]["generationId"] == gid  # the worker's own result is kept (merge, not replace)
    # an overhead row passes the CHECK with NULL job and user
    repo.charge_overhead(135)
    over = conn.execute("SELECT * FROM usage_events WHERE job_id IS NULL").fetchall()
    assert len(over) == 1 and over[0]["user_id"] is None and over[0]["kind"] == "generate"
    assert repo.spent_today() == total + over[0]["cost_usd"]
    conn.close()


def test_sweep_scoping_and_overdue(scratch):
    from clipcart_worker.cloud.queue_sql import QueueOps

    conn = scratch["connect"]()
    _clear_queue(conn)
    _, mg, modal_stale = _seed(conn, job={"status": "running", "locked_by": "modal:old:1", "attempts": 1,
                                          "locked_age_s": 1000}, gen_status="running")
    _, _, modal_fresh = _seed(conn, job={"status": "running", "locked_by": "modal:new:1", "attempts": 1, "locked_age_s": 60})
    _, _, laptop = _seed(conn, job={"status": "running", "locked_by": "LAPTOP-1:42", "attempts": 1, "locked_age_s": 99999})
    _, _, analyze = _seed(conn, job={"type": "analyze_photos", "status": "running", "locked_by": "modal:old:2",
                                     "attempts": 1, "locked_age_s": 99999})
    _, og, overdue = _seed(conn, job={"run_after_s": -31 * 60})
    _, bg, backoff = _seed(conn, job={"run_after_s": 60})
    conn.execute("UPDATE jobs SET created_at = now() - interval '2 hours' WHERE id = %s", (backoff,))
    repo = QueueOps(conn, worker_id="modal:it:2")
    reset = repo.reset_modal_stale()
    assert [str(r["id"]) for r in reset] == [modal_stale]
    assert _job(conn, modal_stale)["status"] == "waiting" and _gen(conn, mg)["status"] == "queued"
    for jid in (modal_fresh, laptop, analyze):
        assert _job(conn, jid)["status"] == "running"
    assert repo.runnable_count() == 2  # the reset job + the overdue one
    assert repo.next_due_within(5) == 0.0
    assert repo.fail_overdue(30) == [overdue]
    o = _job(conn, overdue)
    assert o["status"] == "failed" and o["result"] == {"error": {"code": "TIMEOUT", "reason": "queue_timeout"}}
    assert _gen(conn, og)["status"] == "failed" and _gen(conn, og)["error_code"] == "TIMEOUT"
    assert _job(conn, backoff)["status"] == "waiting" and _gen(conn, bg)["status"] == "queued"
    conn.close()


def test_fail_overdue_skips_rows_locked_by_a_claimer(scratch):
    from clipcart_worker.cloud.queue_sql import QueueOps

    conn = scratch["connect"]()
    other = scratch["connect"]()
    _clear_queue(conn)
    _, _, locked = _seed(conn, job={"run_after_s": -40 * 60})
    _, _, free = _seed(conn, job={"run_after_s": -40 * 60})
    with other.transaction():
        other.execute("SELECT id FROM jobs WHERE id = %s FOR UPDATE", (locked,))
        assert QueueOps(conn, worker_id="modal:it:3").fail_overdue(30) == [free]
    assert _job(conn, locked)["status"] == "waiting"
    other.close()
    conn.close()


def test_requeue_modal_releases_and_never_fails(scratch):
    from clipcart_local import ops

    conn = scratch["connect"]()
    _clear_queue(conn)
    _, g1, j1 = _seed(conn, job={"status": "running", "locked_by": "modal:ta:1", "attempts": 3, "locked_age_s": 5},
                      gen_status="running")
    _, _, lap = _seed(conn, job={"status": "running", "locked_by": "LAPTOP-1:42", "attempts": 1, "locked_age_s": 5})
    out = io.StringIO()
    assert ops.cmd_requeue(conn, out, apply=False) == 0
    assert f"job_id={j1}" in out.getvalue() and _job(conn, j1)["status"] == "running"
    out = io.StringIO()
    assert ops.cmd_requeue(conn, out, apply=True) == 0
    j = _job(conn, j1)
    assert j["status"] == "waiting" and j["attempts"] == 2 and j["locked_by"] is None
    assert _gen(conn, g1)["status"] == "queued"
    assert _job(conn, lap)["status"] == "running"
    assert re.search(r"requeued 1 job", out.getvalue())
    conn.close()


def test_partial_finish_and_lost_lock_on_save_image(scratch):
    """B's partial rule (succeeded with an error, job done) is a terminal state: cost set from the ledger.
    A save_image that finds the lock gone (job canceled meanwhile) charges the attempt once and re-raises."""
    from clipcart_local.db import LostLock
    from clipcart_local.policy import Failure

    from clipcart_worker.cloud.ledger_repo import CloudRepo

    conn = scratch["connect"]()
    _clear_queue(conn)
    _, gid, jid = _seed(conn)
    repo = CloudRepo(conn, worker_id="modal:it:4")
    job = repo.claim()
    repo.save_image(job, gid, {"position": 0, "seed": 1, "storage_key": "pk0", "thumb_key": "pt0", "width": 8,
                               "height": 8, "face_detected": True, "arcface_score": None})
    partial = Failure("INTERNAL", "unexpected_local", "Made 1 of 2 images.", False)
    repo.finish_success(job, repo.load_generation(gid), {"runMs": 1, "coldStartMs": 0, "gpuType": "A10",
                                                         "jobResult": {"generationId": gid}}, partial)
    g, j = _gen(conn, gid), _job(conn, jid)
    assert j["status"] == "done" and g["status"] == "succeeded" and g["error_code"] == "INTERNAL"
    ledger = conn.execute("SELECT sum(cost_usd) AS s, count(*) AS n FROM usage_events WHERE job_id = %s", (jid,)).fetchone()
    assert ledger["n"] == 1 and g["cost_usd"] == ledger["s"] and Decimal(j["result"]["costUsd"]) == ledger["s"]

    _, gid2, jid2 = _seed(conn)
    job2 = repo.claim()
    assert str(job2["id"]) == jid2
    conn.execute("UPDATE jobs SET status = 'failed', locked_by = NULL WHERE id = %s", (jid2,))  # canceled meanwhile
    with pytest.raises(LostLock):
        repo.save_image(job2, gid2, {"position": 0, "seed": 1, "storage_key": "lk0", "thumb_key": "lt0", "width": 8,
                                     "height": 8, "face_detected": True, "arcface_score": None})
    n = conn.execute("SELECT count(*) AS n FROM usage_events WHERE job_id = %s", (jid2,)).fetchone()["n"]
    assert n == 1
    conn.close()
