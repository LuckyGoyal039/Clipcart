"""T3: CloudRepo on a scripted FakeConn: the exact ledger SQL, where it runs (which transaction) and when."""

from __future__ import annotations

import inspect
import uuid
from datetime import timedelta
from decimal import Decimal

import pytest
from cloud_helpers import FakeClock, FakeConn, FakeCursor

from clipcart_local import db as local_db
from clipcart_local.db import LostLock, PgRepo
from clipcart_local.policy import Failure

from clipcart_worker.cloud import costs, ledger_repo, queue_sql
from clipcart_worker.cloud.constants import GPU, LEDGER_KIND, PIPELINE, STALE_AFTER_S, WORKER_PREFIX
from clipcart_worker.cloud.ledger_repo import CloudRepo

GID = str(uuid.uuid4())
JID = str(uuid.uuid4())
FAIL_FINAL = Failure("INTERNAL", "unexpected_local", "boom", False)
FAIL_RETRY = Failure("STORAGE_ERROR", "upload_failed", "retry", True)


def _job(attempts: int = 1) -> dict:
    return {"id": JID, "type": "generate", "status": "running", "payload": {"generationId": GID},
            "attempts": attempts, "max_attempts": 3}


def make(lost: bool = False, claim_rows: list | None = None):
    def script(sql, params):
        if sql is local_db.CLAIM_SQL:
            return FakeCursor(claim_rows if claim_rows is not None else [_job()])
        if lost and sql.lstrip().startswith("UPDATE jobs SET status = 'done'"):
            return FakeCursor([], rowcount=0)
        if lost and sql.lstrip().startswith("UPDATE jobs SET status = 'failed'"):
            return FakeCursor([], rowcount=0)
        return None

    conn = FakeConn(script)
    clock = FakeClock(100)
    repo = CloudRepo(conn, clock=clock)
    return repo, conn, clock


def _inserts(conn):
    return [e for e in conn.log if e["sql"] is ledger_repo.INSERT_USAGE_SQL]


IMAGE = {"position": 0, "seed": 1, "storage_key": "k", "thumb_key": "t", "width": 1, "height": 1,
         "face_detected": True, "arcface_score": 0.5}


def _gen_args():
    """PgRepo.finish_success(job, gen, stats, partial=None): images are saved before, one by one (save_image)."""
    gen = {"id": GID, "user_id": "u1"}
    stats = {"runMs": 1, "coldStartMs": 0, "gpuType": GPU, "jobResult": {"generationId": GID}}
    return gen, stats


def test_worker_id_prefix(monkeypatch):
    repo, _, _ = make()
    assert repo.worker_id.startswith(WORKER_PREFIX) and repo.worker_id.startswith("modal:local:")
    monkeypatch.setenv("MODAL_TASK_ID", "ta-01ABC")
    assert CloudRepo(FakeConn()).worker_id.startswith("modal:ta-01ABC:")
    assert queue_sql.modal_worker_id({"MODAL_TASK_ID": "ta-9"}).startswith("modal:ta-9:")


def test_every_usage_insert_binds_the_ledger_kind():
    for sql in (ledger_repo.INSERT_USAGE_SQL, ledger_repo.INSERT_OVERHEAD_SQL):
        assert "%(kind)s" in sql and "'generate'" not in sql
    repo, conn, clock = make()
    job = repo.claim()
    repo.finish_success(job, *_gen_args())
    repo.charge_overhead(12.5)
    rows = [e for e in conn.log if e["sql"] in (ledger_repo.INSERT_USAGE_SQL, ledger_repo.INSERT_OVERHEAD_SQL)]
    assert len(rows) == 2
    assert all(e["params"]["kind"] == LEDGER_KIND == "generate" and e["params"]["gpu"] == GPU for e in rows)
    over = rows[1]["params"]
    assert "job" not in over and "gid" not in over  # NULL user and job
    assert over["secs"] == Decimal("12.500") and over["cost"] == costs.cost_of(12.5)


