"""Hostile: worker.main() wiring with the REAL Heartbeat, WorkerHooks, wait_for_gpu and GpuLock (in a tmp
LOCALAPPDATA), everything else faked. No DB, no storage, no models, no GPU, never the real gpu.lock.

Plan refs: §3.1 main() order, "A worker without generate in its types (A's analyzer) never locks", §7 "A's
analyzer ... its row has job_types={analyze_photos}. It never ... takes the lock, and its jobs are never swept";
worker.py: "A test run (one job id, or only test users' jobs) never shows up as an online worker and never sweeps"."""

from __future__ import annotations

import os
import threading
import uuid
from pathlib import Path
from typing import Any

import pytest

from clipcart_local import heartbeat as H
from clipcart_local import service as SV
from clipcart_local import worker as W


class Rec:
    def __init__(self) -> None:
        self.upserts: list[dict[str, Any]] = []
        self.events: list[str] = []
        self.sweepers: list[dict[str, Any]] = []
        self.lock = threading.Lock()
        self.hb_fail: BaseException | None = None


@pytest.fixture
def wired(monkeypatch, tmp_path):
    rec = Rec()
    import torch

    from clipcart_local import config, db, storage

    lad = Path(os.environ["LOCALAPPDATA"])  # tmp (conftest)
    assert str(tmp_path) in str(lad)
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(config.Settings, "from_env", classmethod(lambda cls, path=None, environ=None: cls(
        database_url="postgresql://x", s3_endpoint="http://s3", s3_region="r", s3_access_key_id="a",
        s3_secret_access_key="b", s3_bucket="c", worker_id="h1host:4242")))

    class Conn:
        def execute(self, sql: str, params: Any = None) -> Any:
            if sql == H.UPSERT_SQL:
                if rec.hb_fail is not None:
                    raise rec.hb_fail
                with rec.lock:
                    rec.upserts.append(dict(params))
            return None

        def close(self) -> None:
            pass

    monkeypatch.setattr(db, "connect", lambda url, schema=None: Conn())

    class FakeRepo:
        def __init__(self, conn: Any, worker_id: str, schema: str = "public", **kw: Any) -> None:
            rec.repo_kw = kw
            self.conn = Conn()

        def missing_tables(self) -> list[str]:
            return []

        def reset_stale(self, prefix: str, age: Any) -> list[Any]:
            rec.events.append("reset_stale")
            return []

    monkeypatch.setattr(db, "PgRepo", FakeRepo)
    monkeypatch.setattr(storage.S3Storage, "from_settings", classmethod(lambda cls, s: object()))

    class SpySweeper:
        def __init__(self, connect: Any, st: Any, **kw: Any) -> None:
            rec.sweepers.append(kw)

        def startup(self) -> None:
            rec.events.append("sweep_startup")

        def tick(self) -> None:
            rec.events.append("sweep_tick")

    monkeypatch.setattr(W, "IdleSweeper", SpySweeper)
    monkeypatch.setattr(W, "load_models", lambda offload: (object(), object(), 1))
    monkeypatch.setattr(W, "load_face_models", lambda: (None, object(), 1))
    monkeypatch.setattr(W.StopFlag, "install", lambda self: None)

    def fake_loop(rt: Any, stop: Any, **kw: Any) -> int:
        hooks = kw["hooks"]
        rec.events.append("run_loop")
        import time as _t

        job = {"id": str(uuid.uuid4()), "type": "generate", "payload": {}}
        hooks.idle(stop)
        _t.sleep(0.2)  # a real job takes minutes; give the heartbeat thread time to write each state
        hooks.busy(job)
        _t.sleep(0.2)
        hooks.done(job, stop)
        _t.sleep(0.2)
        hooks.idle(stop)
        return 0

    monkeypatch.setattr(W, "run_loop", fake_loop)
    rec.lad = lad
    return rec


def states(rec: Rec) -> list[str]:
    return [u["state"] for u in rec.upserts]


@pytest.mark.parametrize("argv", [
    ["--job-id", "00000000-0000-4000-8000-000000000000"],
    ["--user-email-like", "e2e-%@test.clipcart.local"],
    ["--types", "analyze_photos", "--job-id", "00000000-0000-4000-8000-000000000000"],
])
def test_test_runs_write_no_heartbeat_and_never_sweep(wired, argv):
    assert W.main(argv) == 0
    assert wired.upserts == [], f"heartbeat rows written by a test run: {states(wired)}"
    assert wired.sweepers == [] and "sweep_startup" not in wired.events and "sweep_tick" not in wired.events


