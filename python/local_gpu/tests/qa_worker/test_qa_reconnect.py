"""QA (hostile round 4): the overnight incident. The worker was left idle while the laptop slept; its claim
connection died, reconnects failed hours apart, and by morning it was alive but never claimed again.

Everything is faked: a fake clock (sleep advances it), a network that drops and comes back, a connect that hangs.
"""

from __future__ import annotations

import threading
from typing import Any

import pytest

from clipcart_local import worker as W
from clipcart_local.worker import EXIT_OK, EXIT_RETIRED, StopFlag, run_loop
from conftest import GEN, JOB, FakeRepo
from qa_worker.netfakes import Clock, Net, OperationalError, add_reset_own_orphans

HOUR = 3600.0


def _world(runtime: Any) -> tuple[FakeRepo, Clock, Net]:
    store: FakeRepo = runtime.repo
    clock = Clock()
    net = Net(store, clock)
    runtime.repo = net.connect()
    runtime.clock = clock
    return store, clock, net


def loop(runtime: Any, stop: StopFlag, clock: Clock, sleep: Any = None, **kw: Any) -> int:
    """run_loop on the fake clock. (Falls back to patching worker.time for a run_loop without `clock`, so the same
    tests can be pointed at the code from before the fix.)"""
    sleep = sleep or clock.sleep
    try:
        return run_loop(runtime, stop, sleep=sleep, clock=clock, **kw)
    except TypeError as exc:
        if "unexpected keyword argument" not in str(exc):
            raise
    import time as real_time
    import types

    kw.pop("connect_deadline_s", None)
    kw.pop("gpu_check", None)
    W.time = types.SimpleNamespace(monotonic=clock, sleep=sleep, perf_counter=real_time.perf_counter,
                                   time=real_time.time)
    try:
        return run_loop(runtime, stop, sleep=sleep, **kw)
    finally:
        W.time = real_time


def _guard(clock: Clock, stop: StopFlag, limit: float) -> None:
    """Never loop forever: stop the worker once the fake clock passes `limit`."""
    clock.on_sleep.append(lambda t: setattr(stop, "requested", True) if t > limit else None)


def test_db_lost_while_idle_recovers_within_a_minute_of_the_network_coming_back(runtime):
    """3 hours offline (Wi-Fi gone, no sleep): once the network is back, the next job is claimed within ~60 s."""
    store, clock, net = _world(runtime)
    stop = StopFlag()
    t0 = clock()
    back = t0 + 3 * HOUR
    net.drop(until=back)
    queued = {}

    def queue_job(t: float) -> None:
        if t >= back and not queued:
            store.add()
            queued["at"] = t

    clock.on_sleep.append(queue_job)
    _guard(clock, stop, back + 600)
    assert loop(runtime, stop, clock, reconnect=net.connect, max_jobs=1) == EXIT_OK
    assert store.jobs[JOB]["status"] == "done", "the worker never claimed again after the network came back"
    assert clock() - back <= 60, f"took {clock() - back:.0f} s after the network came back"


def test_a_failed_reconnect_never_reuses_the_dead_connection(runtime):
    """Old loop: reconnect failed -> claim() again on the SAME dead connection (an instant second failure, and on a
    half-open socket a claim that hangs). The dead connection must be closed and never used again."""
    store, clock, net = _world(runtime)
    first = runtime.repo
    stop = StopFlag()
    net.drop(until=clock() + 120)
    _guard(clock, stop, clock() + 300)
    loop(runtime, stop, clock, reconnect=net.connect, max_jobs=1)
    assert first.calls.count("claim") == 1, f"dead connection used again: {first.calls}"
    assert first.closed, "the dead connection was leaked (never closed)"