def test_success_ledger_and_cost_run_inside_the_finish_transaction():
    repo, conn, clock = make()
    job = repo.claim()
    clock.advance(42)
    assert repo.finish_success(job, *_gen_args()) is True
    done = conn.matching("UPDATE jobs SET status = 'done'")[0]
    ins = _inserts(conn)[0]
    gen_cost = next(e for e in conn.log if e["sql"] is ledger_repo.SET_GENERATION_COST_SQL)
    job_cost = next(e for e in conn.log if e["sql"] is ledger_repo.SET_JOB_RESULT_COST_SQL)
    assert done["tx"] != 0 and done["tx"] == ins["tx"] == gen_cost["tx"] == job_cost["tx"]
    assert conn.events == ["begin1", "begin2", "commit2", "commit1"]
    assert ins["params"]["secs"] == Decimal("42.000") and ins["params"]["cost"] == costs.cost_of(42)
    assert ins["params"]["job"] == JID and ins["params"]["gid"] == GID
    # one sum feeds both: generations.cost_usd and jobs.result
    for e in (gen_cost, job_cost):
        assert "FROM usage_events WHERE job_id = %(job)s" in e["sql"] and e["params"]["job"] == JID
    for key in ("'costUsd'", "'gpuSeconds'", "'gpuType'", "'pipeline'"):
        assert key in ledger_repo.SET_JOB_RESULT_COST_SQL
    assert job_cost["params"]["pipeline"] == PIPELINE == "modal" and job_cost["params"]["gpu"] == "L4"
    assert repo.current_job is None and repo.charged_seconds == 42


def test_final_failure_sets_cost_but_retry_does_not():
    repo, conn, clock = make()
    job = repo.claim()
    assert repo.finish_failure(job, GID, FAIL_RETRY, timedelta(seconds=60)) == "waiting"
    assert len(_inserts(conn)) == 1
    assert not [e for e in conn.log if e["sql"] in (ledger_repo.SET_GENERATION_COST_SQL, ledger_repo.SET_JOB_RESULT_COST_SQL)]

    repo2, conn2, _ = make()
    job2 = repo2.claim()
    assert repo2.finish_failure(job2, GID, FAIL_FINAL, None) == "failed"
    ins = _inserts(conn2)[0]
    costs_ = [e for e in conn2.log if e["sql"] in (ledger_repo.SET_GENERATION_COST_SQL, ledger_repo.SET_JOB_RESULT_COST_SQL)]
    assert len(costs_) == 2 and all(e["tx"] == ins["tx"] != 0 for e in costs_)


def test_skipped_is_terminal_and_charged():
    repo, conn, _ = make()
    job = repo.claim()
    repo.finish_skipped(job, "generation_canceled")
    assert len(_inserts(conn)) == 1
    assert any(e["sql"] is ledger_repo.SET_JOB_RESULT_COST_SQL for e in conn.log)


@pytest.mark.parametrize("which", ["success", "failure"])
def test_lost_lock_charges_in_its_own_transaction_then_reraises(which):
    repo, conn, clock = make(lost=True)
    job = repo.claim()
    clock.advance(7)
    with pytest.raises(LostLock):
        if which == "success":
            repo.finish_success(job, *_gen_args())
        else:
            repo.finish_failure(job, GID, FAIL_FINAL, None)
    ins = _inserts(conn)
    assert len(ins) == 1 and ins[0]["params"]["secs"] == Decimal("7.000")
    # the finish transaction rolled back; the charge has its own (later) transaction
    assert conn.events == ["begin1", "begin2", "rollback2", "rollback1", "begin1", "commit1"]
    finish_tx = conn.matching("UPDATE jobs SET status")[0]["tx"]
    assert ins[0]["tx"] != finish_tx and ins[0]["tx"] != 0
    assert not [e for e in conn.log if e["sql"] is ledger_repo.SET_JOB_RESULT_COST_SQL]


def test_an_attempt_is_charged_once_and_load_seconds_once():
    repo, conn, clock = make()
    repo.pending_load_s = 30.0
    job = repo.claim()
    clock.advance(10)
    repo.finish_failure(job, GID, FAIL_RETRY, timedelta(seconds=60))
    repo.finish_skipped(job, "again")  # same attempt key: not charged twice
    repo.release(job, GID)
    ins = _inserts(conn)
    assert len(ins) == 1 and ins[0]["params"]["secs"] == Decimal("40.000")
    assert repo.pending_load_s == 0 and repo.charged_seconds == 40

    def claim2(sql, params):
        if sql is local_db.CLAIM_SQL:
            return FakeCursor([_job(attempts=2)])
        return None

    conn.script = claim2
    job2 = repo.claim()
    clock.advance(5)
    repo.finish_success(job2, *_gen_args())
    ins = _inserts(conn)
    assert len(ins) == 2 and ins[1]["params"]["secs"] == Decimal("5.000")  # no load seconds again


