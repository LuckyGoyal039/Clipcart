"""Worker heartbeat: one row per worker process in worker_heartbeats, refreshed every 30 s.

The web app reads it to show "GPU worker online / busy / paused / offline", and the sweeper uses it to tell a
dead worker's job from a live one. It runs on a daemon thread with its OWN connection (never the claim
connection), never raises, logs once per failure streak, and reconnects. When the table does not exist yet
(migration not applied), it turns itself off and the worker runs as before.

Honesty: the row says the worker can take jobs, so the thread only writes while the job loop is alive. The loop
proves it by calling `touch()` (and every `set()` counts); `hold()` (the loop lost the database) stops the writes
at once. A loop that has not checked in for STALL_S[state] seconds (hung, or offline) gets no writes either, so
the row goes stale and the app shows "offline" instead of a confident "online" from a worker that cannot claim.
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable
from typing import Any

from clipcart_core.log import get_logger

log = get_logger(component="clipcart-local-heartbeat")

STATES = ("starting", "idle", "busy", "paused", "stopped")
KINDS = ("local", "modal", "bench")
INFO_KEYS = ("offload", "version", "pausedReason", "videoEngine")  # nothing else is ever written to info
# How long the job loop may stay silent (no touch/set) before the thread stops vouching for it. Idle polls every
# 2 s; model loading and one job can take many minutes (a job also touches on every progress write).
STALL_S = {"starting": 1800.0, "busy": 1800.0, "idle": 180.0, "paused": 180.0}

UPSERT_SQL = """
INSERT INTO worker_heartbeats (worker_id, kind, host, job_types, state, current_job_id, info, started_at, last_seen_at)
VALUES (%(id)s, %(kind)s, %(host)s, %(types)s, %(state)s, %(job)s, %(info)s::jsonb, now(), now())
ON CONFLICT (worker_id) DO UPDATE SET
    kind = EXCLUDED.kind, host = EXCLUDED.host, job_types = EXCLUDED.job_types, state = EXCLUDED.state,
    current_job_id = EXCLUDED.current_job_id, info = EXCLUDED.info, last_seen_at = now()