def test_reconnect_backoff_is_capped(runtime):
    """While offline the reconnect attempts never get further apart than ~30 s (the old loop: 10 s, but a hung
    attempt in between made them hours apart)."""
    store, clock, net = _world(runtime)
    stop = StopFlag()
    net.drop(until=clock() + HOUR)
    times: list[float] = []
    orig = net.connect

    def connect() -> Any:
        times.append(clock())
        return orig()

    _guard(clock, stop, clock() + HOUR + 120)
    loop(runtime, stop, clock, reconnect=connect, max_jobs=1)
    gaps = [b - a for a, b in zip(times, times[1:])]
    assert gaps and max(gaps) <= 31, max(gaps)
    assert len(times) < 400, "reconnects must back off, not spin"


def test_a_hanging_connect_is_abandoned_and_retried(runtime):
    """The morning after: a reconnect that never returns (DNS / socket hang right after resume) must not freeze
    the worker for good. Real threads; the connect deadline is shrunk to 0.3 s."""
    store, clock, net = _world(runtime)
    store.add()
    stop = StopFlag()
    runtime.repo.close()  # the claim connection is dead
    hang = threading.Event()
    net.hang = hang
    result: dict[str, Any] = {}

    def go() -> None:
        try:
            result["code"] = run_loop(runtime, stop, sleep=clock.sleep, clock=clock, reconnect=net.connect,
                                      max_jobs=1, connect_deadline_s=0.3)
        except TypeError:  # an old run_loop without connect_deadline_s: same call, no deadline
            result["code"] = run_loop(runtime, stop, sleep=clock.sleep, reconnect=net.connect, max_jobs=1)

    t = threading.Thread(target=go, daemon=True)
    t.start()
    t.join(15)
    finished = "code" in result  # before the hang is released
    hang.set()
    stop.requested = True
    t.join(5)
    assert finished, "the worker hung inside reconnect() until the connect itself returned"
    assert result["code"] == EXIT_OK and store.jobs[JOB]["status"] == "done"


def test_a_claim_whose_reply_was_lost_is_given_back_after_reconnect(runtime):
    """The claim UPDATE commits on the server, then the connection drops before the row arrives. The job sits in
    `running` under this worker's id: the sweeper skips its own jobs and the heartbeat is fresh, so nothing else
    ever resets it. After reconnecting, the worker must give it back and run it."""
    store, clock, net = _world(runtime)
    add_reset_own_orphans(store)
    store.add()
    real_claim = store.claim
    lost = {"done": False}

    def claim_then_drop() -> Any:
        job = real_claim()
        if job is not None and not lost["done"]:
            lost["done"] = True
            net.drop(until=clock() + 5)
            raise OperationalError("server closed the connection unexpectedly")
        return job

    store.claim = claim_then_drop  # type: ignore[method-assign]
    stop = StopFlag()
    _guard(clock, stop, clock() + 600)
    assert loop(runtime, stop, clock, reconnect=net.connect, max_jobs=1) == EXIT_OK
    assert store.jobs[JOB]["status"] == "done", f"job left {store.jobs[JOB]['status']!r}"


def test_a_job_whose_final_write_failed_is_not_left_running(runtime):
    """A worker bug mid-job while the DB drops: the failure write fails too (fail_write_failed). The old loop moved
    on and the job stayed `running` under this worker forever (the 16:04 'fail_write_failed' line of the log)."""
    store, clock, net = _world(runtime)
    add_reset_own_orphans(store)
    store.add()

    real_reference = store.reference_photo

    def broken_reference(character_id: Any) -> Any:
        store.reference_photo = real_reference  # type: ignore[method-assign]
        net.drop(until=clock() + 5)
        raise RuntimeError("bug")

    store.reference_photo = broken_reference  # type: ignore[method-assign]
    stop = StopFlag()
    _guard(clock, stop, clock() + 120)
    loop(runtime, stop, clock, reconnect=net.connect)
    assert store.jobs[JOB]["status"] != "running", "job left running under this worker forever"