def test_release_charges_after_giving_the_job_back():
    repo, conn, clock = make()
    job = repo.claim()
    clock.advance(3)
    repo.release(job, GID)
    rel = conn.matching("attempts = GREATEST(0, attempts - 1)")[0]
    ins = _inserts(conn)[0]
    assert rel["tx"] != ins["tx"] and conn.log.index(rel) < conn.log.index(ins)
    assert ins["params"]["secs"] == Decimal("3.000")


def test_charge_failure_inside_lost_lock_path_still_reraises_lost_lock(capsys):
    repo, conn, _ = make(lost=True)
    original = conn.script

    def script(sql, params):
        if sql is ledger_repo.INSERT_USAGE_SQL:
            raise RuntimeError("db down")
        return original(sql, params)

    conn.script = script
    job = repo.claim()
    with pytest.raises(LostLock):
        repo.finish_success(job, *_gen_args())
    assert "ledger_write_failed" in capsys.readouterr().err
    assert repo.charged == set()  # not committed: its seconds land in the overhead row


def test_overhead_skipped_when_not_positive():
    repo, conn, _ = make()
    assert repo.charge_overhead(0) == 0 and repo.charge_overhead(-3) == 0
    assert not [e for e in conn.log if e["sql"] is ledger_repo.INSERT_OVERHEAD_SQL]


def test_invalid_generation_id_binds_null():
    repo, conn, _ = make(claim_rows=[{**_job(), "payload": {"generationId": "not-a-uuid"}}])
    job = repo.claim()
    repo.finish_skipped(job, "x")
    assert _inserts(conn)[0]["params"]["gid"] is None
    assert not [e for e in conn.log if e["sql"] is ledger_repo.SET_GENERATION_COST_SQL]


def test_empty_claim_sets_last_claim_empty():
    repo, _, _ = make(claim_rows=[])
    assert repo.claim() is None and repo.last_claim_empty is True and repo.current_job is None


def test_overrides_pass_through_and_exist_on_pgrepo():
    for name in ("claim", "finish_success", "finish_failure", "finish_skipped", "release", "save_image"):
        assert callable(getattr(PgRepo, name)), name
    for name in ("finish_success", "finish_failure", "finish_skipped", "release", "save_image"):
        params = list(inspect.signature(getattr(PgRepo, name)).parameters)
        assert params[:2] == ["self", "job"], name
        sig = inspect.signature(getattr(CloudRepo, name))
        kinds = {p.kind for p in sig.parameters.values()}
        assert inspect.Parameter.VAR_POSITIONAL in kinds and inspect.Parameter.VAR_KEYWORD in kinds
    repo, conn, _ = make()
    job = repo.claim()
    assert repo.finish_failure(job, generation_id=GID, failure=FAIL_FINAL, retry_delay=None) == "failed"


