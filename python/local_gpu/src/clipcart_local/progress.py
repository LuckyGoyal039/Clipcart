"""Throttled progress writes: at most one write per `min_interval` seconds (default 1 s)."""

from __future__ import annotations

import time
from collections.abc import Callable

from clipcart_local.policy import overall_progress

Write = Callable[[str, int], None]


class ProgressWriter:
    """Turns run_job's on_stage(stage, stageProgress) calls into at most 1 DB write per interval.

    A call inside the window is kept as `pending` and written by the next call after the window or
    by `flush()`. Progress never goes backwards; a write error is swallowed by run_job's wrapper.
    """

    def __init__(self, write: Write, min_interval: float = 1.0, clock: Callable[[], float] = time.monotonic,
                 mapper: Callable[[str, int], int] = overall_progress) -> None:
        self._write = write
        self._mapper = mapper  # (stage, stage progress) -> 0-100; videos pass policy.video_progress
        self._interval = float(min_interval)
        self._clock = clock
        self._last_at: float | None = None
        self._last: tuple[str, int] | None = None
        self._pending: tuple[str, int] | None = None
        self.writes = 0

    def update(self, stage: str, stage_progress: int = 0) -> None:
        value = (stage, max(self._mapper(stage, stage_progress), self._last[1] if self._last else 0))
        if value == self._last:
            self._pending = None
            return
        now = self._clock()
        if self._last_at is not None and now - self._last_at < self._interval:
            self._pending = value
            return
        self._do(value, now)

    def flush(self) -> None:
        if self._pending is not None and self._pending != self._last:
            self._do(self._pending, self._clock())
        self._pending = None

    def _do(self, value: tuple[str, int], now: float) -> None:
        self._pending = None
        self._last = value
        self._last_at = now
        self.writes += 1
        self._write(*value)

    # run_job's OnStage signature
    __call__ = update
