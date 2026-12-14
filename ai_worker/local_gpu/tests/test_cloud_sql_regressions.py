"""Opt-in (`pytest -m integration`): regression tests from the hostile test round for the cloud worker's REAL SQL,
run on Neon dev in a throwaway schema (dropped in finally). Includes the next_due_within empty-queue bug
(GREATEST(0, NULL) = 0 made drain() load models and linger on an empty queue).

Run: uv run --frozen pytest -m integration tests/test_cloud_sql_regressions.py  (CLIPCART_ENV_FILE set)
Nothing here is visible to (or claimable by) any worker draining public.jobs.

Plan references (FINAL-PLAN.md):
  Q-RUN    section 3 queue_sql.runnable_count: waiting generate jobs with run_after <= now().
  Q-NEXT   next_due_within(seconds): seconds until the next waiting generate job when due within `seconds`, else None.
  Q-SPENT  spent_today: same rule as the web (created_at >= UTC midnight).
  Q-STALE  reset_modal_stale: reset only type='generate' AND locked_by LIKE 'modal:%' older than STALE_AFTER_S=900 (R6, R8).
  Q-OVER   fail_overdue: status='waiting' AND type='generate' AND run_after < now()-minutes, FOR UPDATE SKIP LOCKED;
           job failed, last_error 'TIMEOUT/queue_timeout: ...', result {"error":{"code":"TIMEOUT","reason":"queue_timeout"}};
           generations still `queued` -> failed TIMEOUT "No GPU worker picked this up within 30 minutes. Try again."
  L-LEDGER section 3 ledger_repo: terminal -> generations.cost_usd and jobs.result.{costUsd,gpuSeconds,gpuType,pipeline}
           from ONE sum over usage_events; no cost update on a retry; release charges the attempt (R4, R5, change 10).
  API      docs/api/openapi.yaml Money = '^\\d+\\.\\d+$' (costUsd is surfaced as Money).
  OPS      section 3 clipcart_local.ops requeue-modal: flags mutually exclusive; release semantics; never fails a job.
"""

from __future__ import annotations

import io
import json
import os
import re
import sys
import threading
import uuid
from datetime import timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

pytestmark = [pytest.mark.integration, pytest.mark.timeout(600)]

REPO = Path(__file__).resolve().parents[3]
WORKER_SRC = REPO / "ai_worker" / "worker" / "src"  # clipcart_worker.cloud, as in test_cloud_sql_integration.py
if str(WORKER_SRC) not in sys.path:
    sys.path.insert(0, str(WORKER_SRC))
os.environ.pop("CLIPCART_ALLOW_PAID", None)  # the paid gate is never opened by these tests
SCHEMA_SQL = REPO / "apps" / "web" / "src" / "db" / "migrations" / "0001_init_schema.sql"
MONEY = re.compile(r"^\d+\.\d+$")

psycopg = pytest.importorskip("psycopg")


@pytest.fixture(scope="module")
def scratch():
    from clipcart_local import db
    from clipcart_local.config import Settings

    settings = Settings.from_env()  # CLIPCART_ENV_FILE; values never printed
    url = settings.database_url.replace("-pooler.", ".")  # session search_path needs the direct host
    schema = f"h1_hostile_{uuid.uuid4().hex[:10]}"
    admin = db.connect(url)
    admin.execute(f'CREATE SCHEMA "{schema}"')
    try:
        admin.execute(f'SET search_path TO "{schema}", public')
        sql = SCHEMA_SQL.read_text(encoding="utf-8").replace('"public".', f'"{schema}".')
        for stmt in sql.split("--> statement-breakpoint"):
            if stmt.strip():
                admin.execute(stmt)
        yield {"schema": schema, "connect": lambda: db.connect(url, schema)}
    finally:
        admin.execute("SET search_path TO public")
        admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
        admin.close()


@pytest.fixture()
def conn(scratch):
    c = scratch["connect"]()
    c.execute("DELETE FROM usage_events")
    c.execute("DELETE FROM jobs")
    yield c
    c.close()


