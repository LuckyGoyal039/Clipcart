"""Hostile: text contracts between the sweeper, the worker and the cloud worker (plan §1.2, §4, §5
test_sweeper_contract). No DB."""

from __future__ import annotations

import re
from pathlib import Path

from clipcart_local import db as DB
from clipcart_local import sweeper_sql as Q

WT = Path(__file__).resolve().parents[4]


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip()


def test_overdue_sql_is_verbatim_modal_text_and_constants():
    from clipcart_worker.cloud import queue_sql as M

    assert norm(Q.FAIL_OVERDUE_JOBS_SQL) == norm(M.FAIL_OVERDUE_JOBS_SQL)
    assert norm(Q.FAIL_OVERDUE_GENERATIONS_SQL) == norm(M.FAIL_OVERDUE_GENERATIONS_SQL)
    assert (Q.QUEUE_TIMEOUT_CODE, Q.QUEUE_TIMEOUT_REASON, Q.QUEUE_TIMEOUT_MESSAGE) == (
        M.QUEUE_TIMEOUT_CODE, M.QUEUE_TIMEOUT_REASON, M.QUEUE_TIMEOUT_MESSAGE)
    assert Q.QUEUE_TIMEOUT_MIN == 30
    assert "LIMIT" not in Q.FAIL_OVERDUE_JOBS_SQL.upper()


def test_cloud_claim_stays_generate_only():
    from clipcart_worker.cloud.queue_sql import QueueOps

    class C:
        def execute(self, *a, **k):  # never called
            raise AssertionError("no SQL expected")

    q = QueueOps(C(), worker_id="modal:t:1")
    assert q.types == ["generate"]


def test_cloud_claim_params_send_generate_only(monkeypatch):
    from clipcart_worker.cloud.queue_sql import QueueOps

    seen = {}

    class Cur:
        def fetchone(self):
            return None

    class C:
        def execute(self, sql, params=None):
            seen["sql"], seen["params"] = sql, params
            return Cur()

        def transaction(self):
            raise AssertionError("a generate-only claim must not take the analyze claim lock")

    QueueOps(C(), worker_id="modal:t:1").claim()
    assert seen["params"]["types"] == ["generate"]


def test_reset_stale_strings_identical_in_db_py_and_sweeper():
    text = (WT / "ai_worker" / "local_gpu" / "src" / "clipcart_local" / "db.py").read_text(encoding="utf-8")
    text = re.sub(r'"\s*\n\s*"', "", text)  # join adjacent Python string literals
    assert Q.WORKER_LOST_ERROR in text and Q.WORKER_LOST_ERROR in Q.STUCK_SQL
    assert norm(Q.REQUEUE_GENERATION_SQL) in norm(text)
    assert norm(Q.FAIL_GENERATION_SQL) in norm(text)
    # the SET list of reset_stale, unchanged
    for line in Q._RESET_SET.strip().splitlines():
        assert norm(line) in norm(text), line


def test_stuck_sql_scoping_clauses():
    for sql in (Q.STUCK_SQL, Q.STUCK_SQL_NO_HB):
        n = norm(sql)
        assert "j.type = 'generate'" in n
        assert "NOT LIKE 'modal:%%'" in n
        assert "j.locked_by <> %(me)s" in n
        assert "j.status = 'running'" in n
        assert "FOR UPDATE OF j SKIP LOCKED" in n
        assert "LIMIT 50" in n
        assert "COALESCE(g.updated_at, j.locked_at) < now() - interval '10 minutes'" in n
    n = norm(Q.STUCK_SQL)
    assert "h.worker_id = j.locked_by" in n and "interval '120 seconds'" in n and "interval '90 minutes'" in n


def test_all_time_comparisons_use_db_time_not_client_clock():
    """Clock skew: every age rule is computed with now() in Postgres; no Python timestamps are passed in."""
    for sql in (Q.STUCK_SQL, Q.STUCK_SQL_NO_HB, Q.FAIL_OVERDUE_JOBS_SQL, Q.PENDING_UPLOADS_SQL, Q.PRUNE_HEARTBEATS_SQL):
        params = set(re.findall(r"%\((\w+)\)s", sql))
        assert params <= {"me", "mins", "err", "result"}, params
        assert "now()" in sql


def test_pending_uploads_sql_shape():
    n = norm(Q.PENDING_UPLOADS_SQL)
    assert "status = 'pending_upload'" in n and "interval '1 day'" in n and "LIMIT 200" in n
    assert "FOR UPDATE SKIP LOCKED" in n
    assert norm(Q.DELETE_PENDING_UPLOAD_SQL).endswith("status = 'pending_upload'")


def test_heartbeat_table_not_in_worker_required_tables():
    """Plan §0.1: the table is not added to TABLES in db.py, so a missing table never blocks the worker."""
    assert "worker_heartbeats" not in DB.TABLES


def test_key_regex_matches_app_and_worker_key_builders():
    """Plan §5: the key regexes match policy.image_key/thumb_key and storage.ts keys.photo."""
    import uuid

    from clipcart_local import policy
    from clipcart_local import sweeper as S

    uid, cid, gid = "AbCdEfGh12345678abcdEFGH", str(uuid.uuid4()), str(uuid.uuid4())
    for i in range(4):
        assert S.parse_key(policy.image_key(uid, cid, gid, i))[0] == "generation"
        assert S.parse_key(policy.thumb_key(uid, cid, gid, i))[0] == "generation"
    ts = (WT / "apps" / "web" / "src" / "server" / "storage.ts").read_text(encoding="utf-8")
    assert "photos/" in ts
