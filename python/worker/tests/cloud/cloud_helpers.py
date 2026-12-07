"""Small fakes for the cloud worker tests (see cloud_mem.py for the in-memory queue + ledger twin).

FakeConn     scripted psycopg stand-in: a statement log (with the transaction depth of each statement)
             and scripted results. Used to check the exact SQL the real CloudRepo / QueueOps send.
FakeClock, FakeStorage, FakeSpawn, FakeDict.
"""

from __future__ import annotations

from contextlib import contextmanager
from decimal import Decimal
from typing import Any

import imgutil

from clipcart_local.storage import StorageError


USER = "user-1"
CHAR = "11111111-1111-4111-8111-111111111111"
PHOTO_KEY = f"u/{USER}/c/{CHAR}/photos/p1.png"
# Test DSNs never use the user@host form (secret-hygiene guard).
TEST_DSN = "postgresql:///clipcart_test"


# ---------------------------------------------------------------------------- clock
class FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = float(start)
        self.sleeps: list[float] = []

    def __call__(self) -> float:
        return self.now

    def advance(self, s: float) -> None:
        self.now += float(s)

    def sleep(self, s: float) -> None:
        self.sleeps.append(float(s))
        self.now += float(s)


# ---------------------------------------------------------------------------- scripted conn
class FakeCursor:
    def __init__(self, rows: list[dict[str, Any]] | None = None, rowcount: int = 1) -> None:
        self._rows = list(rows or [])
        self.rowcount = rowcount

    def fetchone(self) -> dict[str, Any] | None:
        return self._rows[0] if self._rows else None

    def fetchall(self) -> list[dict[str, Any]]:
        return list(self._rows)


class FakeConn:
    """`script(sql, params) -> FakeCursor | None` decides results; the default is an empty cursor (rowcount 1)."""

    def __init__(self, script: Any = None) -> None:
        self.script = script
        self.log: list[dict[str, Any]] = []
        self.depth = 0
        self.tx = 0  # id of the outermost transaction (0 = autocommit)
        self._tx_seq = 0
        self.events: list[str] = []
        self.closed = False

    def execute(self, sql: str, params: Any = None) -> FakeCursor:
        self.log.append({"sql": sql, "params": params, "depth": self.depth, "tx": self.tx})
        cur = self.script(sql, params) if self.script else None
        return cur if cur is not None else FakeCursor()

    @contextmanager
    def transaction(self):
        if self.depth == 0:
            self._tx_seq += 1
            self.tx = self._tx_seq
        self.depth += 1
        self.events.append(f"begin{self.depth}")
        try:
            yield
        except BaseException:
            self.events.append(f"rollback{self.depth}")
            raise
        else:
            self.events.append(f"commit{self.depth}")
        finally:
            self.depth -= 1
            if self.depth == 0:
                self.tx = 0

    def close(self) -> None:
        self.closed = True

    # helpers
    def matching(self, needle: str) -> list[dict[str, Any]]:
        return [e for e in self.log if needle in e["sql"]]


# ---------------------------------------------------------------------------- storage, spawn, dict
class FakeStorage:
    def __init__(self, clock: FakeClock | None = None, put_s: float = 0.0) -> None:
        self.objects: dict[str, tuple[bytes, str]] = {PHOTO_KEY: (imgutil.face_png(512, 512, seed=1), "image/png")}
        self.gets: list[str] = []
        self.clock = clock
        self.put_s = put_s

    def get(self, key: str) -> bytes:
        self.gets.append(key)
        if key not in self.objects:
            raise StorageError("NoSuchKey")
        return self.objects[key][0]

    def put(self, key: str, data: bytes, content_type: str) -> None:
        if self.clock is not None and self.put_s:
            self.clock.advance(self.put_s)  # simulated GPU + upload time
        self.objects[key] = (bytes(data), content_type)

    def delete(self, key: str) -> None:
        self.objects.pop(key, None)


class FakeSpawn:
    def __init__(self, fail: BaseException | None = None) -> None:
        self.calls = 0
        self.fail = fail

    def __call__(self) -> None:
        self.calls += 1
        if self.fail is not None:
            raise self.fail


class FakeDict(dict):
    """A modal.Dict stand-in (get / item assignment). `broken` makes every access raise."""

    def __init__(self, broken: bool = False) -> None:
        super().__init__()
        self.broken = broken

    def get(self, key, default=None):  # noqa: ANN001
        if self.broken:
            raise ConnectionError("dict unreachable")
        return super().get(key, default)

    def __setitem__(self, key, value):  # noqa: ANN001
        if self.broken:
            raise ConnectionError("dict unreachable")
        super().__setitem__(key, value)


def money(x: Any) -> Decimal:
    return Decimal(str(x))