def seed(conn: Any, *, job_type="generate", status="waiting", attempts=0, locked_by=None, locked_age_s=None,
         run_after_s=0.0, gen_status="queued", payload: dict | None = None) -> tuple[str, str, str]:
    uid = f"h1-{uuid.uuid4().hex[:8]}"
    conn.execute('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) '
                 "VALUES (%s, 'h1', %s, false, now(), now())", (uid, f"e2e-h1-db-{uid}@test.clipcart.local"))
    cid = conn.execute("INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) "
                       "VALUES (%s, 'h1', 'v1', now()) RETURNING id", (uid,)).fetchone()["id"]
    gid = conn.execute("INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, seed, settings, status) "
                       "VALUES (%s, %s, 'sdxl', 'instantid', 'p', 1, '{}'::jsonb, %s) RETURNING id",
                       (uid, cid, gen_status)).fetchone()["id"]
    pl = payload if payload is not None else {"generationId": str(gid)}
    jid = conn.execute(
        """INSERT INTO jobs (type, status, payload, attempts, locked_by, locked_at, run_after)
           VALUES (%(t)s, %(s)s, %(p)s::jsonb, %(a)s, %(lb)s,
                   CASE WHEN %(age)s::float8 IS NULL THEN NULL ELSE now() - make_interval(secs => %(age)s::float8) END,
                   now() + make_interval(secs => %(ra)s::float8)) RETURNING id""",
        {"t": job_type, "s": status, "p": json.dumps(pl), "a": attempts, "lb": locked_by, "age": locked_age_s,
         "ra": run_after_s},
    ).fetchone()["id"]
    return uid, str(gid), str(jid)


def job(conn, jid):
    return conn.execute("SELECT * FROM jobs WHERE id = %s", (jid,)).fetchone()


def gen(conn, gid):
    return conn.execute("SELECT * FROM generations WHERE id = %s", (gid,)).fetchone()


def queue_ops(conn):
    from clipcart_worker.cloud.queue_sql import QueueOps

    return QueueOps(conn, worker_id="modal:h1:1")


# ------------------------------------------------------------------ runnable / next due (Q-RUN, Q-NEXT)
def test_runnable_count_counts_only_due_waiting_generate_jobs(conn):
    seed(conn)  # due now
    seed(conn, run_after_s=-5)  # overdue by 5 s
    seed(conn, run_after_s=600)  # backoff
    seed(conn, job_type="analyze_photos")  # other type
    seed(conn, status="running", locked_by="modal:x:1", locked_age_s=1)
    seed(conn, status="done")
    assert queue_ops(conn).runnable_count() == 2


def test_next_due_within_on_an_empty_queue_is_none(conn):
    """Q-NEXT: nothing due within the window -> None (the drain's `empty` exit depends on it)."""
    from clipcart_worker.cloud.constants import LINGER_S

    assert queue_ops(conn).next_due_within(LINGER_S) is None


def test_next_due_within_ignores_jobs_outside_the_window_and_other_types(conn):
    from clipcart_worker.cloud.constants import LINGER_S

    seed(conn, run_after_s=200)  # outside the 130 s window
    seed(conn, job_type="analyze_photos", run_after_s=10)  # other type ignored
    seed(conn, status="running", locked_by="modal:x:1", locked_age_s=1)
    assert queue_ops(conn).next_due_within(LINGER_S) is None


def test_next_due_within_reports_seconds_until_a_job_inside_the_window(conn):
    from clipcart_worker.cloud.constants import LINGER_S

    seed(conn, run_after_s=100)
    seed(conn, run_after_s=200)
    d = queue_ops(conn).next_due_within(LINGER_S)
    assert d is not None and 90 <= d <= 100.5
    seed(conn, run_after_s=-60)  # already due -> 0, never negative
    assert queue_ops(conn).next_due_within(LINGER_S) == 0.0


def test_drain_on_an_empty_queue_returns_empty_without_loading_models(conn, monkeypatch):
    """Plan section 3 drain step 4 and T4 case 1: runnable_count()==0 and next_due_within(LINGER_S) is None ->
    `empty`, loader never called. Also R2: extra wakes 'find an empty queue and return without loading anything'.
    Real QueueOps SQL on the throwaway schema, fake loader/clock/sleep, no GPU, no Modal."""
    from clipcart_worker.cloud import drain as d
    from clipcart_worker.cloud.breaker import Breaker
    from clipcart_worker.cloud.ledger_repo import CloudRepo
    from clipcart_worker.cloud.settings import CloudSettings

    d.reset_container_state()
    loads: list[int] = []
    clk = Clock()

    def load():
        loads.append(1)
        return d.LoadError("load_failed", "fake loader: refusing to load in a test")

    def sleep(s):
        clk.t += s

    class KeepOpen(CloudRepo):
        def close(self):
            pass

    settings = CloudSettings.from_environ({k: "x" for k in ("DATABASE_URL", "S3_ENDPOINT", "S3_REGION",
                                                            "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET")})
    deps = d.DrainDeps(breaker=Breaker({}, clk), settings=lambda: settings,
                       make_repo=lambda _s: KeepOpen(conn, worker_id="modal:h1:drain", clock=clk),
                       make_storage=lambda _s: object(), load=load, clock=clk, sleep=sleep)
    try:
        out = d.drain(deps)
    finally:
        d.reset_container_state()
    assert loads == [], f"models loaded on an empty queue (drain returned {out})"
    assert out["status"] == "empty"


