"""T5a: the wake endpoint (raw ASGI, driven with fake receive/send), on fakes only."""

from __future__ import annotations

import asyncio
import json
from decimal import Decimal

import pytest
from cloud_helpers import FakeClock, FakeDict, FakeSpawn
from cloud_mem import FakeCloudRepo, MemDB

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import wake
from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.settings import CloudSettings

TOKEN = "wake-token-for-tests-0123456789abcdefghij"


class Env:
    def __init__(self, *, token: str = TOKEN, budget: str = "1.00", broken_dict: bool = False,
                 db_error: BaseException | None = None, spawn_fail: BaseException | None = None) -> None:
        self.clock = FakeClock(10_000)
        self.db = MemDB(self.clock)
        self.store = FakeDict(broken=broken_dict)
        self.spawn = FakeSpawn(spawn_fail)
        self.settings = CloudSettings.from_environ({"MODAL_WAKE_TOKEN": token, "DAILY_BUDGET_USD": budget,
                                                    "DATABASE_URL": "postgresql:///t"})
        self.db_error = db_error
        self.repos: list[FakeCloudRepo] = []

    def repo_factory(self):
        if self.db_error is not None:
            raise self.db_error
        r = FakeCloudRepo(self.db)
        self.repos.append(r)
        return r

    def wake_deps(self) -> wake.WakeDeps:
        return wake.WakeDeps(self.settings, self.repo_factory, Breaker(self.store, self.clock), self.spawn)


def call(app, *, method="POST", path="/wake", headers=None, body_chunks=(b"{}",), scope_type="http"):
    sent: list[dict] = []
    msgs = [{"type": "http.request", "body": ch, "more_body": i < len(body_chunks) - 1}
            for i, ch in enumerate(body_chunks)]

    async def receive():
        return msgs.pop(0) if msgs else {"type": "http.disconnect"}

    async def send(m):
        sent.append(m)

    scope = {"type": scope_type, "method": method, "path": path,
             "headers": [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]}
    asyncio.run(app(scope, receive, send))
    if not sent:
        return None, None, {}
    start = sent[0]
    body = b"".join(m.get("body", b"") for m in sent[1:])
    return start["status"], json.loads(body) if body else None, dict(start["headers"])


def auth(token=TOKEN):
    return {"Authorization": f"Bearer {token}"}


# --------------------------------------------------------------------------- wake
def test_authorized_wake_with_a_runnable_job_spawns_once():
    e = Env()
    e.db.add_job()
    status, body, headers = call(wake.asgi_app(e.wake_deps), headers=auth())
    assert (status, body) == (202, {"spawned": True, "reason": "ok", "pools": {"gpu": "ok"}})
    assert e.spawn.calls == 1 and headers[b"content-type"] == b"application/json"
    assert all(r.conn.closed for r in e.repos)


def test_wake_on_root_path_too_and_no_runnable_does_not_spawn():
    e = Env()
    status, body, _ = call(wake.asgi_app(e.wake_deps), path="/", headers=auth())
    assert (status, body) == (202, {"spawned": False, "reason": "no_runnable", "pools": {"gpu": "no_runnable"}}) and e.spawn.calls == 0


@pytest.mark.parametrize("hdr", [None, "", "Bearer", "Bearer ", "Basic " + TOKEN, "Bearer wrong", "Bearer " + TOKEN + "x",
                                 TOKEN, "bearer" + TOKEN])
def test_missing_or_wrong_token_is_401_and_never_spawns(hdr):
    e = Env()
    e.db.add_job()
    headers = {} if hdr is None else {"Authorization": hdr}
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=headers)
    assert (status, body) == (401, {"error": "unauthorized"}) and e.spawn.calls == 0 and e.repos == []


def test_scheme_is_case_insensitive():
    e = Env()
    status, _, _ = call(wake.asgi_app(e.wake_deps), headers={"Authorization": "bearer " + TOKEN})
    assert status == 202


def test_no_token_configured_is_503():
    e = Env(token="")
    e.db.add_job()
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth(""))
    assert (status, body) == (503, {"error": "not_configured"}) and e.spawn.calls == 0


def test_bad_settings_in_the_factory_is_503():
    def factory():
        CloudSettings.from_environ({"DAILY_BUDGET_USD": "lots"})

    status, body, _ = call(wake.asgi_app(factory), headers=auth())
    assert (status, body) == (503, {"error": "not_configured"})


@pytest.mark.parametrize("path", ["/other", "/wake/", "/wakeup", "/admin"])
def test_unknown_path_is_404(path):
    e = Env()
    status, body, _ = call(wake.asgi_app(e.wake_deps), path=path, headers=auth())
    assert status == 404 and e.spawn.calls == 0


