"""QA (hostile round 4): malformed job payloads must fail that one job, never the worker or other jobs."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from clipcart_local.db import PgRepo, is_uuid
from clipcart_local.worker import EXIT_OK, StopFlag, run_loop
from conftest import GEN, JOB, FakeRepo

GID = "0b8d3a52-5d55-4b8e-9b1c-3f6f0c1d2e3f"


class UuidCastError(Exception):
    """What Postgres raises for `uuid_column = 'not-a-uuid'` (InvalidTextRepresentation): the statement and its
    whole transaction abort."""


@pytest.mark.parametrize("payload", [["generationId", GEN], "gen-1", 42, None, {"generationId": 7},
                                     {"generationId": ["x"]}])
def test_a_malformed_payload_fails_the_job_and_the_loop_goes_on(runtime, payload):
    repo = FakeRepo()
    repo.add()
    repo.jobs[JOB]["payload"] = payload
    runtime.repo = repo
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    j = repo.jobs[JOB]
    assert j["status"] == "failed", j
    assert repo.generations[GEN]["status"] == "queued"  # someone else's generation is never touched


class ScriptedConn:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows
        self.sql: list[tuple[str, Any]] = []

    def execute(self, sql: str, params: Any = None) -> Any:
        self.sql.append((sql, params))
        if "generations" in sql and isinstance(params, tuple) and not is_uuid(params[-1]):
            raise UuidCastError(str(params[-1]))
        rows = self.rows if "RETURNING" in sql else []
        return SimpleNamespace(fetchone=lambda: rows[0] if rows else None, fetchall=lambda: rows,
                               rowcount=max(1, len(rows)))

    def transaction(self) -> Any:
        import contextlib

        return contextlib.nullcontext()


def test_reset_survives_malformed_payload_rows():
    """reset_stale / reset_own_orphans: one malformed row (a list payload, a non-uuid id) must not abort the reset
    of every other stuck job (the cast error rolls the whole transaction back, at every startup)."""
    rows = [
        {"id": "j1", "type": "generate", "status": "waiting", "payload": ["oops"]},
        {"id": "j2", "type": "generate", "status": "failed", "payload": {"generationId": "nope"}},
        {"id": "j3", "type": "generate", "status": "waiting", "payload": {"generationId": GID}},
        {"id": "j4", "type": "analyze_photos", "status": "failed", "payload": "x"},
    ]
    conn = ScriptedConn(rows)
    assert len(PgRepo(conn, "host:1").reset_stale("host:")) == 4
    gen_writes = [p for s, p in conn.sql if "generations" in s]
    assert gen_writes == [(GID,)]
    conn = ScriptedConn(rows)
    assert len(PgRepo(conn, "host:1").reset_own_orphans()) == 4
    s, p = conn.sql[0]
    assert "locked_by = %(me)s" in s and p["me"] == "host:1" and "LIKE" not in s


def test_finish_failure_and_release_skip_a_malformed_generation_id():
    conn = ScriptedConn([])
    repo = PgRepo(conn, "host:1")
    from clipcart_local.policy import worker_failure

    assert repo.finish_failure({"id": "j"}, "not-a-uuid", worker_failure(), None) == "failed"
    repo.release({"id": "j"}, "x")
    assert not any("generations" in s for s, _ in conn.sql)
    assert repo.load_generation("nope") is None and conn.sql[-1][0].lstrip().startswith("UPDATE jobs")


def test_a_non_uuid_generation_id_never_leaves_the_job_running(runtime):
    """Through the real PgRepo on a connection that fails like Postgres on a uuid cast: before the fix both
    load_generation and the final failure write raised, so the job stayed `running` under this worker forever."""
    from clipcart_local.worker import process_job

    conn = ScriptedConn([])
    runtime.repo = PgRepo(conn, "host:1")
    job = {"id": "j", "type": "generate", "payload": {"generationId": "not-a-uuid"}, "attempts": 1, "max_attempts": 3}
    res = process_job(runtime, job)
    assert res.status == "failed" and res.failure is not None and res.failure.retryable is False
    assert any(s.lstrip().startswith("UPDATE jobs SET status = 'failed'") for s, _ in conn.sql)