"""


def _encode_info(info: dict[str, Any]) -> str:
    """JSON for the info column. Never raises: a value JSON cannot encode is written as its str()."""
    try:
        return json.dumps(info, default=str)
    except Exception:  # noqa: BLE001 - e.g. a circular value; the heartbeat must keep beating
        return json.dumps({k: str(v) for k, v in info.items()})


def _is_undefined_table(exc: BaseException) -> bool:
    return type(exc).__name__ == "UndefinedTable" or getattr(exc, "sqlstate", None) == "42P01"


class Heartbeat:
    def __init__(self, connect: Callable[[], Any], worker_id: str, host: str, job_types: tuple[str, ...] | list[str],
                 *, kind: str = "local", interval_s: float = 30.0, info: dict[str, Any] | None = None,
                 clock: Callable[[], float] = time.monotonic, stall_s: dict[str, float] | None = None) -> None:
        if kind not in KINDS:
            raise ValueError(f"kind must be one of {KINDS}")
        self.connect = connect
        self.worker_id = worker_id
        self.host = host
        self.job_types = list(job_types)
        self.kind = kind
        self.interval_s = interval_s
        self.state = "starting"
        self.current_job_id: str | None = None
        self.info: dict[str, Any] = self._filter(info or {})
        self.disabled = False
        self.writes = 0
        self._conn: Any = None
        self._failing = False
        self._io_lock = threading.Lock()  # one DB write at a time
        self._state_lock = threading.Lock()  # fields read by the thread, written by set()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.clock = clock
        self.stall_s = dict(STALL_S if stall_s is None else stall_s)
        self._touched = clock()
        self._held = False
        self._withheld = False
        self._reset = False

    @staticmethod
    def _filter(info: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in info.items() if k in INFO_KEYS and v is not None}

    # ------------------------------------------------------------------ writes
    def beat(self, lock_timeout: float | None = None) -> bool:
        """Write the current state once. Never raises. Returns True when the row was written.

        `lock_timeout`: give up (False) when another write is still busy after this many seconds."""
        if self.disabled:
            return False
        if not self._io_lock.acquire(timeout=-1 if lock_timeout is None else max(0.0, lock_timeout)):
            return False
        try:
            return self._beat_locked()
        finally:
            self._io_lock.release()

    def _beat_locked(self) -> bool:
        with self._state_lock:
            params = {"id": self.worker_id, "kind": self.kind, "host": self.host, "types": list(self.job_types),
                      "state": self.state, "job": self.current_job_id, "info": _encode_info(self.info)}
        if self._reset:  # after a sleep/resume: the old socket is most likely dead, never wait on it
            self._reset = False
            self._close()
        try:
            if self._conn is None:
                self._conn = self.connect()
            self._conn.execute(UPSERT_SQL, params)
        except Exception as exc:  # noqa: BLE001 - a heartbeat never takes the worker down
            self._close()
            if _is_undefined_table(exc):
                self.disabled = True
                log.warning("heartbeat_disabled", reason="worker_heartbeats table is missing (migration not applied)")
                return False
            if not self._failing:
                log.warning("heartbeat_failed", error=type(exc).__name__, hint="retrying; logged once per streak")
            self._failing = True
            return False
        if self._failing:
            log.info("heartbeat_recovered")
        self._failing = False
        self.writes += 1
        return True

    def _close(self) -> None:
        conn, self._conn = self._conn, None
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass

    # ------------------------------------------------------------------ liveness
    def touch(self) -> None:
        """The job loop is alive and reaching the database (ends a hold)."""
        self._touched = self.clock()
        self._held = False

    def hold(self) -> None:
        """The job loop lost the database: write nothing until the next touch()/set(), so the row goes stale."""
        self._held = True

    def reset_connection(self) -> None:
        """Drop the heartbeat's connection before the next write (the laptop slept: it is most likely dead)."""
        self._reset = True
        self._wake.set()

    def vouch(self) -> bool:
        """Should the thread write now? False while held or when the loop has been silent too long."""
        with self._state_lock:
            state = self.state
        limit = self.stall_s.get(state)
        stalled = limit is not None and self.clock() - self._touched > limit
        ok = not self._held and not stalled
        if not ok and not self._withheld:
            log.warning("heartbeat_withheld", reason="db_lost" if self._held else "loop_stalled", state=state,
                        hint="the row goes stale until the job loop is healthy again")
        elif ok and self._withheld:
            log.info("heartbeat_resumed")
        self._withheld = not ok
        return ok

    def set(self, state: str, current_job_id: Any = None, **info: Any) -> None:
        """Change the state and write it now (on the heartbeat thread when it runs, else right here)."""
        if state not in STATES:
            raise ValueError(f"state must be one of {STATES}")
        self.touch()
        job = str(current_job_id) if current_job_id else None
        new_info = dict(self.info)
        new_info.pop("pausedReason", None)
        new_info.update(self._filter(info))
        with self._state_lock:
            changed = state != self.state or job != self.current_job_id or new_info != self.info
            self.state, self.current_job_id, self.info = state, job, new_info
        if not changed:
            return
        if self._thread is not None and self._thread.is_alive():
            self._wake.set()
        else:
            self.beat()

    # ------------------------------------------------------------------ thread
    def start(self) -> Heartbeat:
        if self._thread is None:
            self._thread = threading.Thread(target=self._run, name="clipcart-heartbeat", daemon=True)
            self._thread.start()
        return self

    def _run(self) -> None:
        while not self._stop.is_set() and not self.disabled:
            try:
                if self.vouch():
                    self.beat()
            except Exception as exc:  # noqa: BLE001 - belt and braces: the thread must never die
                log.warning("heartbeat_failed", error=type(exc).__name__)
            self._wake.wait(self.interval_s)
            self._wake.clear()

    def detach(self, timeout: float = 5.0) -> None:
        """End the thread WITHOUT writing `stopped`: the row keeps its last state and goes stale on its own.
        A Modal container stays warm for its scaledown window after a drain, which an `idle` row shows."""
        self._stop.set()
        self._wake.set()
        if self._thread is not None:
            self._thread.join(timeout)
        if self._io_lock.acquire(timeout=0):
            try:
                self._close()
            finally:
                self._io_lock.release()

    def stop(self, timeout: float = 5.0) -> None:
        """Write `stopped` and end the thread, all within about `timeout` seconds even when the database hangs
        (the worker must be able to exit and free the GPU lock). If the last write cannot be made in time the row
        simply goes stale, which the badge and the sweeper treat the same as `stopped` after 120 s."""
        deadline = time.monotonic() + timeout
        self._stop.set()
        self._wake.set()
        if self._thread is not None:
            self._thread.join(max(0.0, deadline - time.monotonic()))
        with self._state_lock:
            self.state, self.current_job_id = "stopped", None
        if not self.beat(lock_timeout=deadline - time.monotonic()):
            log.info("heartbeat_stop_not_written", hint="the row goes stale instead")
        if self._io_lock.acquire(timeout=0):  # never close a connection a hung write is still using
            try:
                self._close()
            finally:
                self._io_lock.release()
