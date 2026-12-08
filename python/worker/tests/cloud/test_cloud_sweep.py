"""T5b: the 30-minute sweep on the in-memory queue twin: scoping, overdue rule, each step in its own try."""

from __future__ import annotations

import pytest
from test_cloud_wake import Env

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import sweep as sweep_mod
from clipcart_worker.cloud.breaker import Breaker


def sweep_deps(e: Env) -> sweep_mod.SweepDeps:
    return sweep_mod.SweepDeps(e.settings, e.repo_factory, Breaker(e.store, e.clock), e.spawn)


def _stale(e: Env, locked_by: str, *, type_: str = "generate", age: float = c.STALE_AFTER_S + 1, attempts: int = 1):
    jid, gid = e.db.add_job(job={"status": "running", "locked_by": locked_by, "attempts": attempts, "type": type_},
                            gen={"status": "running"})
    e.db.jobs[jid]["locked_at"] = e.clock() - age
    return jid, gid


def test_sweep_resets_only_stale_modal_generate_jobs():
    e = Env()
    modal_j, modal_g = _stale(e, "modal:ta-1:7")
    fresh_j, _ = _stale(e, "modal:ta-2:7", age=60)
    laptop_j, _ = _stale(e, "LAPTOP-1:42", age=99999)
    analyze_j, _ = _stale(e, "modal:ta-3:7", type_="analyze_photos")
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["reset"] == 1 and out["errors"] == {}
    assert e.db.jobs[modal_j]["status"] == "waiting" and e.db.generations[modal_g]["status"] == "queued"
    assert e.db.jobs[fresh_j]["status"] == "running"
    assert e.db.jobs[laptop_j]["status"] == "running" and e.db.jobs[laptop_j]["locked_by"] == "LAPTOP-1:42"
    assert e.db.jobs[analyze_j]["status"] == "running"
    # the reset job is runnable now, so the sweep spawns the worker
    assert out["spawned"] is True and out["reason"] == "ok" and e.spawn.calls == 1


def test_sweep_fails_overdue_by_run_after_not_created_at():
    e = Env()
    overdue_j, overdue_g = e.db.add_job(due_in=-(c.QUEUE_TIMEOUT_MIN * 60 + 5), created_ago=7200)
    backoff_j, backoff_g = e.db.add_job(due_in=60, created_ago=7200)  # old job in retry backoff: untouched
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["overdue"] == 1
    assert e.db.jobs[overdue_j]["status"] == "failed" and e.db.generations[overdue_g]["error_code"] == "TIMEOUT"
    assert e.db.jobs[backoff_j]["status"] == "waiting" and e.db.generations[backoff_g]["status"] == "queued"
    assert out["spawned"] is False and out["reason"] == "no_runnable"


@pytest.mark.parametrize("step", ["reset", "overdue"])
def test_each_sweep_step_failing_does_not_stop_the_next(step):
    e = Env()
    e.db.add_job()  # runnable
    orig = e.repo_factory

    def factory():
        r = orig()
        if step == "reset":
            r.reset_modal_stale = lambda: (_ for _ in ()).throw(RuntimeError("x"))
        else:
            r.fail_overdue = lambda _m: (_ for _ in ()).throw(RuntimeError("x"))
        return r

    e.repo_factory = factory
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["errors"] == {step: "RuntimeError"}
    other = "overdue" if step == "reset" else "reset"
    assert out[other] == 0 and out[step] is None
    assert out["spawned"] is True and e.spawn.calls == 1


def test_sweep_connect_failure_fails_open_with_one_spawn():
    e = Env(db_error=OSError("connection refused"))
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["errors"] == {"connect": "OSError"} and out["spawned"] is True
    assert out["reason"] == "db_error_spawned" and e.spawn.calls == 1


def test_sweep_spawn_failure_is_reported_not_raised():
    e = Env(spawn_fail=RuntimeError("modal down"))
    e.db.add_job()
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["spawned"] is False and out["reason"] == "spawn_failed"


def test_sweep_respects_breaker_and_budget():
    e = Env(budget="0")
    e.db.add_job()
    assert sweep_mod.sweep(sweep_deps(e))["reason"] == "over_budget"
    e2 = Env()
    e2.db.add_job()
    Breaker(e2.store, e2.clock).open("load_failed", 60)
    assert sweep_mod.sweep(sweep_deps(e2))["reason"] == "breaker_open"
    assert e.spawn.calls == e2.spawn.calls == 0
