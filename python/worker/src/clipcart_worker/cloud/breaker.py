"""Load-failure breaker shared by every container of the app (stored in the Modal Dict `clipcart-worker-state`).

While it is open, wake and sweep do not spawn the GPU worker and the worker does not load models.
A store error counts as closed (and is logged): the breaker only saves money, it never blocks work
because the Dict is unreachable. Nothing here raises.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

from clipcart_worker.cloud.logs import emit

KEY = "breaker"


class Breaker:
    def __init__(self, store: Any, clock: Callable[[], float] = time.time) -> None:
        self.store = store
        self.clock = clock  # wall clock: the value is shared across containers

    def is_open(self) -> tuple[bool, str | None]:
        try:
            value = self.store.get(KEY)
        except Exception as exc:  # noqa: BLE001
            emit("breaker_store_error", level="warning", op="get", error=type(exc).__name__)
            return False, None
        if not isinstance(value, dict):
            return False, None
        try:
            until = float(value.get("until") or 0)
        except (TypeError, ValueError):
            return False, None
        if until > self.clock():
            return True, str(value.get("reason") or "unknown")
        return False, None

    def open(self, reason: str, seconds: float) -> None:
        until = self.clock() + float(seconds)
        try:
            self.store[KEY] = {"until": until, "reason": str(reason)}
            emit("breaker_opened", level="warning", reason=reason, seconds=int(seconds))
        except Exception as exc:  # noqa: BLE001
            emit("breaker_store_error", level="warning", op="put", error=type(exc).__name__)
