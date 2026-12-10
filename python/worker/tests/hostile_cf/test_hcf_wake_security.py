"""Hostile: the wake endpoint (raw ASGI) on fakes. Who can make it touch the DB, the Dict, or spawn a pool?

A stranger who learns the URL has no token: every request must stop at 401 before any DB connection, any Dict
read and any spawn. The body is never parsed (garbage and huge bodies). The token never reaches a log line.
"""

from __future__ import annotations

import asyncio
import json
from decimal import Decimal

import pytest
from cloud_helpers import FakeClock, FakeDict, FakeSpawn
from cloud_mem import FakeCloudRepo, MemDB, SerialFakeFunction

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import wake
from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.settings import CloudSettings

TOKEN = "hcf-wake-token-0123456789abcdefghijklmnopqrstuvwxyz"


class CountingDict(FakeDict):
    def __init__(self) -> None:
        super().__init__()
        self.reads = 0

    def get(self, key, default=None):  # noqa: ANN001
        self.reads += 1
        return super().get(key, default)


class Env:
    def __init__(self, *, budget: str = "1.00", monthly: str = "10", db_error: BaseException | None = None) -> None:
        self.clock = FakeClock(10_000)
        self.db = MemDB(self.clock)
        self.store = CountingDict()
        self.spawns = {"gpu": FakeSpawn(), "analyze": FakeSpawn(), "media": FakeSpawn()}
        self.settings = CloudSettings.from_environ({"MODAL_WAKE_TOKEN": TOKEN, "DAILY_BUDGET_USD": budget,
                                                    "MONTHLY_BUDGET_USD": monthly, "DATABASE_URL": "postgresql:///t"})
        self.db_error = db_error
        self.repo_calls = 0
        self.factory_calls = 0
        self.repos: list[FakeCloudRepo] = []

    def repo_factory(self):
        self.repo_calls += 1
        if self.db_error is not None:
            raise self.db_error
        r = FakeCloudRepo(self.db)
        self.repos.append(r)
        return r

    def deps(self) -> wake.WakeDeps:
        self.factory_calls += 1
        return wake.WakeDeps(self.settings, self.repo_factory, Breaker(self.store, self.clock), self.spawns)

    def total_spawns(self) -> int:
        return sum(s.calls for s in self.spawns.values())


