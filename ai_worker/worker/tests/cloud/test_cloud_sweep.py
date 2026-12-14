"""T5b: the sweep on the in-memory queue twin: scoping, overdue rule, each step in its own try."""

from __future__ import annotations

from decimal import Decimal

import pytest
from test_cloud_wake import Env

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import sweep as sweep_mod
from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.settings import CloudSettings


def sweep_deps(e: Env) -> sweep_mod.SweepDeps:
    return sweep_mod.SweepDeps(e.settings, e.repo_factory, Breaker(e.store, e.clock), e.spawn)


def _stale(e: Env, locked_by: str, *, type_: str = "generate", age: float = c.STALE_AFTER_S + 1, attempts: int = 1):
    jid, gid = e.db.add_job(job={"status": "running", "locked_by": locked_by, "attempts": attempts, "type": type_},
                            gen={"status": "running"})
    e.db.jobs[jid]["locked_at"] = e.clock() - age
    return jid, gid


def test_sweep_resets_only_stale_jobs_of_each_pools_own_prefix():
    e = Env()
    modal_j, modal_g = _stale(e, "modal:ta-1:7")
    fresh_j, _ = _stale(e, "modal:ta-2:7", age=60)
    laptop_j, _ = _stale(e, "LAPTOP-1:42", age=99999)
    analyze_wrong_prefix, _ = _stale(e, "modal:ta-3:7", type_="analyze_photos")  # a generate prefix: not ours
    analyze_j, _ = _stale(e, "modal-cpu:ta-4:7", type_="analyze_photos")
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["reset"] == {"gpu": 1, "analyze": 1, "media": 0} and out["errors"] == {}
    assert e.db.jobs[modal_j]["status"] == "waiting" and e.db.generations[modal_g]["status"] == "queued"
    assert e.db.jobs[fresh_j]["status"] == "running"
    assert e.db.jobs[laptop_j]["status"] == "running" and e.db.jobs[laptop_j]["locked_by"] == "LAPTOP-1:42"
    assert e.db.jobs[analyze_wrong_prefix]["status"] == "running"
    assert e.db.jobs[analyze_j]["status"] == "waiting"
    # the reset job is runnable now, so the sweep spawns the worker
    assert out["spawned"] == {"gpu": "ok"} and e.spawn.calls == 1
    assert out["control"] == "ok" and e.db.control["state"] == "idle"


def test_sweep_fails_overdue_by_run_after_not_created_at():
    e = Env()
    overdue_j, overdue_g = e.db.add_job(due_in=-(c.QUEUE_TIMEOUT_MIN * 60 + 5), created_ago=7200)
    backoff_j, backoff_g = e.db.add_job(due_in=60, created_ago=7200)  # old job in retry backoff: untouched
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["overdue"] == 1
    assert e.db.jobs[overdue_j]["status"] == "failed" and e.db.generations[overdue_g]["error_code"] == "TIMEOUT"
    assert e.db.jobs[backoff_j]["status"] == "waiting" and e.db.generations[backoff_g]["status"] == "queued"
    assert out["spawned"] == {"gpu": "no_runnable"}


@pytest.mark.parametrize("step", ["reset", "overdue"])
def test_each_sweep_step_failing_does_not_stop_the_next(step):
    e = Env()
    e.db.add_job()  # runnable
    orig = e.repo_factory

    def factory():
        r = orig()
        if step == "reset":
            r.for_pool = lambda _p: (_ for _ in ()).throw(RuntimeError("x"))
        else:
            r.fail_overdue = lambda _m: (_ for _ in ()).throw(RuntimeError("x"))
        return r

    e.repo_factory = factory
    out = sweep_mod.sweep(sweep_deps(e))
    if step == "reset":
        assert out["errors"] == {"reset_gpu": "RuntimeError", "reset_analyze": "RuntimeError",
                                 "reset_media": "RuntimeError"}
        assert out["overdue"] == 0 and out["reset"] == {}
    else:
        assert out["errors"] == {"overdue": "RuntimeError"} and out["overdue"] is None
        assert out["reset"] == {"gpu": 0, "analyze": 0, "media": 0}
    assert out["spawned"] == {"gpu": "ok"} and e.spawn.calls == 1


def test_sweep_connect_failure_fails_open_with_one_spawn():
    e = Env(db_error=OSError("connection refused"))
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["errors"] == {"connect": "OSError"} and out["spawned"] == {"gpu": "db_error_spawned"}
    assert e.spawn.calls == 1


def test_sweep_spawn_failure_is_reported_not_raised():
    e = Env(spawn_fail=RuntimeError("modal down"))
    e.db.add_job()
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["spawned"] == {"gpu": "spawn_failed"}


