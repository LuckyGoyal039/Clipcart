"""A scripted stand-in for clipcart_core.remote.modal_backend.ModalBackend (tests only)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any


class FakeClock:
    def __init__(self) -> None:
        self.t = 0.0

    def __call__(self) -> float:
        return self.t


class FakeBackend:
    """Scripted: `steps` is a list of what each wait() does: a result, or an exception instance to raise.
    `notes` maps the wait index to the progress note visible after it."""

    def __init__(self, steps: list[Any], notes: Mapping[int, Any] | None = None, clock: FakeClock | None = None,
                 tick: float = 1.0, check_error: Exception | None = None, spawn_error: Exception | None = None):
        self.steps = list(steps)
        self.notes = dict(notes or {})
        self.clock = clock
        self.tick = tick
        self.check_error = check_error
        self.spawn_error = spawn_error
        self.spawned: list[tuple[str, dict]] = []
        self.cancelled = 0
        self.forgotten: list[str] = []
        self.waits = 0

    def check(self) -> None:
        if self.check_error:
            raise self.check_error

    def spawn(self, method: str, kwargs: Mapping[str, Any]) -> str:
        if self.spawn_error:
            raise self.spawn_error
        self.spawned.append((method, dict(kwargs)))
        return "call-1"

    def wait(self, handle: Any, timeout: float) -> Any:
        assert handle == "call-1"
        i = self.waits
        self.waits += 1
        if self.clock is not None:
            self.clock.t += self.tick
        step = self.steps[min(i, len(self.steps) - 1)]
        if isinstance(step, BaseException):
            raise step
        return step

    def cancel(self, handle: Any) -> None:
        self.cancelled += 1

    def progress(self, token: str) -> Any:
        return self.notes.get(self.waits - 1)

    def forget(self, token: str) -> None:
        self.forgotten.append(token)
