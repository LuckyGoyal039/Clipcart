"""Worker heartbeat with a fake connection: immediate writes, reconnects, missing table, stop, info allow-list."""

from __future__ import annotations

import json
import time
from typing import Any

import pytest

from clipcart_local.heartbeat import UPSERT_SQL, Heartbeat


class UndefinedTable(Exception):
    sqlstate = "42P01"


class FakeConn:
    def __init__(self, log: list[dict[str, Any]], fail: list[Exception]) -> None:
        self.log = log
        self.fail = fail
        self.closed = False

    def execute(self, sql: str, params: dict[str, Any]) -> None:
        assert sql == UPSERT_SQL
        if self.fail:
            raise self.fail.pop(0)
        self.log.append(dict(params))

    def close(self) -> None:
        self.closed = True


class Db:
    def __init__(self) -> None:
        self.rows: list[dict[str, Any]] = []
        self.fail: list[Exception] = []
        self.connects = 0
        self.fail_connect = 0

    def connect(self) -> FakeConn:
        self.connects += 1
        if self.fail_connect:
            self.fail_connect -= 1
            raise OSError("connection refused")
        return FakeConn(self.rows, self.fail)


def make(db: Db, **kw: Any) -> Heartbeat:
    return Heartbeat(db.connect, "test:host:1", "host", ("generate",), **kw)


def test_set_writes_immediately_on_change_only():
    db = Db()
    hb = make(db)
    hb.set("idle")
    assert [r["state"] for r in db.rows] == ["idle"]
    hb.set("idle")  # no change: no write
    assert len(db.rows) == 1
    hb.set("busy", "job-1")
    assert db.rows[-1]["state"] == "busy" and db.rows[-1]["job"] == "job-1"
    assert db.rows[-1]["types"] == ["generate"] and db.rows[-1]["kind"] == "local" and db.rows[-1]["id"] == "test:host:1"


def test_an_error_reconnects_and_never_raises():
    db = Db()
    hb = make(db)
    db.fail.append(OSError("server closed the connection"))
    assert hb.beat() is False
    db.fail_connect = 1
    assert hb.beat() is False
    assert hb.beat() is True
    assert db.connects == 3 and hb.disabled is False


def test_missing_table_disables_the_heartbeat():
    db = Db()
    hb = make(db)
    db.fail.append(UndefinedTable("relation worker_heartbeats does not exist"))
    assert hb.beat() is False and hb.disabled is True
    hb.set("idle")
    hb.stop()
    assert db.rows == []


def test_stop_writes_stopped():
    db = Db()
    hb = make(db, interval_s=60).start()
    hb.set("busy", "j")
    hb.stop()
    assert db.rows[-1]["state"] == "stopped" and db.rows[-1]["job"] is None


def test_info_allow_list():
    db = Db()
    hb = make(db, info={"offload": "group", "email": "x@y", "prompt": "secret"})
    hb.set("paused", pausedReason="gpu_in_use", userId="u1")
    info = json.loads(db.rows[-1]["info"])
    assert info == {"offload": "group", "pausedReason": "gpu_in_use"}
    hb.set("idle")
    assert json.loads(db.rows[-1]["info"]) == {"offload": "group"}  # pausedReason cleared


def test_bad_state_or_kind_is_rejected():
    db = Db()
    with pytest.raises(ValueError):
        make(db).set("online")
    with pytest.raises(ValueError):
        make(db, kind="laptop")


def test_real_thread_beats_repeatedly():
    db = Db()
    hb = make(db, interval_s=0.01).start()
    deadline = time.monotonic() + 5
    while len(db.rows) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    hb.stop()
    assert len(db.rows) >= 3
    assert db.rows[-1]["state"] == "stopped"


def test_a_value_json_cannot_encode_never_stops_the_heartbeat():
    from datetime import datetime
    from decimal import Decimal

    db = Db()
    hb = make(db, info={"version": Decimal("1.5")})
    hb.set("paused", pausedReason=datetime(2026, 12, 8))  # not JSON-serializable by default
    assert db.rows and json.loads(db.rows[-1]["info"]) == {"version": "1.5", "pausedReason": "2026-12-08 00:00:00"}
    circular: dict = {}
    circular["self"] = circular
    hb.info = {"version": circular}
    assert hb.beat() is True  # still written (as text), never raises


def test_the_thread_keeps_beating_after_a_bad_info_value():
    db = Db()
    hb = make(db, interval_s=0.01, info={"version": object()}).start()
    deadline = time.monotonic() + 5
    while len(db.rows) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    alive = hb._thread is not None and hb._thread.is_alive()
    hb.stop()
    assert len(db.rows) >= 3 and alive


def test_stop_returns_in_time_even_when_the_database_hangs():
    """The worker must be able to exit (and free the GPU lock) when Neon hangs on connect."""

    class HangingDb(Db):
        hang = 0.0

        def connect(self) -> FakeConn:
            if self.hang:
                time.sleep(self.hang)
            return super().connect()

    db = HangingDb()
    hb = make(db, interval_s=30).start()
    deadline = time.monotonic() + 2
    while not db.rows and time.monotonic() < deadline:
        time.sleep(0.01)
    hb._close()
    db.hang = 4.0
    hb.set("busy", "job-1")  # wakes the thread, which now hangs in connect()
    time.sleep(0.2)
    t0 = time.monotonic()
    hb.stop(timeout=1.0)
    assert time.monotonic() - t0 < 2.0