@pytest.mark.parametrize("method", ["GET", "PUT", "DELETE", "HEAD"])
def test_other_methods_are_405(method):
    e = Env()
    status, _, headers = call(wake.asgi_app(e.wake_deps), method=method, headers=auth())
    assert status == 405 and headers[b"allow"] == b"POST" and e.spawn.calls == 0


def test_body_over_4kb_is_413_and_never_reaches_the_handler():
    e = Env()
    e.db.add_job()
    big = [b"x" * 3000, b"y" * 3000]
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth(), body_chunks=big)
    assert (status, body) == (413, {"error": "body_too_large"}) and e.spawn.calls == 0
    status, _, _ = call(wake.asgi_app(e.wake_deps), headers=auth(), body_chunks=[b"z" * c.WAKE_MAX_BODY_BYTES])
    assert status == 202


def test_lifespan_is_handled():
    sent = []
    msgs = [{"type": "lifespan.startup"}, {"type": "lifespan.shutdown"}]

    async def receive():
        return msgs.pop(0)

    async def send(m):
        sent.append(m)

    asyncio.run(wake.asgi_app(lambda: None)({"type": "lifespan"}, receive, send))
    assert [m["type"] for m in sent] == ["lifespan.startup.complete", "lifespan.shutdown.complete"]


def test_token_and_body_never_logged(capsys):
    e = Env()
    e.db.add_job()
    secret_body = b'{"generationId":"secret-body-marker"}'
    for hdr in (auth(), auth("Bearer-wrong-token-marker"), {}):
        call(wake.asgi_app(e.wake_deps), headers=hdr, body_chunks=[secret_body])
    e2 = Env(db_error=RuntimeError("password=hunter2 in a DSN"))
    call(wake.asgi_app(e2.wake_deps), headers=auth())
    out = capsys.readouterr()
    logs = out.err + out.out
    assert TOKEN not in logs and "wrong-token-marker" not in logs and "secret-body-marker" not in logs
    assert "hunter2" not in logs  # exception messages are not logged, only class names
    assert '"event": "wake"' in logs


def test_db_error_fails_open_with_exactly_one_spawn():
    e = Env(db_error=OSError("connection refused"))
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth())
    assert (status, body) == (202, {"spawned": True, "reason": "db_error_spawned", "pools": {"gpu": "db_error_spawned"}}) and e.spawn.calls == 1


def test_db_error_with_breaker_open_does_not_spawn():
    e = Env(db_error=OSError("connection refused"))
    Breaker(e.store, e.clock).open("load_failed", c.BREAKER_S)
    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth())
    assert body == {"spawned": False, "reason": "breaker_open", "pools": {"gpu": "breaker_open"}} and e.spawn.calls == 0


def test_breaker_and_budget_block_the_spawn():
    e = Env()
    e.db.add_job()
    Breaker(e.store, e.clock).open("weights_missing", c.BREAKER_WEIGHTS_S)
    assert wake.handle_wake("Bearer " + TOKEN, e.wake_deps()) == (202, {"spawned": False, "reason": "breaker_open", "pools": {"gpu": "breaker_open"}})
    e2 = Env(budget="0.50")
    e2.db.add_job()
    e2.db.usage.append({"job_id": None, "cost_usd": Decimal("0.50"), "gpu_seconds": Decimal(1)})
    assert wake.handle_wake("Bearer " + TOKEN, e2.wake_deps()) == (202, {"spawned": False, "reason": "over_budget", "pools": {"gpu": "over_budget"}})
    assert e.spawn.calls == e2.spawn.calls == 0


def test_broken_breaker_store_counts_as_closed():
    e = Env(broken_dict=True)
    e.db.add_job()
    assert wake.handle_wake("Bearer " + TOKEN, e.wake_deps()) == (202, {"spawned": True, "reason": "ok", "pools": {"gpu": "ok"}})


def test_handle_wake_never_raises_when_spawn_throws():
    e = Env(spawn_fail=RuntimeError("modal down"))
    e.db.add_job()
    assert wake.handle_wake("Bearer " + TOKEN, e.wake_deps()) == (202, {"spawned": False, "reason": "spawn_failed", "pools": {"gpu": "spawn_failed"}})
    e2 = Env(spawn_fail=RuntimeError("modal down"), db_error=OSError("x"))
    assert wake.handle_wake("Bearer " + TOKEN, e2.wake_deps())[0] == 202


def test_handle_wake_returns_500_instead_of_raising_on_a_broken_deps_object():
    class Broken:
        @property
        def settings(self):
            raise RuntimeError("boom")

    assert wake.handle_wake("Bearer x", Broken()) == (500, {"error": "internal"})


def test_non_http_scope_is_ignored():
    status, _, _ = call(wake.asgi_app(lambda: None), scope_type="websocket")
    assert status is None