def test_warm_container_on_an_empty_queue_does_not_linger_until_drain_stop(conn):
    """Plan R2/R9 + drain step 7: an empty claim lingers ONLY while some waiting job is due within LINGER_S;
    otherwise the drain breaks with stop='queue_empty'. Extra queued inputs must not keep an A10 busy.
    The fake sleep jumps 400 s per call so a spin to DRAIN_STOP_S (1320 s) takes only a few iterations."""
    from clipcart_worker.cloud import drain as d
    from clipcart_worker.cloud.breaker import Breaker
    from clipcart_worker.cloud.ledger_repo import CloudRepo
    from clipcart_worker.cloud.settings import CloudSettings

    d.reset_container_state()
    clk = Clock()
    sleeps: list[float] = []

    def sleep(s):
        sleeps.append(s)
        clk.t += max(s, 400.0)

    class KeepOpen(CloudRepo):
        def close(self):
            pass

    settings = CloudSettings.from_environ({k: "x" for k in ("DATABASE_URL", "S3_ENDPOINT", "S3_REGION",
                                                            "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET")})
    d._WARM = d.Warm(engine=object(), faces=object(), storage=object())  # a warm container from a previous input
    deps = d.DrainDeps(breaker=Breaker({}, clk), settings=lambda: settings,
                       make_repo=lambda _s: KeepOpen(conn, worker_id="modal:h1:warm", clock=clk),
                       make_storage=lambda _s: object(), load=lambda: d.LoadError("load_failed"), clock=clk, sleep=sleep)
    try:
        out = d.drain(deps)
    finally:
        d.reset_container_state()
    assert sleeps == [], f"lingered on an empty queue: slept {sleeps}, drain returned {out}"
    assert out["status"] == "empty" or out.get("stop") == "queue_empty", out


# ------------------------------------------------------------------ spent today (Q-SPENT)
def test_spent_today_uses_utc_midnight_like_the_web(conn):
    ins = ("INSERT INTO usage_events (kind, gpu_type, gpu_seconds, cost_usd, created_at) VALUES ('generate','A10',1,%s,"
           "(date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') + make_interval(secs => %s))")
    conn.execute(ins, (Decimal("0.500000"), -1))  # 1 s before UTC midnight: yesterday
    conn.execute(ins, (Decimal("0.250000"), 0))  # exactly midnight: today (web uses gte)
    conn.execute(ins, (Decimal("0.125000"), 1))
    assert queue_ops(conn).spent_today() == Decimal("0.375000")


def test_spent_today_counts_overhead_rows_with_null_user_and_job(conn):
    from clipcart_worker.cloud.ledger_repo import CloudRepo

    repo = CloudRepo(conn, worker_id="modal:h1:2")
    cost = repo.charge_overhead(135)
    row = conn.execute("SELECT * FROM usage_events").fetchone()
    assert row["kind"] == "generate" and row["user_id"] is None and row["job_id"] is None and row["gpu_type"] == "A10"
    assert repo.spent_today() == cost > 0
    assert repo.charge_overhead(0) == 0 and repo.charge_overhead(-3) == 0
    assert conn.execute("SELECT count(*)::int AS n FROM usage_events").fetchone()["n"] == 1


# ------------------------------------------------------------------ stale reset (Q-STALE)
def test_reset_modal_stale_boundary_and_scoping(conn):
    _, g_old, old = seed(conn, status="running", attempts=1, locked_by="modal:t:1", locked_age_s=905, gen_status="running")
    _, _, young = seed(conn, status="running", attempts=1, locked_by="modal:t:2", locked_age_s=880)
    _, _, upper = seed(conn, status="running", attempts=1, locked_by="MODAL:t:3", locked_age_s=5000)
    _, _, nocolon = seed(conn, status="running", attempts=1, locked_by="modalx:t:4", locked_age_s=5000)
    _, _, laptop = seed(conn, status="running", attempts=1, locked_by="LAPTOP-1:42", locked_age_s=5000)
    _, _, analyze = seed(conn, job_type="analyze_photos", status="running", attempts=1, locked_by="modal:t:5",
                         locked_age_s=5000)
    reset = queue_ops(conn).reset_modal_stale()
    assert [str(r["id"]) for r in reset] == [old]
    assert job(conn, old)["status"] == "waiting" and job(conn, old)["locked_by"] is None
    assert gen(conn, g_old)["status"] == "queued"
    for jid in (young, upper, nocolon, laptop, analyze):
        assert job(conn, jid)["status"] == "running", jid


