"""Service pieces of the worker: hooks around the loop, the stop file, priority, the shared GPU lock."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

from clipcart_local import service
from clipcart_local.service import GpuLock, GpuLockHeld, WorkerHooks, apply_priority, wait_for_gpu
from clipcart_local.worker import StopFlag, run_loop

BENCH_GPU = Path(__file__).resolve().parents[2] / "bench" / "src" / "clipcart_bench" / "gpu.py"


class RecHb:
    def __init__(self) -> None:
        self.states: list[tuple[str, Any, dict[str, Any]]] = []

    def set(self, state: str, job: Any = None, **info: Any) -> None:
        self.states.append((state, job, info))


class RecSweeper:
    def __init__(self) -> None:
        self.ticks = 0

    def tick(self) -> None:
        self.ticks += 1


def test_hook_order_busy_done_idle(runtime, repo):
    repo.add()
    hb, sw = RecHb(), RecSweeper()
    stop = StopFlag()
    calls = {"n": 0}

    def sleep(_s: float) -> None:
        calls["n"] += 1
        stop.requested = True  # end after the first idle

    run_loop(runtime, stop, poll_s=0.01, sleep=sleep, hooks=WorkerHooks(hb, sw, None))
    assert [s[0] for s in hb.states] == ["busy", "idle", "idle"]
    assert hb.states[0][1] == "job-1"
    assert sw.ticks == 1
    assert repo.jobs["job-1"]["status"] == "done"


def test_stop_file_ends_the_loop_after_the_job(runtime, repo, tmp_path):
    repo.add()
    stop_file = tmp_path / "worker.stop"
    stop_file.write_text("")
    sw = RecSweeper()
    stop = StopFlag()
    code = run_loop(runtime, stop, poll_s=0.01, sleep=lambda s: None, hooks=WorkerHooks(RecHb(), sw, stop_file))
    assert code == 0 and stop.requested
    assert repo.jobs["job-1"]["status"] == "done"  # the claimed job finished first
    assert sw.ticks == 0


def test_hooks_never_raise():
    class Boom:
        def set(self, *a: Any, **k: Any) -> None:
            raise RuntimeError("db")

        def tick(self) -> None:
            raise RuntimeError("db")

    h = WorkerHooks(Boom(), Boom(), None)
    stop = StopFlag()
    h.idle(stop)
    h.busy({"id": "j"})
    h.done({"id": "j"}, stop)


class FakeKernel32:
    def __init__(self) -> None:
        self.calls: list[int] = []

    def GetCurrentProcess(self) -> int:  # noqa: N802
        return -1

    def SetPriorityClass(self, handle: int, cls: int) -> int:  # noqa: N802
        self.calls.append(cls)
        return 1


def test_priority_only_when_asked():
    k = FakeKernel32()
    assert apply_priority({}, k) is False and k.calls == []
    assert apply_priority({"CLIPCART_WORKER_PRIORITY": "normal"}, k) is False and k.calls == []
    assert apply_priority({"CLIPCART_WORKER_PRIORITY": "below_normal"}, k) is True
    assert k.calls == [0x4000]


def test_wait_for_gpu_pauses_while_the_lock_is_held(tmp_path):
    path = tmp_path / "gpu.lock"
    other = GpuLock(path).acquire()  # e.g. a bench run
    hb = RecHb()
    stop = StopFlag()
    mine = GpuLock(path)
    sleeps = {"n": 0}

    def sleep(_s: float) -> None:
        sleeps["n"] += 1
        if sleeps["n"] == 3:
            other.release()

    assert wait_for_gpu(mine, hb, stop, None, poll_s=0.0001, sleep=sleep) is True
    assert mine.held
    assert hb.states[0] == ("paused", None, {"pausedReason": "gpu_in_use"})
    mine.release()


def test_wait_for_gpu_stops_on_the_stop_file(tmp_path):
    path = tmp_path / "gpu.lock"
    other = GpuLock(path).acquire()
    stop_file = tmp_path / "worker.stop"
    stop_file.write_text("")
    stop = StopFlag()
    assert wait_for_gpu(GpuLock(path), RecHb(), stop, stop_file, poll_s=0.01, sleep=lambda s: None) is False
    assert stop.requested
    other.release()


def test_gpu_lock_is_exclusive_and_reusable(tmp_path):
    path = tmp_path / "gpu.lock"
    a = GpuLock(path).acquire()
    with pytest.raises(GpuLockHeld):
        GpuLock(path).acquire()
    a.release()
    b = GpuLock(path).acquire()
    b.release()


def test_gpu_lock_default_path(monkeypatch, tmp_path):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    assert service.default_lock_path() == tmp_path / "clipcart" / "gpu.lock"
    assert GpuLock().path.parts[-2:] == ("clipcart", "gpu.lock")
    assert service.default_stop_file() == tmp_path / "clipcart" / "worker.stop"


@pytest.mark.skipif(not BENCH_GPU.is_file(), reason="the bench (track C) has not merged yet")
def test_gpu_lock_matches_the_bench():
    text = BENCH_GPU.read_text(encoding="utf-8")
    assert '"gpu.lock"' in text and "LK_NBLCK" in text and "seek(0)" in text
    assert "msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)" in text
    assert 'Path(local) / "clipcart"' in text


def test_service_args_defaults(monkeypatch, tmp_path):
    from clipcart_local.worker import build_parser

    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    a = build_parser().parse_args([])
    assert a.sweep_every_minutes == 10.0 and a.no_gpu_lock is False
    assert a.stop_file.endswith(str(Path("clipcart") / "worker.stop"))


@pytest.mark.skipif(sys.platform != "win32", reason="Windows priority classes")
def test_real_priority_call_works_on_this_process():
    k = service._kernel32()
    before = service.current_priority_class()
    try:
        assert apply_priority({"CLIPCART_WORKER_PRIORITY": "below_normal"}) is True
        assert service.current_priority_class() == 0x4000
    finally:
        k.SetPriorityClass(k.GetCurrentProcess(), before)