def test_queue_ops_sql_shapes():
    def script(sql, params):
        if sql is queue_sql.RUNNABLE_SQL:
            return FakeCursor([{"n": 3}])
        if sql is queue_sql.NEXT_DUE_SQL:
            return FakeCursor([{"s": None if params["secs"] < 10 else 42.5}])
        if sql is queue_sql.SPENT_TODAY_SQL:
            return FakeCursor([{"usd": Decimal("0.5")}])
        if sql is queue_sql.FAIL_OVERDUE_JOBS_SQL:
            return FakeCursor([{"id": "j1", "payload": {"generationId": GID}}, {"id": "j2", "payload": {}}])
        return FakeCursor([])

    conn = FakeConn(script)
    repo = queue_sql.QueueOps(conn)
    assert repo.runnable_count() == 3
    assert repo.next_due_within(5) is None and repo.next_due_within(130) == 42.5
    assert repo.spent_today() == Decimal("0.5")
    assert "date_trunc('day', now() AT TIME ZONE 'UTC')" in queue_sql.SPENT_TODAY_SQL
    assert repo.fail_overdue(30) == ["j1", "j2"]
    jobs_upd = conn.matching("WITH overdue AS")[0]
    gens_upd = conn.matching("UPDATE generations SET status = 'failed'")[0]
    assert jobs_upd["tx"] == gens_upd["tx"] != 0
    assert "FOR UPDATE SKIP LOCKED" in jobs_upd["sql"] and "type = 'generate'" in jobs_upd["sql"]
    assert jobs_upd["params"]["mins"] == 30 and "queue_timeout" in jobs_upd["params"]["result"]
    assert gens_upd["params"]["ids"] == [GID] and "status = 'queued'" in gens_upd["sql"]
    assert "within 30 minutes" in gens_upd["params"]["msg"]
    for sql in (queue_sql.RUNNABLE_SQL, queue_sql.NEXT_DUE_SQL):
        assert "type = ANY(%(types)s)" in sql and "status = 'waiting'" in sql
    assert all(e["params"]["types"] == ["generate"] for e in conn.log
               if e["sql"] in (queue_sql.RUNNABLE_SQL, queue_sql.NEXT_DUE_SQL))
    repo.reset_modal_stale()
    stale = conn.matching("UPDATE jobs SET")[-1]
    assert stale["params"]["prefix"] == "modal:%" and stale["params"]["age"] == timedelta(seconds=STALE_AFTER_S)
    # Generate-only: either spelled out, or PgRepo's job-type filter pinned to ["generate"] (track A).
    assert "type = 'generate'" in stale["sql"] or (
        "type = ANY(%(types)s)" in stale["sql"] and list(stale["params"]["types"]) == ["generate"])


# ------------------------------------------------------------------ multi-image (track B interface)
@pytest.fixture
def fake_psycopg(monkeypatch):
    """PgRepo.save_image imports psycopg for its FK error class; the workspace venv has no psycopg."""
    import sys
    from types import ModuleType

    mod = ModuleType("psycopg")
    errors = ModuleType("psycopg.errors")

    class ForeignKeyViolation(Exception):
        pass

    errors.ForeignKeyViolation = ForeignKeyViolation
    mod.errors = errors
    monkeypatch.setitem(sys.modules, "psycopg", mod)
    monkeypatch.setitem(sys.modules, "psycopg.errors", errors)
    return mod


def test_save_image_is_a_heartbeat_not_a_charge(fake_psycopg):
    repo, conn, clock = make()
    repo.pending_load_s = 9.0
    job = repo.claim()
    for pos in range(4):
        clock.advance(10)
        repo.save_image(job, GID, {**IMAGE, "position": pos})
    assert _inserts(conn) == [] and repo.current_job is not None and repo.pending_load_s == 9.0
    assert len(conn.matching("UPDATE jobs SET locked_at = now()")) == 4
    repo.finish_success(job, *_gen_args())
    ins = _inserts(conn)
    assert len(ins) == 1 and ins[0]["params"]["secs"] == Decimal("49.000")  # 4 images x 10 s + load, once


def test_save_image_lost_lock_charges_alone_once_and_reraises(fake_psycopg):
    def script(sql, params):
        if sql is local_db.CLAIM_SQL:
            return FakeCursor([_job()])
        if sql.startswith("UPDATE jobs SET locked_at = now()"):
            return FakeCursor([], rowcount=0)
        return None

    conn = FakeConn(script)
    clock = FakeClock(0)
    repo = CloudRepo(conn, clock=clock)
    job = repo.claim()
    clock.advance(12)
    with pytest.raises(LostLock):
        repo.save_image(job, GID, IMAGE)
    ins = _inserts(conn)
    assert len(ins) == 1 and ins[0]["params"]["secs"] == Decimal("12.000") and ins[0]["tx"] != 0
    with pytest.raises(LostLock):
        repo.save_image(job, GID, IMAGE)  # the same attempt is never charged twice
    assert len(_inserts(conn)) == 1