def test_reset_modal_stale_out_of_attempts_fails_the_job(conn):
    """Runbook section 9 / sweep doc: stale modal jobs go back to waiting, or failed when out of attempts."""
    _, g, j = seed(conn, status="running", attempts=3, locked_by="modal:t:9", locked_age_s=2000, gen_status="running")
    queue_ops(conn).reset_modal_stale()
    assert job(conn, j)["status"] == "failed" and gen(conn, g)["status"] == "failed"


# ------------------------------------------------------------------ overdue (Q-OVER)
def test_fail_overdue_boundary_29_vs_31_minutes_and_exact_error_contract(conn):
    from clipcart_worker.cloud.constants import QUEUE_TIMEOUT_MIN

    _, g_in, inside = seed(conn, run_after_s=-29 * 60)
    _, g_out, overdue = seed(conn, run_after_s=-31 * 60)
    ids = queue_ops(conn).fail_overdue(QUEUE_TIMEOUT_MIN)
    assert ids == [overdue]
    j = job(conn, overdue)
    assert j["status"] == "failed" and j["finished_at"] is not None and j["locked_by"] is None
    assert j["result"] == {"error": {"code": "TIMEOUT", "reason": "queue_timeout"}}
    assert j["last_error"].startswith("TIMEOUT/queue_timeout: ")
    g = gen(conn, g_out)
    assert g["status"] == "failed" and g["error_code"] == "TIMEOUT"
    assert g["error_message"] == "No GPU worker picked this up within 30 minutes. Try again."
    assert g["completed_at"] is not None
    assert job(conn, inside)["status"] == "waiting" and gen(conn, g_in)["status"] == "queued"


def test_fail_overdue_never_touches_other_types_running_jobs_or_finished_generations(conn):
    _, _, analyze = seed(conn, job_type="analyze_photos", run_after_s=-90 * 60)
    _, _, running = seed(conn, status="running", attempts=1, locked_by="LAPTOP-1:1", locked_age_s=60, run_after_s=-90 * 60)
    _, g_cancel, cancel_job = seed(conn, run_after_s=-90 * 60, gen_status="canceled")
    ids = queue_ops(conn).fail_overdue(30)
    assert ids == [cancel_job]  # the job itself is waiting+overdue, so it is retired
    assert job(conn, analyze)["status"] == "waiting" and job(conn, running)["status"] == "running"
    assert gen(conn, g_cancel)["status"] == "canceled"  # only `queued` generations are failed


def test_fail_overdue_tolerates_garbage_payloads(conn):
    _, _, j1 = seed(conn, run_after_s=-60 * 60, payload={"generationId": "not-a-uuid"})
    _, _, j2 = seed(conn, run_after_s=-60 * 60, payload={})
    _, g3, j3 = seed(conn, run_after_s=-60 * 60)
    ids = set(queue_ops(conn).fail_overdue(30))
    assert ids == {j1, j2, j3}
    assert gen(conn, g3)["status"] == "failed"


