"""M4 training SQL (train_sql.py): scoping rules read off the statements, and TrainQueue's transactions on a
scripted connection (no DB)."""

from __future__ import annotations

import json
import re
from decimal import Decimal

import pytest
from cloud_helpers import FakeConn, FakeCursor

from clipcart_local.db import LostLock
from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import train_sql as t

JOB = {"id": "j1", "payload": {"loraId": "33333333-3333-4333-8333-333333333333", "userId": "u1"}}
LORA = "33333333-3333-4333-8333-333333333333"
LEDGER = {"gpu": "A10", "secs": Decimal("10.000"), "cost": Decimal("0.003368")}


def _all_sql() -> dict[str, str]:
    return {n: v for n, v in vars(t).items() if n.endswith("_SQL") and isinstance(v, str)}


def test_every_jobs_update_is_scoped_to_train_lora():
    for name, sql in _all_sql().items():
        if re.search(r"UPDATE jobs", sql) or "FROM jobs" in sql:
            assert "train_lora" in sql, name


def test_every_update_after_the_claim_is_scoped_by_locked_by():
    for name in ("SKIP_SQL", "HEARTBEAT_SQL", "PROGRESS_SQL", "FINISH_JOB_OK_SQL", "FINISH_JOB_FAIL_SQL"):
        sql = getattr(t, name)
        assert "locked_by = %(worker)s" in sql and "status = 'running'" in sql, name
    assert "FOR UPDATE SKIP LOCKED" in t.CLAIM_TRAIN_SQL and "id = %(job)s" in t.CLAIM_TRAIN_SQL
    assert "locked_by LIKE %(prefix)s" in t.RESET_STALE_TRAIN_SQL


def test_lora_state_machine_guards():
    assert "status = 'queued'" in t.START_SQL and "'training'" in t.START_SQL
    assert "status = 'training'" in t.FINISH_LORA_OK_SQL and "status = 'training'" in t.PROGRESS_SQL
    assert "status IN ('queued', 'training')" in t.FAIL_LORA_SQL
    assert "('queued', 'training', 'ready')" in t.LIVE_LORA_IDS_SQL


def test_training_photos_exclude_holdouts_and_other_characters():
    sql = t.TRAIN_PHOTOS_SQL
    assert "status = 'accepted'" in sql and "role <> 'holdout'" in sql and "character_id = %(char)s" in sql
    assert "array_position" in sql


def test_generate_queue_sql_never_sees_trainings():
    from clipcart_local import db
    from clipcart_worker.cloud import queue_sql
    from clipcart_worker.cloud.queue_sql import QueueOps

    # the laptop claims only the types it was given (generate, analyze_photos), never train_lora
    assert "type = ANY(%(types)s)" in db.CLAIM_SQL and "train_lora" not in db.JOB_TYPES
    assert list(QueueOps(None).types) == ["generate"]  # the Modal generate worker claims generate jobs only
    for sql in (queue_sql.RUNNABLE_SQL, queue_sql.NEXT_DUE_SQL):  # scoped by the pool's types (never train_lora)
        assert "type = ANY(%(types)s)" in sql
    assert all("train_lora" not in p.types for p in c.POOLS)
    assert "type = 'generate'" in queue_sql.FAIL_OVERDUE_JOBS_SQL
    assert t.train_worker_id({"MODAL_TASK_ID": "ta-1"}).startswith("modal-train:ta-1:")
    assert not t.train_worker_id({}).startswith(c.WORKER_PREFIX)


def test_ledger_kind_is_allowed_by_the_schema():
    from pathlib import Path

    schema = (Path(c.PYTHON_DIR).parent / "apps/web/src/db/migrations/0001_init_schema.sql").read_text(encoding="utf-8")
    assert f"'{c.TRAIN_LEDGER_KIND}'" in re.search(r'"usage_events_kind_check" CHECK \(([^\n]*)\)', schema).group(1)


def _queue(script=None) -> tuple[t.TrainQueue, FakeConn]:
    conn = FakeConn(script)
    return t.TrainQueue(conn, "modal-train:x:1"), conn