def call(app, *, method="POST", path="/wake", headers=None, body_chunks=(b"{}",), raw_headers=None):
    sent: list[dict] = []
    received = {"n": 0}
    msgs = [{"type": "http.request", "body": ch, "more_body": i < len(body_chunks) - 1}
            for i, ch in enumerate(body_chunks)]

    async def receive():
        received["n"] += 1
        return msgs.pop(0) if msgs else {"type": "http.disconnect"}

    async def send(m):
        sent.append(m)

    hdrs = raw_headers if raw_headers is not None else [
        (k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in (headers or {}).items()]
    scope = {"type": "http", "method": method, "path": path, "headers": hdrs}
    asyncio.run(app(scope, receive, send))
    if not sent:
        return None, None, received["n"]
    body = b"".join(m.get("body", b"") for m in sent[1:])
    return sent[0]["status"], (json.loads(body) if body else None), received["n"]


BAD_AUTH = [
    None,
    "",
    " ",
    "Bearer",
    "Bearer ",
    "Bearer     ",
    "Basic " + TOKEN,
    "Token " + TOKEN,
    TOKEN,  # no scheme
    "Bearer " + TOKEN[:-1],  # one character short
    "Bearer " + TOKEN + "x",  # one character long
    "Bearer " + TOKEN.upper(),
    "Bearer " + TOKEN[1:] + TOKEN[0],  # rotated
    "Bearer " + "é" * len(TOKEN),  # latin-1 bytes, same length
    "Bearer\t" + TOKEN,  # tab instead of space: the scheme is "bearer\t..."
    "Bearer " + TOKEN + " extra",
]


@pytest.mark.parametrize("hdr", BAD_AUTH, ids=lambda h: repr(h)[:30])
def test_bad_token_is_401_before_any_db_dict_or_spawn(hdr):
    e = Env()
    e.db.add_job()
    headers = {} if hdr is None else {"Authorization": hdr}
    status, body, _ = call(wake.asgi_app(e.deps), headers=headers)
    assert (status, body) == (401, {"error": "unauthorized"})
    assert e.repo_calls == 0, "an unauthenticated request opened a DB connection"
    assert e.store.reads == 0, "an unauthenticated request read the Modal Dict"
    assert e.total_spawns() == 0


def test_token_compare_uses_constant_time_compare(monkeypatch):
    seen = []
    real = wake.hmac.compare_digest

    def spy(a, b):
        seen.append((len(a), len(b)))
        return real(a, b)

    monkeypatch.setattr(wake.hmac, "compare_digest", spy)
    e = Env()
    call(wake.asgi_app(e.deps), headers={"Authorization": "Bearer " + "a" * len(TOKEN)})
    call(wake.asgi_app(e.deps), headers={"Authorization": "Bearer short"})
    assert len(seen) == 2  # every candidate goes through compare_digest, never ==


def test_duplicate_authorization_headers_do_not_crash_and_first_wins():
    e = Env()
    e.db.add_job()
    raw = [(b"authorization", b"Bearer wrong-token"), (b"authorization", f"Bearer {TOKEN}".encode())]
    status, _, _ = call(wake.asgi_app(e.deps), raw_headers=raw)
    assert status == 401 and e.total_spawns() == 0


def test_non_latin1_header_bytes_never_crash():
    e = Env()
    raw = [(b"authorization", b"Bearer \xff\xfe\x00\x01" + b"z" * 40)]
    status, body, _ = call(wake.asgi_app(e.deps), raw_headers=raw)
    assert status == 401 and body == {"error": "unauthorized"}


@pytest.mark.parametrize("payload", [b"", b"\xff\xfe\x00garbage", b"{not json", b"[" * 4000, b'{"pools":"x"}' * 100])
def test_malformed_body_is_never_parsed(payload):
    e = Env()
    e.db.add_job()
    status, body, _ = call(wake.asgi_app(e.deps), headers={"Authorization": f"Bearer {TOKEN}"}, body_chunks=(payload,))
    assert status == 202 and body["spawned"] is True


def test_body_exactly_at_limit_is_accepted_one_byte_over_is_413():
    e = Env()
    e.db.add_job()
    ok, _, _ = call(wake.asgi_app(e.deps), headers={"Authorization": f"Bearer {TOKEN}"},
                    body_chunks=(b"a" * c.WAKE_MAX_BODY_BYTES,))
    assert ok == 202
    over, body, _ = call(wake.asgi_app(e.deps), headers={"Authorization": f"Bearer {TOKEN}"},
                         body_chunks=(b"a" * (c.WAKE_MAX_BODY_BYTES + 1),))
    assert (over, body) == (413, {"error": "body_too_large"})


def test_huge_streamed_body_stops_reading_early_and_never_spawns():
    e = Env()
    e.db.add_job()
    chunks = tuple(b"x" * 1024 for _ in range(10 * 1024))  # 10 MiB in 1 KiB chunks
    status, body, reads = call(wake.asgi_app(e.deps), headers={"Authorization": f"Bearer {TOKEN}"}, body_chunks=chunks)
    assert (status, body) == (413, {"error": "body_too_large"})
    assert reads <= c.WAKE_MAX_BODY_BYTES // 1024 + 1, f"read {reads} chunks of a body it rejects"
    assert e.repo_calls == 0 and e.total_spawns() == 0


def test_client_disconnect_mid_body_sends_nothing_and_spawns_nothing():
    e = Env()
    e.db.add_job()
    # a stream that says more_body and then disconnects
    sent: list = []
    msgs = [{"type": "http.request", "body": b"ab", "more_body": True}, {"type": "http.disconnect"}]

    async def receive():
        return msgs.pop(0)

    async def send(m):
        sent.append(m)

    before = e.total_spawns()
    asyncio.run(wake.asgi_app(e.deps)({"type": "http", "method": "POST", "path": "/wake",
                                        "headers": [(b"authorization", f"Bearer {TOKEN}".encode())]}, receive, send))
    assert sent == [] and e.total_spawns() == before


@pytest.mark.parametrize("method,path,status", [("GET", "/wake", 405), ("PUT", "/", 405), ("POST", "/wake/", 404),
                                                ("POST", "/WAKE", 404), ("POST", "/wake/../wake", 404),
                                                ("POST", "//wake", 404), ("OPTIONS", "/wake", 405)])
def test_other_methods_and_paths_never_reach_the_handler(method, path, status):
    e = Env()
    e.db.add_job()
    got, _, _ = call(wake.asgi_app(e.deps), method=method, path=path, headers={"Authorization": f"Bearer {TOKEN}"})
    assert got == status and e.factory_calls == 0 and e.total_spawns() == 0


def test_unauthenticated_flood_never_touches_db_dict_or_spawns():
    e = Env()
    e.db.add_job()
    app = wake.asgi_app(e.deps)
    for i in range(500):
        call(app, headers={"Authorization": f"Bearer guess-{i:040d}"})
    assert e.repo_calls == 0 and e.store.reads == 0 and e.total_spawns() == 0


def test_no_runnable_work_an_authorized_flood_spawns_nothing():
    e = Env()
    app = wake.asgi_app(e.deps)
    for _ in range(100):
        status, body, _ = call(app, headers={"Authorization": f"Bearer {TOKEN}"})
        assert status == 202 and body["spawned"] is False
    assert e.total_spawns() == 0


def test_authorized_replay_flood_spawns_every_time_but_extra_inputs_never_load_or_cost_much():
    """A token holder replaying the wake N times while ONE job waits: N spawns of the GPU pool (no de-dupe), but
    max_containers=1 serializes them on one warm container: one model load, the other inputs return `empty`."""
    from test_cloud_drain import Harness  # the real drain on fakes

    h = Harness()
    h.db.add_job()
    fn = SerialFakeFunction(h.deps)
    e = Env()
    e.db = h.db  # the wake sees the same queue
    e.spawns["gpu"] = fn.spawn  # type: ignore[assignment]
    app = wake.asgi_app(e.deps)
    for _ in range(50):
        call(app, headers={"Authorization": f"Bearer {TOKEN}"})
    assert len(fn.queue) == 50  # every authorized replay queued a Modal input (amplification is in inputs only)
    results = fn.run_all()
    assert h.load_calls == 1
    assert sum(1 for r in results if r["status"] == "empty") == 49
    extra = sum((u["cost_usd"] for u in h.db.overhead_rows()), Decimal(0))
    assert extra < Decimal("0.05"), f"49 replayed inputs cost {extra} in overhead"


def test_db_error_fail_open_is_not_throttled_across_wakes():
    """The documented fail-open is 'exactly one spawn per pool' PER CALL. Across a burst of authorized wakes during
    a DB blip, every call spawns every pool, the GPU included (a cold L4 each time it has scaled down), and a drain
    that cannot connect writes no ledger row, so the budget never sees that spend."""
    e = Env(db_error=OSError("too many connections"))
    app = wake.asgi_app(e.deps)
    for _ in range(20):
        call(app, headers={"Authorization": f"Bearer {TOKEN}"})
    assert e.spawns["gpu"].calls <= 1, f"{e.spawns['gpu'].calls} GPU spawns from 20 wakes during one DB error"


def test_over_budget_known_then_fail_waiting_error_still_spawns_every_pool():
    """Budget is already known to be used up; fail_waiting then hits a DB error -> the except branch throws the
    over-budget verdict away and fails OPEN: every pool spawns although the budget is gone."""
    e = Env(budget="0")
    e.db.add_job()

    real_factory = e.repo_factory

    def factory():
        r = real_factory()

        def boom(*a, **k):
            raise OSError("lock timeout")

        r.fail_waiting = boom  # type: ignore[method-assign]
        return r

    e.repo_factory = factory  # type: ignore[method-assign]
    status, body, _ = call(wake.asgi_app(e.deps), headers={"Authorization": f"Bearer {TOKEN}"})
    assert status == 202
    assert e.total_spawns() == 0, f"over budget but spawned {body['pools']}"


def test_token_and_secrets_never_logged_on_any_path(capsys):
    secret_url = "postgresql://owner:Sup3rS3cretPw" + "@db.example.neon.tech/clipcart"  # split: repo hygiene scan
    e = Env(db_error=RuntimeError(f"connect failed for {secret_url} token={TOKEN}"))
    app = wake.asgi_app(e.deps)
    call(app, headers={"Authorization": f"Bearer {TOKEN}"})
    call(app, headers={"Authorization": f"Bearer {TOKEN}x"})
    call(app, headers={"Authorization": f"Bearer {TOKEN}"}, body_chunks=(TOKEN.encode() * 200,))

    def bad_factory():
        raise RuntimeError(f"bad secret {TOKEN} {secret_url}")

    call(wake.asgi_app(bad_factory), headers={"Authorization": f"Bearer {TOKEN}"})
    out = capsys.readouterr()
    text = out.out + out.err
    assert TOKEN not in text and "Sup3rS3cretPw" not in text and TOKEN[:16] not in text


def test_settings_repr_and_config_error_never_show_values():
    s = CloudSettings.from_environ({"MODAL_WAKE_TOKEN": TOKEN, "DATABASE_URL": "postgresql://u:pw123456" + "@h/d"})
    assert TOKEN not in repr(s) and "pw123456" not in repr(s)
    from clipcart_worker.cloud.settings import CloudConfigError

    try:
        CloudSettings.from_environ({"DAILY_BUDGET_USD": TOKEN})
    except CloudConfigError as exc:
        assert TOKEN not in str(exc)
    else:  # pragma: no cover
        raise AssertionError("an invalid budget must raise")


def test_wake_on_paused_still_spawns_a_waiting_lora_training():
    """Kill switch ON: every pool answers 'paused', but handle_wake then runs check_and_spawn_train, which never
    looks at the kill switch -> the A10 training worker is spawned while the owner has paused the service."""
    from train_mem import MemTrain

    e = Env()
    e.store["paused"] = {"paused": True}
    train = MemTrain()
    train.add()
    tspawn = FakeSpawn()
    deps = wake.WakeDeps(e.settings, e.repo_factory, Breaker(e.store, e.clock), e.spawns, spawn_train=tspawn,
                         train_repo_factory=lambda: train)
    status, body, _ = call(wake.asgi_app(lambda: deps), headers={"Authorization": f"Bearer {TOKEN}"})
    assert status == 202 and set(body["pools"].values()) == {"paused"}
    assert tspawn.calls == 0, "paused, yet train_worker was spawned"


def test_wake_over_monthly_budget_still_spawns_a_training_that_fits_the_daily_budget():
    from train_mem import MemTrain

    e = Env(budget="5.00", monthly="1.00")
    train = MemTrain()
    train.add(reserve="0.50")
    train.spent = Decimal("1.20")  # this month's (and today's) spend: over the monthly 1.00, under the daily 5.00
    e.db.usage.append({"user_id": None, "job_id": None, "kind": "generate", "gpu_type": "L4",
                       "gpu_seconds": Decimal(1), "cost_usd": Decimal("1.20"), "at": e.clock()})
    tspawn = FakeSpawn()
    deps = wake.WakeDeps(e.settings, e.repo_factory, Breaker(e.store, e.clock), e.spawns, spawn_train=tspawn,
                         train_repo_factory=lambda: train)
    status, body, _ = call(wake.asgi_app(lambda: deps), headers={"Authorization": f"Bearer {TOKEN}"})
    assert status == 202
    assert tspawn.calls == 0, "this month's budget is used up, yet train_worker was spawned"
