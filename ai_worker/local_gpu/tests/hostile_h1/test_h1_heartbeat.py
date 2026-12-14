"""Hostile: Heartbeat (plan P3 §3.1) with fake connections. No real DB."""

from __future__ import annotations

import threading
import time
import uuid
from typing import Any

import pytest

from clipcart_local import heartbeat as H


class UndefinedTable(Exception):
    sqlstate = "42P01"


class Db:
    def __init__(self) -> None:
        self.rows: list[dict[str, Any]] = []
        self.connects = 0
        self.fail_exec: list[BaseException] = []
        self.fail_connect = 0
        self.connect_delay = 0.0
        self.lock = threading.Lock()

    def connect(self) -> "Conn":
        self.connects += 1
        if self.connect_delay:
            time.sleep(self.connect_delay)
        if self.fail_connect:
            self.fail_connect -= 1
            raise OSError("refused")
        return Conn(self)


class Conn:
    def __init__(self, db: Db) -> None:
        self.db = db
        self.closed = False

    def execute(self, sql: str, params: dict[str, Any]) -> None:
        assert sql == H.UPSERT_SQL
        if self.db.fail_exec:
            raise self.db.fail_exec.pop(0)
        with self.db.lock:
            self.db.rows.append(dict(params))

    def close(self) -> None:
        self.closed = True


def hb(db: Db, **kw: Any) -> H.Heartbeat:
    kw.setdefault("interval_s", 30.0)
    types = kw.pop("types", ("generate",))
    return H.Heartbeat(db.connect, "test:h1:1", "h1host", types, **kw)


def test_set_writes_immediately_with_types_and_kind():
    db = Db()
    h = hb(db, types=("analyze_photos",))
    h.set("idle")
    assert db.rows[-1]["state"] == "idle" and db.rows[-1]["types"] == ["analyze_photos"]
    assert db.rows[-1]["kind"] == "local" and db.rows[-1]["id"] == "test:h1:1"


def test_same_state_twice_writes_once():
    db = Db()
    h = hb(db)
    h.set("idle")
    h.set("idle")
    assert len(db.rows) == 1


def test_busy_job_id_is_a_string_and_idle_clears_it():
    db = Db()
    h = hb(db)
    jid = uuid.uuid4()
    h.set("busy", jid)
    assert db.rows[-1]["job"] == str(jid)
    h.set("idle")
    assert db.rows[-1]["job"] is None


def test_info_allow_list_on_init_and_set():
    """Plan §0.1: info allow-list is offload, version, pausedReason. Nothing else is ever written."""
    import json

    db = Db()
    h = hb(db, info={"offload": "group", "token": "s3cr3t", "DATABASE_URL": "postgres://x"})
    h.set("paused", pausedReason="gpu_in_use", email="a@b.c", password="p")
    info = json.loads(db.rows[-1]["info"])
    assert info == {"offload": "group", "pausedReason": "gpu_in_use"}


def test_info_allow_list_keeps_the_video_engine_and_still_drops_secrets():
    """V3 adds `videoEngine` (the engine's capabilities) to the allow-list; nothing else changes."""
    import json

    db = Db()
    ve = {"engine": "kenburns@2", "cameras": ["auto"], "intensity": True, "endFrame": True, "durations": [3],
          "aspects": ["square"]}
    h = hb(db, info={"videoEngine": ve, "token": "s3cr3t", "email": "a@b.c"})
    h.set("idle", token="t2", email="x@y.z")
    info = json.loads(db.rows[-1]["info"])
    assert info == {"videoEngine": ve}
    h.set("paused", pausedReason="gpu_in_use")
    assert json.loads(db.rows[-1]["info"]) == {"videoEngine": ve, "pausedReason": "gpu_in_use"}  # survives pause


def test_leaving_paused_drops_paused_reason():
    import json

    db = Db()
    h = hb(db)
    h.set("paused", pausedReason="gpu_in_use")
    h.set("idle")
    assert "pausedReason" not in json.loads(db.rows[-1]["info"])


def test_execute_error_never_raises_and_reconnects():
    db = Db()
    h = hb(db)
    db.fail_exec = [RuntimeError("ssl eof")]
    h.set("idle")  # fails, swallowed
    assert db.rows == []
    assert h.beat() is True  # next beat reconnects
    assert db.connects == 2 and db.rows[-1]["state"] == "idle"


def test_connect_error_never_raises():
    db = Db()
    db.fail_connect = 3
    h = hb(db)
    for _ in range(3):
        assert h.beat() is False
    assert h.beat() is True


