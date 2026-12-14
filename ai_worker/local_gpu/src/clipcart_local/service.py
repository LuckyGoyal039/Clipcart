"""Running the worker as a background service on the laptop: priority, the shared GPU lock, a stop file,
and the hooks the worker loop calls (heartbeat state + idle sweeper).

- Priority: with CLIPCART_WORKER_PRIORITY=below_normal (set by run-worker-service.ps1) the worker lowers
  its own Windows priority class, so games and the desktop stay smooth.
- GPU lock: the SAME lock file and byte as the bench (ai_worker/bench clipcart_bench/gpu.py):
  %LOCALAPPDATA%\\clipcart\\gpu.lock, byte 0, msvcrt on Windows (flock elsewhere). While a bench run holds
  it, the worker waits with its heartbeat `paused` (pausedReason gpu_in_use). Once the worker has it, it
  keeps it for its whole life, so a bench run refuses with its own "stop the local worker" message.
  Only a worker that runs `generate` jobs takes the lock.
- Stop file: %LOCALAPPDATA%\\clipcart\\worker.stop. When it exists the worker exits after the current job
  (worker-control.ps1 pause), and the supervisor waits until it is removed (resume).
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from clipcart_core.log import get_logger

log = get_logger(component="clipcart-local-service")

BELOW_NORMAL_PRIORITY_CLASS = 0x4000
PRIORITY_ENV = "CLIPCART_WORKER_PRIORITY"


def clipcart_dir() -> Path:
    local = os.environ.get("LOCALAPPDATA")
    return Path(local) / "clipcart" if local else Path.home() / ".cache" / "clipcart"


def default_stop_file() -> Path:
    return clipcart_dir() / "worker.stop"


def default_lock_path() -> Path:
    """Same path as clipcart_bench.gpu.default_lock_path (contract-tested)."""
    return clipcart_dir() / "gpu.lock"


def add_service_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--sweep-every-minutes", type=float, default=10.0,
                   help="run the sweeper this often while idle (default 10; 0 = never)")
    p.add_argument("--stop-file", default=str(default_stop_file()),
                   help="exit after the current job when this file exists (default %%LOCALAPPDATA%%\\clipcart\\worker.stop)")
    p.add_argument("--no-gpu-lock", action="store_true", help="do not take the shared GPU lock (testing only)")


# ------------------------------------------------------------------ priority
def apply_priority(environ: Any = None, kernel32: Any = None) -> bool:
    """Lower this process to BELOW_NORMAL when CLIPCART_WORKER_PRIORITY=below_normal. Windows only; never raises."""
    environ = os.environ if environ is None else environ
    if environ.get(PRIORITY_ENV, "").strip().lower() != "below_normal":
        return False
    if kernel32 is None:
        if sys.platform != "win32":
            return False
        kernel32 = _kernel32()
    try:
        ok = bool(kernel32.SetPriorityClass(kernel32.GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS))
    except Exception as exc:  # noqa: BLE001
        log.warning("priority_failed", error=type(exc).__name__)
        return False
    log.info("priority_set", priority="below_normal", ok=ok)
    return ok


def _kernel32() -> Any:
    """A private kernel32 handle with pointer-sized HANDLE types (the shared ctypes.windll one truncates them)."""
    import ctypes
    from ctypes import wintypes

    k = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
    k.GetCurrentProcess.restype = wintypes.HANDLE
    k.GetCurrentProcess.argtypes = []
    k.SetPriorityClass.restype = wintypes.BOOL
    k.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k.GetPriorityClass.restype = wintypes.DWORD
    k.GetPriorityClass.argtypes = [wintypes.HANDLE]
    return k


def current_priority_class() -> int | None:
    """This process's Windows priority class (0x4000 = below normal), or None off Windows."""
    if sys.platform != "win32":
        return None
    k = _kernel32()
    return int(k.GetPriorityClass(k.GetCurrentProcess()))


# ------------------------------------------------------------------ GPU lock (mirrors clipcart_bench.gpu.GpuLock)
class GpuLockHeld(Exception):
    pass


