"""GPU lock, VRAM preflight and the watchdog (plan R2, R6, §7 test_guards).

  R2  "An exclusive %LOCALAPPDATA%\\clipcart\\gpu.lock (msvcrt) plus a preflight:
       torch.cuda.mem_get_info() must show at least 5 GiB free, otherwise 'stop the local worker'."
  R6  "a watchdog that calls os._exit(75) after 600 s with no on_stage heartbeat (resume continues the run)"

Every lock here lives in a tmp dir (the owner's real gpu.lock is never touched); VRAM is faked.
"""

from __future__ import annotations

import os
import subprocess
import sys
import textwrap
import threading
import time
import types
from pathlib import Path

import pytest

from clipcart_bench import gpu

PY = Path(__file__).resolve().parents[2]  # ai_worker/
CHILD_PATHS = [str(PY / "bench" / "tests"), str(PY / "core" / "tests")]


def child_env(tmp_path: Path) -> dict[str, str]:
    models = tmp_path / "models-empty"
    models.mkdir(exist_ok=True)
    return {**os.environ, "PYTHONPATH": os.pathsep.join(CHILD_PATHS), "CLIPCART_MODELS_DIR": str(models),
            "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "LOCALAPPDATA": str(tmp_path / "lad")}


# ------------------------------------------------------------------ lock
def test_second_lock_in_the_same_process_is_refused(tmp_path):
    p = tmp_path / "gpu.lock"
    a = gpu.GpuLock(p).acquire()
    try:
        with pytest.raises(gpu.GpuLockHeld, match="Stop the local worker"):
            gpu.GpuLock(p).acquire()
    finally:
        a.release()


HOLDER = textwrap.dedent(
    """
    import sys, time
    from clipcart_bench.gpu import GpuLock
    lk = GpuLock(sys.argv[1]).acquire()  # keep a reference: the lock lives with the object
    print("held", flush=True)
    time.sleep(120)
    """
)


def test_lock_held_by_another_process_refuses_and_is_freed_when_that_process_is_killed(tmp_path):
    p = tmp_path / "gpu.lock"
    proc = subprocess.Popen([sys.executable, "-c", HOLDER, str(p)], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env=child_env(tmp_path))
    try:
        assert proc.stdout.readline().strip() == b"held"
        with pytest.raises(gpu.GpuLockHeld) as ei:
            gpu.GpuLock(p).acquire()
        assert "Stop the local worker" in str(ei.value)
    finally:
        proc.kill()  # kill -9: no release() runs
        proc.wait(timeout=30)
    deadline = time.monotonic() + 10
    while True:  # the OS drops the byte lock with the process; no stale lock
        try:
            gpu.GpuLock(p).acquire().release()
            break
        except gpu.GpuLockHeld:
            if time.monotonic() > deadline:
                pytest.fail("lock still held 10 s after the holder was killed")
            time.sleep(0.1)


def test_release_is_idempotent_and_context_manager_releases_on_error(tmp_path):
    p = tmp_path / "gpu.lock"
    lk = gpu.GpuLock(p).acquire()
    lk.release()
    lk.release()
    with pytest.raises(RuntimeError):
        with gpu.GpuLock(p):
            raise RuntimeError("boom")
    gpu.GpuLock(p).acquire().release()


def test_default_lock_path_is_under_localappdata_clipcart(monkeypatch, tmp_path):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    assert gpu.default_lock_path() == tmp_path / "clipcart" / "gpu.lock"


# ------------------------------------------------------------------ VRAM
def test_vram_boundary_at_the_configured_minimum():
    need = int(gpu.MIN_FREE_GIB * 1024**3)
    assert gpu.vram_preflight(lambda: (need, 6 * 1024**3)) == pytest.approx(gpu.MIN_FREE_GIB)
    with pytest.raises(gpu.GpuBusy, match="(?i)stop the local worker"):
        gpu.vram_preflight(lambda: (need - 1, 6 * 1024**3))


def test_no_cuda_gpu_is_refused(monkeypatch):
    fake = types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: False,
                                                           mem_get_info=lambda: pytest.fail("must not query")))
    monkeypatch.setitem(sys.modules, "torch", fake)
    with pytest.raises(gpu.GpuBusy, match="no CUDA"):
        gpu.vram_preflight()


# ------------------------------------------------------------------ watchdog
def test_watchdog_thread_fires_75_once_without_heartbeats():
    exits: list[int] = []
    ev = threading.Event()

    def ex(code):
        exits.append(code)
        ev.set()

    w = gpu.Watchdog(0.2, exit_fn=ex, poll_s=0.02).start()
    try:
        assert ev.wait(5), "watchdog never fired"
        time.sleep(0.2)
        assert exits == [gpu.WATCHDOG_EXIT] == [75]
    finally:
        w.stop()


def test_watchdog_kept_alive_by_heartbeats_and_silent_after_stop():
    exits: list[int] = []
    w = gpu.Watchdog(0.3, exit_fn=exits.append, poll_s=0.02).start()
    for _ in range(15):
        time.sleep(0.05)
        w.beat("generate", 50)
    assert exits == []
    w.stop()
    time.sleep(0.6)
    assert exits == []


def test_runner_heartbeats_the_watchdog_during_each_image_and_warm_up(env, small_config, tmp_path):
    class W:
        beats = 0

        def beat(self, *a):
            W.beats += 1

    env.runner(small_config(), tmp_path / "run", watchdog=W(), warm_up=True).run()
    assert W.beats >= 9  # 8 images + warm-up