def test_failure_logged_once_per_streak(monkeypatch, logrec):
    monkeypatch.setattr(H, "log", logrec)
    db = Db()
    db.fail_connect = 3
    h = hb(db)
    for _ in range(4):
        h.beat()
    db.fail_exec = [RuntimeError("ssl eof"), RuntimeError("ssl eof")]  # second streak
    for _ in range(3):
        h.beat()
    assert len(logrec.named("heartbeat_failed")) == 2
    assert len(logrec.named("heartbeat_recovered")) == 2


def test_undefined_table_disables_and_stops_connecting():
    db = Db()
    db.fail_exec = [UndefinedTable("relation worker_heartbeats does not exist")]
    h = hb(db)
    h.set("idle")
    assert h.disabled is True
    n = db.connects
    h.set("busy", uuid.uuid4())
    h.stop()
    assert db.connects == n and db.rows == []


def test_psycopg_undefined_table_class_disables():
    import psycopg

    db = Db()
    db.fail_exec = [psycopg.errors.UndefinedTable("nope")]
    h = hb(db)
    assert h.beat() is False and h.disabled is True


def test_invalid_kind_rejected():
    with pytest.raises(ValueError):
        H.Heartbeat(Db().connect, "x:1", "x", ("generate",), kind="cloud")


def test_stop_writes_stopped_with_no_job():
    db = Db()
    h = hb(db)
    h.set("busy", uuid.uuid4())
    h.stop()
    assert db.rows[-1]["state"] == "stopped" and db.rows[-1]["job"] is None


def test_real_thread_beats_repeatedly_and_stop_is_last_write():
    db = Db()
    h = hb(db, interval_s=0.01).start()
    deadline = time.monotonic() + 3
    while len(db.rows) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    h.stop()
    assert len(db.rows) >= 3
    assert db.rows[-1]["state"] == "stopped"
    n = len(db.rows)
    time.sleep(0.1)
    assert len(db.rows) == n  # no beat after stop


def test_set_wakes_the_thread_immediately():
    db = Db()
    h = hb(db, interval_s=30).start()
    deadline = time.monotonic() + 2
    while not db.rows and time.monotonic() < deadline:
        time.sleep(0.01)
    t0 = time.monotonic()
    h.set("busy", uuid.uuid4())
    while db.rows[-1]["state"] != "busy" and time.monotonic() - t0 < 2:
        time.sleep(0.01)
    assert db.rows[-1]["state"] == "busy" and time.monotonic() - t0 < 1.0
    h.stop()


def test_stop_returns_within_5s_even_when_the_db_hangs():
    """Plan §3.1: `stop()` writes `stopped` and joins within 5 s. With the DB hanging on connect (Neon down,
    connect_timeout=15 s), stop() must still return in about 5 s so the worker can exit and free the GPU lock."""
    db = Db()
    h = hb(db, interval_s=30).start()
    deadline = time.monotonic() + 2
    while not db.rows and time.monotonic() < deadline:
        time.sleep(0.01)
    # the connection drops; the next connect hangs 8 s
    h._close()
    db.connect_delay = 8.0
    h.set("busy", uuid.uuid4())  # wakes the thread, which now hangs in connect()
    time.sleep(0.2)
    t0 = time.monotonic()
    h.stop()
    took = time.monotonic() - t0
    assert took < 6.0, f"stop() took {took:.1f}s"


def test_concurrent_set_from_main_thread_never_raises():
    db = Db()
    h = hb(db, interval_s=0.001).start()
    errors: list[BaseException] = []
    for i in range(300):
        try:
            h.set("busy" if i % 2 else "idle", uuid.uuid4() if i % 2 else None)
        except BaseException as e:  # noqa: BLE001
            errors.append(e)
    h.stop()
    assert errors == []
    # every written row is a consistent pair: busy has a job, idle/stopped has none
    for r in db.rows:
        assert (r["state"] == "busy") == (r["job"] is not None) or r["state"] == "starting"


def test_unserializable_info_value_never_raises_from_beat():
    """Plan §3.1: the heartbeat "never raises". An info value json cannot encode must not escape beat()/set()."""
    db = Db()
    h = hb(db)
    h.set("paused", pausedReason={"nested": object()})  # must not raise


def test_thread_keeps_beating_after_a_bad_info_value():
    """If one beat cannot be encoded, the daemon thread must survive and keep beating once the value is fixed;
    otherwise the worker silently goes 'offline' and its jobs become sweepable."""
    db = Db()
    h = hb(db, interval_s=0.01).start()
    try:
        h.set("paused", pausedReason={"nested": object()})
    except Exception:  # noqa: BLE001 - the previous test covers set() raising
        pass
    time.sleep(0.1)
    h.set("idle")
    n = len(db.rows)
    time.sleep(0.3)
    alive = h._thread is not None and h._thread.is_alive()
    h.stop()
    assert alive and len(db.rows) > n