def test_finish_ok_is_one_transaction_with_the_ledger_row():
    q, conn = _queue()
    q.finish_ok(JOB, LORA, path="u/u1/c/c/l.safetensors", train_seconds=12, cost=Decimal("0.003368"),
                result={"costUsd": "0.003368"}, ledger=LEDGER)
    stmts = [e for e in conn.log]
    assert [s["sql"] for s in stmts] == [t.FINISH_JOB_OK_SQL, t.FINISH_LORA_OK_SQL, t.INSERT_TRAIN_USAGE_SQL]
    assert len({s["tx"] for s in stmts}) == 1 and stmts[0]["tx"] != 0
    assert stmts[1]["params"]["cost"] == Decimal("0.0034")  # numeric(10,4), rounded up
    led = stmts[2]["params"]
    assert led["kind"] == "train_lora" and led["user"] == "u1" and led["job"] == "j1"
    assert json.loads(stmts[0]["params"]["result"]) == {"costUsd": "0.003368"}


def test_finish_ok_zero_rows_raise_and_roll_back():
    q, conn = _queue(lambda sql, p: FakeCursor(rowcount=0) if sql is t.FINISH_JOB_OK_SQL else None)
    with pytest.raises(LostLock):
        q.finish_ok(JOB, LORA, path="p", train_seconds=1, cost=Decimal(0), result={}, ledger=LEDGER)
    assert "rollback1" in conn.events
    q, conn = _queue(lambda sql, p: FakeCursor(rowcount=0) if sql is t.FINISH_LORA_OK_SQL else None)
    with pytest.raises(t.LoraGone):
        q.finish_ok(JOB, LORA, path="p", train_seconds=1, cost=Decimal(0), result={}, ledger=LEDGER)
    assert not conn.matching("INSERT INTO usage_events") or "rollback1" in conn.events


def test_finish_fail_records_code_and_ledger():
    q, conn = _queue()
    q.finish_fail(JOB, LORA, code="GPU_OUT_OF_MEMORY", reason="cuda_oom", message="oom", train_seconds=3,
                  cost=Decimal("0.001"), result={"pipeline": "modal"}, ledger=LEDGER)
    sqls = [e["sql"] for e in conn.log]
    assert sqls == [t.FINISH_JOB_FAIL_SQL, t.FAIL_LORA_SQL, t.INSERT_TRAIN_USAGE_SQL]
    p = conn.log[0]["params"]
    assert p["err"].startswith("GPU_OUT_OF_MEMORY/cuda_oom") and json.loads(p["result"])["error"]["reason"] == "cuda_oom"
    assert conn.log[1]["params"]["ids"] == [LORA] and conn.log[1]["params"]["code"] == "GPU_OUT_OF_MEMORY"


def test_progress_and_heartbeat_zero_rows_mean_lost_lock():
    q, _ = _queue(lambda sql, p: FakeCursor(rowcount=0))
    with pytest.raises(LostLock):
        q.progress(JOB, LORA, 5)
    with pytest.raises(LostLock):
        q.heartbeat(JOB)


def test_waiting_train_reads_the_reserve_with_a_fallback():
    def script(sql, p):
        if sql is t.WAITING_TRAIN_SQL:
            assert p["fallback"] == c.TRAIN_RESERVE_FALLBACK_USD
            return FakeCursor([{"job_id": "j", "lora_id": LORA, "preset": "quick", "reserve_usd": Decimal("0.508011")}])
        return None

    q, _ = _queue(script)
    w = q.waiting_train()
    assert w == t.WaitingTrain("j", LORA, "quick", Decimal("0.508011"))
    q2, _ = _queue(lambda sql, p: FakeCursor([]))
    assert q2.waiting_train() is None


def test_sweep_statements_fail_the_loras_of_failed_jobs():
    rows = [{"id": "j1", "payload": {"loraId": LORA}}, {"id": "j2", "payload": {"loraId": "not-a-uuid"}}]
    q, conn = _queue(lambda sql, p: FakeCursor(rows) if sql in (t.RESET_STALE_TRAIN_SQL, t.FAIL_OVERDUE_TRAIN_SQL,
                                                                 t.FAIL_TRAIN_QUEUE_SQL) else None)
    assert q.reset_stale() == ["j1", "j2"]
    assert conn.log[-1]["sql"] is t.FAIL_LORA_SQL and conn.log[-1]["params"]["ids"] == [LORA]
    assert conn.log[-1]["params"]["code"] == "WORKER_CRASHED"
    assert conn.log[0]["params"]["prefix"] == "modal-train:%"
    assert q.fail_overdue() == ["j1", "j2"] and conn.log[-1]["params"]["code"] == "TIMEOUT"
    assert q.fail_queue() == ["j1", "j2"]