def test_analyzer_only_beats_as_analyze_only_never_locks_never_sweeps(wired):
    assert W.main(["--types", "analyze_photos"]) == 0
    assert wired.upserts, "the analyzer should still report its own heartbeat row (plan §7)"
    assert all(u["types"] == ["analyze_photos"] for u in wired.upserts)
    assert wired.sweepers == [] and "sweep_tick" not in wired.events
    assert not (wired.lad / "clipcart" / "gpu.lock").exists()  # never even opened the lock file
    assert states(wired)[-1] == "stopped"


def test_default_worker_reports_both_types_and_sweeps_as_itself(wired):
    assert W.main([]) == 0
    assert wired.upserts[0]["types"][:2] == ["generate", "analyze_photos"]  # + generate_video when ffmpeg is there
    assert wired.upserts[0]["id"] == "h1host:4242"  # = jobs.locked_by
    assert wired.sweepers and wired.sweepers[0]["me"] == "h1host:4242"
    assert wired.events.index("reset_stale") < wired.events.index("sweep_startup") < wired.events.index("run_loop")
    s = states(wired)
    assert "busy" in s and "idle" in s and s[-1] == "stopped"
    busy = [u for u in wired.upserts if u["state"] == "busy"]
    assert busy[0]["job"] is not None
    assert "sweep_tick" in wired.events


def test_generate_worker_holds_the_lock_for_its_life_and_releases_it(wired):
    """While main() runs, a second lock on the same (tmp) path must fail; afterwards it must succeed."""
    seen: dict[str, Any] = {}
    orig = W.run_loop

    def loop_checking_lock(rt: Any, stop: Any, **kw: Any) -> int:
        other = SV.GpuLock(wired.lad / "clipcart" / "gpu.lock")
        try:
            other.acquire()
            seen["second_lock"] = "acquired"
            other.release()
        except SV.GpuLockHeld:
            seen["second_lock"] = "held"
        return orig(rt, stop, **kw)

    W.run_loop = loop_checking_lock
    try:
        assert W.main([]) == 0
    finally:
        W.run_loop = orig
    assert seen["second_lock"] == "held"
    again = SV.GpuLock(wired.lad / "clipcart" / "gpu.lock").acquire()
    again.release()


def test_bench_holding_the_lock_pauses_then_stop_file_exits_cleanly(wired):
    """Plan §3.1 wait_for_gpu: while the lock is held the heartbeat is `paused` (pausedReason gpu_in_use); the
    stop file interrupts the wait. No sweep, no reset, no model load happen before the lock is ours."""
    import json

    bench = SV.GpuLock(wired.lad / "clipcart" / "gpu.lock").acquire()
    stop_file = wired.lad / "clipcart" / "worker.stop"
    # "worker-control pause" 1.5 s later (the wait loop checks the stop file every 0.25 s)
    t = threading.Timer(1.5, lambda: stop_file.write_text("", encoding="utf-8"))
    t.start()
    try:
        assert W.main(["--stop-file", str(stop_file)]) == 0
    finally:
        t.cancel()
        bench.release()
    assert "reset_stale" not in wired.events and wired.sweepers == []
    paused = [u for u in wired.upserts if u["state"] == "paused"]
    assert paused and json.loads(paused[-1]["info"]).get("pausedReason") == "gpu_in_use"
    assert states(wired)[-1] == "stopped"


def test_missing_heartbeat_table_never_blocks_the_worker(wired):
    class UndefinedTable(Exception):
        sqlstate = "42P01"

    wired.hb_fail = UndefinedTable("relation does not exist")
    assert W.main([]) == 0
    assert "run_loop" in wired.events and wired.upserts == []


def test_stop_file_seen_when_idle_skips_the_sweep_tick(wired, tmp_path):
    stop_file = tmp_path / "w.stop"
    stop_file.write_text("", encoding="utf-8")
    hooks = SV.WorkerHooks(None, type("Sw", (), {"tick": lambda self: wired.events.append("sweep_tick")})(), stop_file)
    stop = W.StopFlag()
    hooks.idle(stop)
    assert stop.requested is True and "sweep_tick" not in wired.events


def test_idle_hook_swallows_sweeper_errors():
    class Sw:
        def tick(self) -> None:
            raise RuntimeError("db gone")

    stop = W.StopFlag()
    SV.WorkerHooks(None, Sw(), None).idle(stop)
    assert stop.requested is False