def test_two_concurrent_sweeps_fail_each_overdue_job_exactly_once(scratch, conn):
    jobs = {seed(conn, run_after_s=-45 * 60)[2] for _ in range(6)}
    results: list[list[str]] = []
    errors: list[BaseException] = []

    def run():
        c = scratch["connect"]()
        try:
            results.append(queue_ops(c).fail_overdue(30))
        except BaseException as e:  # noqa: BLE001
            errors.append(e)
        finally:
            c.close()

    threads = [threading.Thread(target=run) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert errors == []
    flat = [i for r in results for i in r]
    assert sorted(flat) == sorted(jobs)  # every job failed exactly once across both sweeps


# ------------------------------------------------------------------ ledger (L-LEDGER, API Money)
def _claim(conn, clock):
    from clipcart_worker.cloud.ledger_repo import CloudRepo

    repo = CloudRepo(conn, worker_id="modal:h1:3", clock=clock)
    return repo, repo.claim()


class Clock:
    def __init__(self):
        self.t = 100.0

    def __call__(self):
        return self.t


def test_final_failure_writes_cost_from_ledger_in_camelcase_money_format(conn):
    from clipcart_local.policy import Failure

    uid, g, j = seed(conn)
    clk = Clock()
    repo, claimed = _claim(conn, clk)
    assert str(claimed["id"]) == j
    repo.pending_load_s = 40.0
    clk.t += 12.5
    status = repo.finish_failure(claimed, g, Failure("INTERNAL", "boom", "Something broke.", False), None)
    assert status == "failed"
    rows = conn.execute("SELECT * FROM usage_events WHERE job_id = %s", (j,)).fetchall()
    assert len(rows) == 1 and rows[0]["user_id"] == uid and rows[0]["kind"] == "generate"
    assert rows[0]["gpu_seconds"] == Decimal("52.500")
    res = job(conn, j)["result"]
    assert {"costUsd", "gpuSeconds", "gpuType", "pipeline"} <= set(res)
    assert not any("_" in k for k in res)  # camelCase keys only
    assert res["pipeline"] == "modal" and res["gpuType"] == "A10"
    assert MONEY.match(res["costUsd"]), res["costUsd"]
    assert Decimal(res["costUsd"]) == rows[0]["cost_usd"] == gen(conn, g)["cost_usd"]
    assert res["error"] == {"code": "INTERNAL", "reason": "boom"}  # merged, not replaced


def test_retry_charges_the_attempt_but_writes_no_cost(conn):
    from clipcart_local.policy import Failure

    _, g, j = seed(conn)
    repo, claimed = _claim(conn, Clock())
    assert repo.finish_failure(claimed, g, Failure("STORAGE_ERROR", "x", "m", True), timedelta(seconds=30)) == "waiting"
    assert conn.execute("SELECT count(*)::int AS n FROM usage_events WHERE job_id=%s", (j,)).fetchone()["n"] == 1
    assert job(conn, j)["result"] is None and gen(conn, g)["cost_usd"] is None


def test_release_restores_the_attempt_charges_once_and_requeues(conn):
    _, g, j = seed(conn, gen_status="queued")
    clk = Clock()
    repo, claimed = _claim(conn, clk)
    conn.execute("UPDATE generations SET status='running' WHERE id=%s", (g,))
    clk.t += 3
    repo.release(claimed, g)
    repo.release(claimed, g)  # a second release of the same attempt must not double charge
    jj = job(conn, j)
    assert jj["status"] == "waiting" and jj["attempts"] == 0 and jj["locked_by"] is None
    assert gen(conn, g)["status"] == "queued"
    assert conn.execute("SELECT count(*)::int AS n FROM usage_events WHERE job_id=%s", (j,)).fetchone()["n"] == 1


def test_finish_skipped_is_terminal_and_keeps_the_skip_reason(conn):
    _, g, j = seed(conn)
    repo, claimed = _claim(conn, Clock())
    repo.finish_skipped(claimed, "generation_canceled")
    res = job(conn, j)["result"]
    assert res["skipped"] == "generation_canceled" and res["pipeline"] == "modal" and MONEY.match(res["costUsd"])


# ------------------------------------------------------------------ requeue-modal (OPS)
def test_requeue_modal_flags_are_mutually_exclusive():
    from clipcart_local import ops

    called = []
    with pytest.raises(SystemExit) as ei:
        ops.main(["requeue-modal", "--dry-run", "--confirm-app-stopped"], connect=lambda _f: called.append(1))
    assert ei.value.code == 2 and called == []


def test_requeue_modal_default_is_dry_run_and_apply_never_fails_a_job(conn):
    from clipcart_local import ops

    _, g1, j1 = seed(conn, status="running", attempts=3, locked_by="modal:a:1", locked_age_s=10, gen_status="running")
    _, _, j_pct = seed(conn, status="running", attempts=1, locked_by="modal%:a:2", locked_age_s=10)
    _, _, lap = seed(conn, status="running", attempts=1, locked_by="LAPTOP:1", locked_age_s=10)

    class NoClose:
        def __init__(self, c):
            self.c = c

        def __getattr__(self, n):
            return getattr(self.c, n)

        def close(self):
            pass

    out = io.StringIO()
    assert ops.main(["requeue-modal"], connect=lambda _f: NoClose(conn), out=out) == 0
    assert job(conn, j1)["status"] == "running"  # no flag = dry run
    assert f"job_id={j1}" in out.getvalue() and f"job_id={lap}" not in out.getvalue()
    out = io.StringIO()
    assert ops.main(["requeue-modal", "--confirm-app-stopped"], connect=lambda _f: NoClose(conn), out=out) == 0
    jj = job(conn, j1)
    assert jj["status"] == "waiting" and jj["attempts"] == 2 and jj["finished_at"] is None
    assert gen(conn, g1)["status"] == "queued"
    assert job(conn, lap)["status"] == "running"
    assert job(conn, j_pct)["status"] == "running"  # 'modal%' is not the modal: prefix (LIKE escaped)
