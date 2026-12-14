"""run_loop's crash / Ctrl-C paths and reset_stale dispatch by job type (no job type is left `running`)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from conftest import GEN, JOB

from clipcart_local import worker
from clipcart_local.db import PgRepo
from clipcart_local.worker import EXIT_INTERRUPTED, EXIT_OK, JobResult, StopFlag, run_loop


class _Conn:
    def __init__(self, rows=None) -> None:
        self.sql: list = []
        self.rows = rows or []

    def execute(self, sql, params=None):
        self.sql.append((sql, params))
        rows = self.rows if "RETURNING" in sql else []
        return SimpleNamespace(fetchone=lambda: rows[0] if rows else None, fetchall=lambda: rows, rowcount=1)

    def transaction(self):
        class _T:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        return _T()


def test_release_takes_only_the_job_and_finds_the_generation(repo, runtime):
    repo.add()
    job = repo.claim()
    repo.release(job)
    assert repo.jobs[JOB]["status"] == "waiting"
    assert repo.generations[GEN]["status"] == "queued"


def test_pgrepo_release_derives_the_generation_from_a_generate_job():
    conn = _Conn()
    PgRepo(conn, "w").release({"id": "j", "type": "generate", "payload": {"generationId": "11111111-0000-4000-8000-000000000001"}})
    gens = [p for s, p in conn.sql if "UPDATE generations" in s]
    assert gens == [("11111111-0000-4000-8000-000000000001",)]


def test_pgrepo_release_never_touches_generations_for_other_types():
    conn = _Conn()
    PgRepo(conn, "w").release({"id": "j", "type": "analyze_photos", "payload": {"characterId": "c"}})
    assert not any("UPDATE generations" in s for s, _ in conn.sql)


def test_pgrepo_release_keeps_the_explicit_generation_id_of_older_callers():
    conn = _Conn()
    PgRepo(conn, "w").release({"id": "j", "payload": {}}, "99999999-0000-4000-8000-000000000009")  # the Modal drain still passes it
    assert [p for s, p in conn.sql if "UPDATE generations" in s] == [("99999999-0000-4000-8000-000000000009",)]


def test_reset_stale_ignores_unknown_types():
    rows = [{"id": "j1", "type": "train_lora", "status": "waiting", "payload": {"generationId": "g1"}}]
    conn = _Conn(rows)
    PgRepo(conn, "host:1").reset_stale("host:")
    assert not any("UPDATE generations" in s for s, _ in conn.sql)


def test_crash_path_dispatches_to_the_registered_failer(repo, runtime, monkeypatch):
    repo.add()
    repo.jobs[JOB]["type"] = "other_kind"
    seen = {}

    def boom(rt, job):
        raise RuntimeError("bug")

    def failer(rt, job, failure, jlog):
        seen["failure"] = failure
        return JobResult("failed", failure)

    monkeypatch.setitem(worker.HANDLERS, "other_kind", boom)
    monkeypatch.setitem(worker.FAILERS, "other_kind", failer)
    monkeypatch.setattr(repo, "claim", lambda: dict(repo.jobs[JOB], status="running"))
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    assert seen["failure"].code == "INTERNAL" and seen["failure"].reason == "unexpected_local"


def test_crash_path_of_a_generate_job_still_fails_the_generation(repo, runtime):
    repo.add()
    runtime.storage = None
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    assert repo.generations[GEN]["status"] == "failed"


def test_ctrl_c_calls_release_with_the_job_only(repo, runtime, monkeypatch):
    repo.add()
    calls = []

    def interrupted(rt, job):
        raise KeyboardInterrupt

    monkeypatch.setitem(worker.HANDLERS, "generate", interrupted)
    monkeypatch.setattr(repo, "release", lambda *a: calls.append(a))
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_INTERRUPTED
    assert len(calls) == 1 and len(calls[0]) == 1 and calls[0][0]["id"] == JOB


@pytest.mark.parametrize("payload", [None, "nope", {}])
def test_fail_job_handles_odd_payloads(repo, runtime, payload):
    repo.add()
    job = repo.claim()
    job["payload"] = payload
    res = worker.fail_job(runtime, job, worker.policy.worker_failure())
    assert res.status == "failed"
