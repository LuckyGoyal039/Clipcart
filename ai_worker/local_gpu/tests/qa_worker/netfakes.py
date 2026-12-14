"""Fakes for the QA worker tests: a fake clock, and a network that drops and comes back.

`Net` stands in for the network + Neon. Every connection made by `Net.connect()` is a `NetRepo`: a proxy to one
shared FakeRepo (the "database") that raises OperationalError while the network is down, and forever once a drop
happened after it was made (a dead TCP connection never comes back by itself, like after a laptop sleep).
"""

from __future__ import annotations

import threading
from typing import Any

from conftest import FakeRepo


class OperationalError(Exception):
    """Same name as psycopg's, which is all the worker logs."""


class Clock:
    def __init__(self, t: float = 10_000.0) -> None:
        self.t = t
        self.on_sleep: list[Any] = []

    def __call__(self) -> float:
        return self.t

    def sleep(self, s: float) -> None:
        self.t += s
        for fn in list(self.on_sleep):
            fn(self.t)


class Net:
    def __init__(self, store: FakeRepo, clock: Clock) -> None:
        self.store = store
        self.clock = clock
        self.down_until: float | None = None
        self.epoch = 0
        self.connects = 0
        self.connect_failures = 0
        self.repos: list[NetRepo] = []
        self.hang: threading.Event | None = None  # set: connect() blocks on it (a DNS / socket hang)

    def drop(self, until: float) -> None:
        """Every open connection dies now; nothing connects before `until`."""
        self.down_until = until
        self.epoch += 1

    def up(self) -> bool:
        return self.down_until is None or self.clock() >= self.down_until

    def connect(self) -> NetRepo:
        self.connects += 1
        hang = self.hang
        if hang is not None:
            self.hang = None
            hang.wait(30)
        if not self.up():
            self.connect_failures += 1
            raise OperationalError("could not translate host name")
        r = NetRepo(self)
        self.repos.append(r)
        return r


class NetRepo:
    def __init__(self, net: Net) -> None:
        self._net = net
        self._epoch = net.epoch
        self.closed = False
        self.calls: list[str] = []
        self.worker_id = net.store.worker_id

    def close(self) -> None:
        self.closed = True

    def _check(self, name: str) -> None:
        self.calls.append(name)
        if self.closed:
            raise OperationalError("the connection is closed")
        if self._epoch != self._net.epoch or not self._net.up():
            raise OperationalError("server closed the connection unexpectedly")

    def __getattr__(self, name: str) -> Any:
        target = getattr(self._net.store, name)
        if not callable(target):
            return target

        def call(*a: Any, **kw: Any) -> Any:
            self._check(name)
            return target(*a, **kw)

        return call


def add_reset_own_orphans(store: FakeRepo) -> None:
    """Give the fake DB PgRepo.reset_own_orphans: running jobs under this worker id go back to waiting."""

    def reset_own_orphans() -> list[dict[str, Any]]:
        out = []
        for j in store.jobs.values():
            if j["status"] == "running" and j["locked_by"] == store.worker_id:
                j.update(status="waiting", locked_by=None)
                if (j.get("payload") or {}).get("generationId") in store.generations:
                    store.generations[j["payload"]["generationId"]].update(status="queued", stage="queued", progress=0)
                out.append({"id": j["id"]})
        return out

    store.reset_own_orphans = reset_own_orphans  # type: ignore[attr-defined]
