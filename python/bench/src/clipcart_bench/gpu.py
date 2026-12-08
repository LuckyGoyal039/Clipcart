"""Sharing the laptop GPU safely: an exclusive lock file, a VRAM preflight, keep-awake, a watchdog.

The RTX 4050 has 6 GB. The bench and the local queue worker must never load SDXL at the same time,
so a GPU command takes an exclusive lock on %LOCALAPPDATA%\\clipcart\\gpu.lock (msvcrt byte lock on
Windows, flock elsewhere) and checks that at least MIN_FREE_GIB (3.5 GiB) of VRAM is free; otherwise
it stops and says "stop the local worker first" (the CLI exits 2).
"""

from __future__ import annotations

import os
import sys
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Final

# The pipeline with group offload peaks at ~2.7-3.0 GiB (measured on the RTX 4050 6 GB, 1024px/30 steps).
# 5.0 could never pass there: Windows' display keeps ~0.5 GiB, so at most ~4.99 GiB is ever free.
MIN_FREE_GIB: Final[float] = 3.5
WATCHDOG_S: Final[float] = 600.0
WATCHDOG_EXIT: Final[int] = 75


class GpuLockHeld(Exception):
    pass


class GpuBusy(Exception):
    pass


def default_lock_path() -> Path:
    local = os.environ.get("LOCALAPPDATA")
    base = Path(local) / "clipcart" if local else Path.home() / ".cache" / "clipcart"
    return base / "gpu.lock"


class GpuLock:
    def __init__(self, path: Path | None = None) -> None:
        self.path = Path(path) if path is not None else default_lock_path()
        self._f: Any = None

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
            raise GpuLockHeld(f"the GPU is in use (lock held: {self.path}). Stop the local worker first, or wait "
                              "for the other bench run.") from None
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
        finally:
            self._f.close()
            self._f = None

    def __enter__(self) -> GpuLock:
        return self.acquire()

    def __exit__(self, *exc: Any) -> None:
        self.release()


def vram_preflight(mem_get_info: Callable[[], tuple[int, int]] | None = None, min_free_gib: float = MIN_FREE_GIB) -> float:
    """Free VRAM in GiB; raises GpuBusy below `min_free_gib`."""
    if mem_get_info is None:
        import torch  # lazy: GPU venv only

        if not torch.cuda.is_available():
            raise GpuBusy("no CUDA GPU is visible")
        mem_get_info = torch.cuda.mem_get_info
    free, _total = mem_get_info()
    gib = free / 1024**3
    if gib < min_free_gib:
        raise GpuBusy(f"only {gib:.1f} GiB of VRAM is free (need {min_free_gib}). Stop the local worker first.")
    return gib


@contextmanager
def keep_awake() -> Iterator[bool]:
    """Ask Windows not to sleep while the run lasts. A no-op elsewhere or if the call fails."""
    ok = False
    if sys.platform == "win32":
        try:
            import ctypes

            es_continuous, es_system_required = 0x80000000, 0x00000001
            ok = bool(ctypes.windll.kernel32.SetThreadExecutionState(es_continuous | es_system_required))
        except Exception:  # noqa: BLE001
            ok = False
    try:
        yield ok
    finally:
        if ok:
            try:
                import ctypes

                ctypes.windll.kernel32.SetThreadExecutionState(0x80000000)
            except Exception:  # noqa: BLE001
                pass


class Watchdog:
    """If no heartbeat (an on_stage call) arrives for `timeout_s`, the GPU is assumed hung and the
    process exits with code 75. The ledger is already safe on disk; `resume` continues the run."""

    def __init__(
        self,
        timeout_s: float = WATCHDOG_S,
        *,
        clock: Callable[[], float] = time.monotonic,
        exit_fn: Callable[[int], None] = os._exit,
        poll_s: float = 10.0,
    ) -> None:
        self.timeout_s = timeout_s
        self.clock = clock
        self.exit_fn = exit_fn
        self.poll_s = poll_s
        self.last = clock()
        self.fired = False
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def beat(self, *_: Any) -> None:
        self.last = self.clock()

    def check(self) -> bool:
        if not self.fired and self.clock() - self.last > self.timeout_s:
            self.fired = True
            sys.stderr.write(f"watchdog: no progress for {self.timeout_s:.0f} s, exiting {WATCHDOG_EXIT}; run `resume`\n")
            sys.stderr.flush()
            self.exit_fn(WATCHDOG_EXIT)
        return self.fired

    def start(self) -> Watchdog:
        def loop() -> None:
            while not self._stop.wait(self.poll_s):
                if self.check():
                    return

        self.beat()
        self._thread = threading.Thread(target=loop, name="bench-watchdog", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._stop.set()
