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
PAUSE_KEY = "paused"  # the owner's kill switch (ops pause / resume); no expiry


class Breaker:
    def __init__(self, store: Any, clock: Callable[[], float] = time.time, key: str = KEY) -> None:
        self.store = store
        self.clock = clock  # wall clock: the value is shared across containers
        self.key = key

    def for_pool(self, pool_name: str) -> Breaker:
        """Each pool has its own breaker (a missing GPU weight must not stop photo checks); the GPU pool keeps
        the original key. The kill switch is shared by every pool."""
        return Breaker(self.store, self.clock, KEY if pool_name == "gpu" else f"{KEY}:{pool_name}")

    def is_open(self) -> tuple[bool, str | None]:
        try:
            value = self.store.get(self.key)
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

    def is_paused(self) -> bool:
        """The owner's kill switch. A store error reads as NOT paused (logged), like the breaker."""
        try:
            value = self.store.get(PAUSE_KEY)
        except Exception as exc:  # noqa: BLE001
            emit("breaker_store_error", level="warning", op="get_pause", error=type(exc).__name__)
            return False
        return isinstance(value, dict) and value.get("paused") is True

    def fail_open_allowed(self, pool_name: str, every_s: float) -> bool:
        """At most one fail-open spawn per pool per `every_s` across every container (stamp in the Dict). A store
        error allows it: the throttle only saves money, it never blocks work on its own."""
        key = f"failopen:{pool_name}"
        now = self.clock()
        try:
            last = self.store.get(key)
            if isinstance(last, (int, float)) and 0 <= now - float(last) < every_s:
                return False
            self.store[key] = now
        except Exception as exc:  # noqa: BLE001
            emit("breaker_store_error", level="warning", op="fail_open", error=type(exc).__name__)
        return True

    def set_paused(self, paused: bool, by: str = "ops") -> None:
        """Raises on a store error: the owner must know the switch did not flip."""
        self.store[PAUSE_KEY] = {"paused": bool(paused), "at": self.clock(), "by": str(by)[:40]}
        emit("pause_set", level="warning", paused=bool(paused))

    def open(self, reason: str, seconds: float) -> None:
        until = self.clock() + float(seconds)
        try:
            self.store[self.key] = {"until": until, "reason": str(reason)}
            emit("breaker_opened", level="warning", key=self.key, reason=reason, seconds=int(seconds))
        except Exception as exc:  # noqa: BLE001
            emit("breaker_store_error", level="warning", op="put", error=type(exc).__name__)