def test_resume_replaces_the_claim_connection_and_checks_the_gpu(runtime):
    """One 0.25 s sleep slice that took 3 hours = the laptop slept. The worker must not trust the old socket
    (a claim on it can hang until the OS keepalive gives up), and must check CUDA before taking a job."""
    store, clock, net = _world(runtime)
    first = runtime.repo
    stop = StopFlag()
    slept = {"done": False}
    checks: list[float] = []

    def sleep(s: float) -> None:
        if not slept["done"]:
            slept["done"] = True
            net.drop(until=clock() + 3 * HOUR)  # the network is back the moment the laptop wakes
            clock.sleep(3 * HOUR)
            store.add()
            return
        clock.sleep(s)

    def gpu_ok() -> bool:
        checks.append(clock())
        return True

    _guard(clock, stop, clock() + 4 * HOUR)
    assert loop(runtime, stop, clock, sleep, reconnect=net.connect, max_jobs=1, gpu_check=gpu_ok) == EXIT_OK
    assert checks, "no GPU check after resume"
    assert first.calls.count("claim") == 1, "claimed on the pre-sleep connection after resume"
    assert store.jobs[JOB]["status"] == "done"


def test_cuda_lost_after_resume_retires_before_taking_a_job(runtime):
    store, clock, net = _world(runtime)
    stop = StopFlag()
    slept = {"done": False}

    def sleep(s: float) -> None:
        if not slept["done"]:
            slept["done"] = True
            clock.sleep(2 * HOUR)
            store.add()
            return
        clock.sleep(s)

    _guard(clock, stop, clock() + 3 * HOUR)
    code = loop(runtime, stop, clock, sleep, reconnect=net.connect, gpu_check=lambda: False)
    assert code == EXIT_RETIRED
    assert store.jobs[JOB]["status"] == "waiting", "a job was taken with a dead CUDA context"


def test_interruptible_sleep_reports_a_suspend():
    clock = Clock()
    stop = StopFlag()
    jumps = iter([0.25, 7200.0])
    assert W._interruptible_sleep(stop, 1.0, lambda s: clock.sleep(next(jumps, s)), clock) >= 7200
    assert W._interruptible_sleep(stop, 1.0, clock.sleep, clock) == 0


def test_reconnect_failures_are_not_logged_every_attempt(runtime, monkeypatch):
    """A night offline logs a handful of reconnect_failed lines, not thousands."""
    store, clock, net = _world(runtime)
    stop = StopFlag()
    net.drop(until=clock() + 8 * HOUR)
    events: list[str] = []
    real = W.log

    class Spy:
        def __getattr__(self, name: str) -> Any:
            fn = getattr(real, name)

            def call(event: str, *a: Any, **kw: Any) -> Any:
                events.append(event)
                return fn(event, *a, **kw)

            return call

    monkeypatch.setattr(W, "log", Spy())
    _guard(clock, stop, clock() + 8 * HOUR + 120)
    loop(runtime, stop, clock, reconnect=net.connect, max_jobs=1)
    assert net.connect_failures > 900
    assert 5 <= events.count("reconnect_failed") <= 60


def test_call_with_deadline_closes_a_late_connection():
    closed = threading.Event()
    release = threading.Event()

    class Conn:
        def close(self) -> None:
            closed.set()

    def slow() -> Conn:
        release.wait(5)
        return Conn()

    with pytest.raises(TimeoutError):
        W._call_with_deadline(slow, 0.2)
    release.set()
    assert closed.wait(5), "a connection that arrived after the deadline was leaked"
    assert W._call_with_deadline(lambda: 7, 1.0) == 7
    with pytest.raises(ZeroDivisionError):
        W._call_with_deadline(lambda: 1 / 0, 1.0)


def test_generation_requeued_by_own_orphan_reset(runtime):
    """The fake reset puts the generation back to queued, like PgRepo.reset_own_orphans (contract below)."""
    store, clock, net = _world(runtime)
    add_reset_own_orphans(store)
    store.add()
    store.jobs[JOB].update(status="running", locked_by=store.worker_id)
    store.generations[GEN]["status"] = "running"
    assert store.reset_own_orphans() == [{"id": JOB}]
    assert store.generations[GEN]["status"] == "queued"
