"""Stage timing and deadlines. The clock is injectable so tests never depend on wall time."""

from __future__ import annotations

import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager

Clock = Callable[[], float]  # seconds, monotonic


class SoftDeadline(Exception):
    """Raised inside diffusion when the soft deadline has passed (mapped to TIMEOUT/soft_deadline)."""


class Deadline:
    """A point in time `seconds` after creation on `clock`."""

    def __init__(self, seconds: float, clock: Clock = time.monotonic) -> None:
        if not seconds > 0:
            raise ValueError("deadline seconds must be > 0")
        self._clock = clock
        self.seconds = float(seconds)
        self._end = clock() + self.seconds

    def remaining(self) -> float:
        return max(0.0, self._end - self._clock())

    def expired(self) -> bool:
        return self._clock() >= self._end

    def check(self) -> None:
        if self.expired():
            raise SoftDeadline(f"soft deadline of {self.seconds:g} s passed")


class StageTimer:
    """Records integer milliseconds per named stage, in the order the stages ran."""

    def __init__(self, clock: Clock = time.perf_counter) -> None:
        self._clock = clock
        self._start = clock()
        self.stages_ms: dict[str, int] = {}

    @contextmanager
    def stage(self, name: str) -> Iterator[None]:
        t0 = self._clock()
        try:
            yield
        finally:
            self.stages_ms[name] = self.stages_ms.get(name, 0) + _ms(self._clock() - t0)

    def elapsed_ms(self) -> int:
        return _ms(self._clock() - self._start)


def _ms(seconds: float) -> int:
    return max(0, int(round(seconds * 1000.0)))