def test_sweep_respects_breaker_and_budget():
    e = Env(budget="0")
    jid, gid = e.db.add_job()
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["spawned"] == {"gpu": "over_budget"} and out["control"] == "over_budget"
    # over budget: the waiting job failed at once (nothing waits for a budget that is gone)
    assert e.db.jobs[jid]["status"] == "failed" and e.db.generations[gid]["error_code"] == "BUDGET_EXHAUSTED"
    e2 = Env()
    e2.db.add_job()
    Breaker(e2.store, e2.clock).open("load_failed", 60)
    out2 = sweep_mod.sweep(sweep_deps(e2))
    assert out2["spawned"] == {"gpu": "breaker_open"} and out2["control"] == "breaker_open"
    assert e.spawn.calls == e2.spawn.calls == 0


def test_kill_switch_fails_waiting_jobs_and_spawns_nothing():
    e = Env()
    jid, gid = e.db.add_job()
    Breaker(e.store, e.clock).set_paused(True)
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["spawned"] == {"gpu": "paused"} and out["control"] == "killed" and e.spawn.calls == 0
    assert e.db.jobs[jid]["status"] == "failed" and e.db.generations[gid]["error_code"] == "SERVICE_PAUSED"
    assert e.db.control == {"state": "paused", "pausedReason": "killed", "stage": ""}
    Breaker(e.store, e.clock).set_paused(False)
    e.db.add_job()
    assert sweep_mod.sweep(sweep_deps(e))["spawned"] == {"gpu": "ok"}


def test_monthly_budget_gates_like_the_daily_one():
    e = Env()
    e.settings = CloudSettings.from_environ({"DATABASE_URL": "postgresql:///t", "MONTHLY_BUDGET_USD": "0.5"})
    e.db.add_job()
    orig = e.repo_factory

    def factory():
        r = orig()
        r.extra_spent_month = Decimal("0.5")
        return r

    e.repo_factory = factory
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["control"] == "over_budget" and out["spawned"] == {"gpu": "over_budget"} and e.spawn.calls == 0


def test_overdue_analyze_jobs_fail():
    e = Env()
    jid, _ = e.db.add_job(job={"type": "analyze_photos", "payload": {"characterId": c.__name__}},
                          due_in=-(31 * 60))
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["overdueAnalyze"] == 1 and e.db.jobs[jid]["status"] == "failed"


def test_both_pools_are_spawned_when_both_have_work():
    from cloud_helpers import FakeSpawn

    e = Env()
    e.db.add_job()
    e.db.add_job(job={"type": "analyze_photos", "payload": {"characterId": "x"}})
    gpu, cpu = FakeSpawn(), FakeSpawn()
    deps = sweep_mod.SweepDeps(e.settings, e.repo_factory, Breaker(e.store, e.clock), {"gpu": gpu, "analyze": cpu})
    out = sweep_mod.sweep(deps)
    assert out["spawned"] == {"gpu": "ok", "analyze": "ok"} and gpu.calls == cpu.calls == 1
    # a GPU breaker never blocks photo checks
    Breaker(e.store, e.clock).open("weights_missing", 600)
    out = sweep_mod.sweep(deps)
    assert out["spawned"] == {"gpu": "breaker_open", "analyze": "ok"}


# ---------------------------------------------------------------- "Try it free" guests
def test_sweep_deletes_guests_older_than_the_ttl_with_their_generations_and_jobs():
    e = Env()
    now = e.clock()
    e.db.users = {
        "guestOld": {"is_anonymous": True, "created_at": now - (c.GUEST_TTL_HOURS * 3600 + 60), "email": "temp-a@x.invalid"},
        "guestNew": {"is_anonymous": True, "created_at": now - 3600, "email": "temp-b@x.invalid"},
        "person": {"is_anonymous": False, "created_at": now - 99 * 3600, "email": "p@example.com"},
    }
    old_j, old_g = e.db.add_job(gen={"user_id": "guestOld"}, job={"status": "done"})
    new_j, new_g = e.db.add_job(gen={"user_id": "guestNew"}, job={"status": "done"})
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["guests"] == 1 and out["errors"] == {}
    assert set(e.db.users) == {"guestNew", "person"}
    assert old_g not in e.db.generations and old_j not in e.db.jobs
    assert new_g in e.db.generations and new_j in e.db.jobs


def test_a_failing_guest_step_does_not_stop_the_next():
    e = Env()
    e.db.add_job()
    orig = e.repo_factory

    def factory():
        r = orig()
        r.delete_expired_guests = lambda _h: (_ for _ in ()).throw(RuntimeError("no column is_anonymous"))
        return r

    e.repo_factory = factory
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["errors"] == {"guests": "RuntimeError"} and out["guests"] is None
    assert out["control"] == "ok" and out["spawned"] == {"gpu": "ok"}
