"""M4: the wake endpoint also starts a waiting training, but its response is unchanged (authorized -> always 202
{"spawned", "reason"} about the generate worker), and the training spawn fails CLOSED."""

from __future__ import annotations

from decimal import Decimal

from cloud_helpers import FakeSpawn
from test_cloud_wake import TOKEN, Env, auth, call
from train_mem import MemTrain

from clipcart_worker.cloud import wake
from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.train_sql import check_and_spawn_train


class TrainEnv(Env):
    def __init__(self, *, train_db_error: BaseException | None = None, train_spawn_fail=None, **kw) -> None:
        super().__init__(**kw)
        self.train = MemTrain()
        self.train_spawn = FakeSpawn(train_spawn_fail)
        self.train_db_error = train_db_error
        self.train_repos = 0

    def train_repo_factory(self):
        if self.train_db_error is not None:
            raise self.train_db_error
        self.train_repos += 1
        return self.train

    def wake_deps(self) -> wake.WakeDeps:
        return wake.WakeDeps(self.settings, self.repo_factory, Breaker(self.store, self.clock), self.spawn,
                             spawn_train=self.train_spawn, train_repo_factory=self.train_repo_factory)


def test_body_is_exactly_spawned_and_reason_and_a_waiting_training_spawns():
    e = TrainEnv()
    e.train.add()
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth())
    assert status == 202 and body == {"spawned": False, "reason": "no_runnable", "pools": {"gpu": "no_runnable"}}
    assert set(body) == {"spawned", "reason", "pools"}  # cloud-first: per-pool reasons; training only logged
    assert e.train_spawn.calls == 1 and e.spawn.calls == 0
    assert e.train.closed == 1


def test_both_spawn_when_both_queues_have_work():
    e = TrainEnv()
    e.db.add_job()
    e.train.add()
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth())
    assert (status, body) == (202, {"spawned": True, "reason": "ok", "pools": {"gpu": "ok"}})
    assert e.spawn.calls == 1 and e.train_spawn.calls == 1


def test_nothing_waiting_or_already_running_does_not_spawn():
    e = TrainEnv()
    call(wake.asgi_app(e.wake_deps), headers=auth())
    assert e.train_spawn.calls == 0
    e.train.add()
    jid, _ = e.train.add()
    e.train.jobs[jid]["status"] = "running"
    assert check_and_spawn_train(e.wake_deps(), "test") == (False, "already_running")
    assert e.train_spawn.calls == 0


def test_budget_must_fit_spend_plus_the_reserve():
    e = TrainEnv(budget="1.00")
    e.train.add(reserve="0.826763")
    e.train.spent = Decimal("0.20")
    assert check_and_spawn_train(e.wake_deps(), "test") == (False, "over_budget")
    e.train.spent = Decimal("0.17")
    assert check_and_spawn_train(e.wake_deps(), "test") == (True, "ok")


def test_db_error_and_open_breaker_spawn_nothing():
    e = TrainEnv(train_db_error=OSError("down"))
    e.db.add_job()
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth())
    assert (status, body) == (202, {"spawned": True, "reason": "ok", "pools": {"gpu": "ok"}})  # the generate side is unchanged
    assert e.train_spawn.calls == 0
    assert check_and_spawn_train(e.wake_deps(), "t") == (False, "db_error")
    e2 = TrainEnv()
    e2.train.add()
    Breaker(e2.store, e2.clock).for_pool("train").open("load_failed", 60)
    assert check_and_spawn_train(e2.wake_deps(), "t") == (False, "breaker_open")
    assert e2.train_spawn.calls == 0


def test_spawn_failure_still_answers_202_and_unauthorized_never_checks():
    e = TrainEnv(train_spawn_fail=RuntimeError("modal down"))
    e.train.add()
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth())
    assert status == 202 and body == {"spawned": False, "reason": "no_runnable", "pools": {"gpu": "no_runnable"}}
    e2 = TrainEnv()
    e2.train.add()
    status, _, _ = call(wake.asgi_app(e2.wake_deps), headers=auth(TOKEN + "x"))
    assert status == 401 and e2.train_repos == 0 and e2.train_spawn.calls == 0


def test_without_train_deps_the_wake_is_todays_wake():
    e = Env()
    e.db.add_job()
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth())
    assert (status, body) == (202, {"spawned": True, "reason": "ok", "pools": {"gpu": "ok"}})
    assert check_and_spawn_train(e.wake_deps(), "t") == (False, "not_configured")
