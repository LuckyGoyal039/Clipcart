"""QA (hostile round 4): the heartbeat must not say "GPU worker online" for a worker that cannot take jobs.

It runs on its own thread with its own connection, so before this round it kept writing `idle` every 30 s while
the job loop could not reach the database (or was hung): the app showed "online" and users queued images into
a dead worker. Fakes only: a fake connection, a fake clock, a real heartbeat thread with a short interval.
"""

from __future__ import annotations

import threading
import time
from typing import Any

from clipcart_local.heartbeat import Heartbeat
from clipcart_local.service import WorkerHooks
from clipcart_local.worker import StopFlag, run_loop
from conftest import FakeRepo
from qa_worker.netfakes import Clock, Net


class Conn:
    def __init__(self) -> None:
        self.rows: list[dict[str, Any]] = []
        self.closed = False

    def execute(self, sql: str, params: Any = None) -> Any:
        if self.closed:
            raise RuntimeError("closed")
        self.rows.append(dict(params))
        return self

    def close(self) -> None:
        self.closed = True


def _hb(clock: Any = time.monotonic, interval: float = 0.02) -> tuple[Heartbeat, list[Conn]]:
    conns: list[Conn] = []

    def connect() -> Conn:
        conns.append(Conn())
        return conns[-1]

    return Heartbeat(connect, "host:1", "host", ["generate"], interval_s=interval, clock=clock), conns


def _writes(conns: list[Conn]) -> int:
    return sum(len(c.rows) for c in conns)


def _wait_for(pred: Any, timeout: float = 5.0) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.01)
    return False


def test_no_idle_rows_while_the_job_loop_has_lost_the_database():
    """End to end: run_loop + WorkerHooks + a real heartbeat thread. While every reconnect fails, the heartbeat
    writes nothing (the row goes stale -> "offline"); once the loop is back, it writes `idle` again."""
    hb, conns = _hb()
    store = FakeRepo()
    clock = Clock()
    net = Net(store, clock)
    repo = net.connect()
    hb.set("idle")
    hb.start()
    try:
        assert _wait_for(lambda: _writes(conns) >= 2)
        seen: dict[str, int] = {}
        stop = StopFlag()

        def reconnect() -> Any:
            if "before" not in seen:
                seen["before"] = _writes(conns)
                time.sleep(0.3)  # ~15 heartbeat intervals while the DB is down
                seen["during"] = _writes(conns) - seen["before"]
                raise OSError("network down")
            stop.requested = True
            return net.connect()

        from clipcart_local.worker import Runtime

        rt = Runtime(repo=repo, storage=None, engine=None, faces=None)
        net.drop(until=clock() + 1)
        run_loop(rt, stop, sleep=clock.sleep, reconnect=reconnect, hooks=WorkerHooks(hb), poll_s=0.01)
        assert seen["during"] <= 1, f"{seen['during']} heartbeat rows written while the worker could not claim"
        WorkerHooks(hb).idle(StopFlag())  # the loop is back
        before = _writes(conns)
        assert _wait_for(lambda: _writes(conns) > before), "the heartbeat never came back"
    finally:
        hb.stop(timeout=2)


def test_a_silent_job_loop_stops_the_heartbeat():
    """The loop hung (no touch for longer than the stall limit): the thread stops vouching for it."""
    clock = Clock()
    hb, conns = _hb(clock)
    hb.set("idle")
    assert hb.vouch()
    clock.t += 179
    assert hb.vouch()
    clock.t += 2
    assert not hb.vouch()
    hb.touch()
    assert hb.vouch()
    hb.set("busy", "job-1")  # a job may run long; it touches on every progress write
    clock.t += 1000
    assert hb.vouch()
    clock.t += 1000
    assert not hb.vouch()


def test_hold_is_immediate_and_ends_with_the_next_set():
    hb, _ = _hb()
    hb.set("idle")
    hb.hold()
    assert not hb.vouch()
    hb.set("idle")  # the loop claimed again (unchanged state still counts as a check-in)
    assert hb.vouch()


def test_the_stopped_row_is_still_written_while_held():
    """Exiting is always honest: stop() writes `stopped` even while held."""
    hb, conns = _hb()
    hb.hold()
    hb.stop(timeout=1)
    assert conns and conns[-1].rows[-1]["state"] == "stopped"


def test_reset_connection_drops_the_old_socket_before_the_next_write():
    hb, conns = _hb()
    assert hb.beat()
    first = conns[-1]
    hb.reset_connection()
    assert hb.beat()
    assert first.closed and conns[-1] is not first


def test_resume_hook_resets_the_heartbeat_connection():
    calls: list[str] = []

    class H:
        def reset_connection(self) -> None:
            calls.append("reset")

        def hold(self) -> None:
            calls.append("hold")

    hooks = WorkerHooks(H())
    hooks.resumed()
    hooks.db_down()
    assert calls == ["reset", "hold"]
    WorkerHooks(object()).resumed()  # an old/fake heartbeat without the methods: never raises


def test_progress_writes_keep_a_long_job_vouched(runtime, repo):
    """process_job calls rt.alive after each progress write (Heartbeat.touch)."""
    from conftest import JOB

    touches: list[int] = []
    runtime.alive = lambda: touches.append(1)
    repo.add()
    run_loop(runtime, StopFlag(), once=True)
    assert repo.jobs[JOB]["status"] == "done"
    assert len(touches) >= 2


def test_heartbeat_thread_never_dies_on_a_vouch_error():
    hb, conns = _hb()

    def boom() -> bool:
        raise RuntimeError("x")

    hb.vouch = boom  # type: ignore[method-assign]
    hb.start()
    time.sleep(0.1)
    assert hb._thread is not None and hb._thread.is_alive()
    hb.stop(timeout=1)
    _ = threading.active_count()