class GpuLock:
    def __init__(self, path: Path | None = None) -> None:
        self.path = Path(path) if path is not None else default_lock_path()
        self._f: Any = None

    @property
    def held(self) -> bool:
        return self._f is not None

    def acquire(self) -> GpuLock:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        f = open(self.path, "a+b")  # noqa: SIM115 - held for the life of the lock
        try:
            if sys.platform == "win32":
                import msvcrt

                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            f.close()
            raise GpuLockHeld(f"the GPU is in use (lock held: {self.path})") from None
        self._f = f
        return self

    def release(self) -> None:
        if self._f is None:
            return
        try:
            if sys.platform == "win32":
                import msvcrt

                self._f.seek(0)
                msvcrt.locking(self._f.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(self._f.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        finally:
            self._f.close()
            self._f = None


def wait_for_gpu(lock: GpuLock, hb: Any, stop: Any, stop_file: Path | None, *, poll_s: float = 30.0,
                 sleep: Callable[[float], None] = time.sleep) -> bool:
    """Take the GPU lock, waiting (heartbeat `paused`, reason gpu_in_use) while someone else has it.

    Returns False when asked to stop (Ctrl-C or the stop file) before the lock was free."""
    announced = False
    while not stop.requested:
        try:
            lock.acquire()
            if announced:
                log.info("gpu_lock_acquired")
            return True
        except GpuLockHeld:
            if not announced:
                log.info("gpu_in_use", hint="waiting for the bench (or another worker) to finish", retryInS=poll_s)
                announced = True
            if hb is not None:
                hb.set("paused", pausedReason="gpu_in_use")
        if stop_file is not None and stop_file.exists():
            log.info("stop_file_seen", where="waiting_for_gpu")
            stop.requested = True
            break
        end = time.monotonic() + poll_s
        while not stop.requested and time.monotonic() < end:
            sleep(min(0.25, max(0.0, end - time.monotonic())))
            if stop_file is not None and stop_file.exists():
                break
    return False


# ------------------------------------------------------------------ worker loop hooks
class WorkerHooks:
    """Called by worker.run_loop: busy(job) before a job, done(job) after it, idle(stop) when the queue is empty."""

    def __init__(self, hb: Any = None, sweeper: Any = None, stop_file: Path | None = None) -> None:
        self.hb = hb
        self.sweeper = sweeper
        self.stop_file = stop_file

    def _stop_if_asked(self, stop: Any) -> None:
        if self.stop_file is not None and self.stop_file.exists() and not stop.requested:
            log.info("stop_file_seen", where="idle", hint="exiting; delete the stop file (worker-control resume) to restart")
            stop.requested = True

    def idle(self, stop: Any) -> None:
        try:
            if self.hb is not None:
                self.hb.set("idle")
            self._stop_if_asked(stop)
            if self.sweeper is not None and not stop.requested:
                self.sweeper.tick()
        except Exception as exc:  # noqa: BLE001 - hooks never take the worker down
            log.warning("idle_hook_failed", error=type(exc).__name__)

    def busy(self, job: dict[str, Any]) -> None:
        try:
            if self.hb is not None:
                self.hb.set("busy", job.get("id"))
        except Exception as exc:  # noqa: BLE001
            log.warning("busy_hook_failed", error=type(exc).__name__)

    def db_down(self) -> None:
        """The loop lost the database: the heartbeat stops vouching for it (the row goes stale -> offline)."""
        self._call_hb("hold")

    def resumed(self) -> None:
        """The laptop woke up: the heartbeat's connection is most likely dead too."""
        self._call_hb("reset_connection")

    def _call_hb(self, name: str) -> None:
        fn = getattr(self.hb, name, None)
        if callable(fn):
            try:
                fn()
            except Exception as exc:  # noqa: BLE001
                log.warning("hook_failed", hook=name, error=type(exc).__name__)

    def done(self, job: dict[str, Any], stop: Any = None) -> None:
        try:
            if self.hb is not None:
                self.hb.set("idle")
            if stop is not None:
                self._stop_if_asked(stop)
        except Exception as exc:  # noqa: BLE001
            log.warning("done_hook_failed", error=type(exc).__name__)