def test_partial_success_is_terminal_and_sets_the_cost():
    repo, conn, clock = make()
    job = repo.claim()
    clock.advance(30)
    partial = Failure("GPU_OUT_OF_MEMORY", "cuda_oom", "Made 2 of 4 images.", False)
    assert repo.finish_success(job, *_gen_args(), partial) is True
    done = conn.matching("UPDATE jobs SET status = 'done'")[0]
    assert done["params"][1] == partial.last_error  # B's partial rule is passed through untouched
    costs_ = [e for e in conn.log if e["sql"] in (ledger_repo.SET_GENERATION_COST_SQL, ledger_repo.SET_JOB_RESULT_COST_SQL)]
    assert len(costs_) == 2 and all(e["tx"] == done["tx"] for e in costs_)



def test_cloud_claim_is_generate_only():
    """The cloud worker only claims generate jobs (its ledger kind, runnable count and sweep are generate-only).
    Tripwire for track A (analyze_photos + a job-type filter on the claim): whatever the claim looks like after
    that merge, the SQL the cloud repo sends must still select type 'generate' only."""
    repo, conn, _ = make()
    repo.claim()
    claim = conn.log[-1]
    types = (claim["params"] or {}).get("types") if isinstance(claim["params"], dict) else None
    if types is not None:
        assert list(types) == ["generate"], types
    else:
        assert "type = 'generate'" in claim["sql"] and "analyze_photos" not in claim["sql"]


def test_claim_scope_adds_the_email_rule_to_every_queue_query():
    from clipcart_worker.cloud.constants import ANALYZE_POOL

    assert queue_sql.scoped(queue_sql.RUNNABLE_SQL, None) is queue_sql.RUNNABLE_SQL  # unset: the very same text
    conn = FakeConn(lambda sql, params: FakeCursor([{"n": 1, "s": None, "type": "generate", "id": "j", "payload": {}}]))
    repo = queue_sql.QueueOps(conn, pool=ANALYZE_POOL, email_like="e2e-cf-%@test.clipcart.local")
    repo.runnable_count()
    repo.next_due_within(10)
    repo.runnable_by_pool()
    repo.fail_overdue(30)
    repo.fail_overdue_analyze(30)
    repo.fail_waiting(queue_sql.BUDGET_EXHAUSTED, ("generate",))
    repo.fail_overdue_videos(30)
    jobs_sql = [e for e in conn.log if "FROM jobs" in e["sql"]]
    assert len(jobs_sql) == 7
    for e in jobs_sql:
        assert "u.email LIKE %(email)s::text" in e["sql"] and e["params"]["email"] == "e2e-cf-%@test.clipcart.local"
        # the scope sits in the jobs selection, before the status rule
        assert e["sql"].index("u.email LIKE") < e["sql"].index("status = 'waiting'")
    assert repo.for_pool(ANALYZE_POOL).email_like == repo.email_like


def test_claim_scope_is_refused_in_production():
    from clipcart_worker.cloud.settings import CloudConfigError, CloudSettings

    s = CloudSettings.from_environ({"CLIPCART_ENV": "prod", "CLIPCART_MODAL_ENV": "main", "CLAIM_EMAIL_LIKE": "x%"})
    with pytest.raises(CloudConfigError):
        s.check_stage()
    CloudSettings.from_environ({"CLIPCART_ENV": "dev", "CLIPCART_MODAL_ENV": "dev", "CLAIM_EMAIL_LIKE": "x%"}).check_stage()


def test_delete_expired_guests_sql_deletes_jobs_then_the_guest_users_in_one_statement():
    conn = FakeConn(lambda sql, params: FakeCursor([{"id": "guest1"}]) if 'DELETE FROM "user"' in sql else None)
    repo = queue_sql.QueueOps(conn)
    assert repo.delete_expired_guests(24, 50) == ["guest1"]
    (e,) = [x for x in conn.log if 'DELETE FROM "user"' in x["sql"]]
    assert e["params"] == {"hours": 24, "limit": 50, "email": None} and e["depth"] == 1
    assert "is_anonymous = true" in e["sql"] and "DELETE FROM jobs" in e["sql"] and "{scope}" not in e["sql"]
    assert "email LIKE" not in e["sql"]
    # a dev claim scope only ever deletes guests whose email matches
    scoped = queue_sql.QueueOps(conn, email_like="e2e-%")
    scoped.delete_expired_guests()
    assert "AND email LIKE %(email)s::text" in conn.log[-1]["sql"] and conn.log[-1]["params"]["email"] == "e2e-%"
    assert conn.log[-1]["params"]["hours"] == 24
