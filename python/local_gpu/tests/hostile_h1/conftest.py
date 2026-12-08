"""Adopted from the hostile round (tester 1): shared helpers for these regression tests."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

# The Modal worker's modules (contract tests compare against them), as test_cloud_sql_integration.py does.
WORKER_SRC = Path(__file__).resolve().parents[3] / "worker" / "src"
if str(WORKER_SRC) not in sys.path:
    sys.path.insert(0, str(WORKER_SRC))


class LogRec:
    """Stands in for a structlog logger: records (level, event, kwargs)."""

    def __init__(self) -> None:
        self.events: list[tuple[str, str, dict[str, Any]]] = []

    def _mk(level: str):  # type: ignore[no-redef]
        def f(self, event: str, *a: Any, **kw: Any) -> None:
            self.events.append((level, event, kw))
        return f

    info = _mk("info")
    warning = _mk("warning")
    error = _mk("error")
    debug = _mk("debug")

    def bind(self, **kw: Any) -> "LogRec":
        return self

    def named(self, event: str) -> list[tuple[str, str, dict[str, Any]]]:
        return [e for e in self.events if e[1] == event]


@pytest.fixture
def logrec() -> LogRec:
    return LogRec()


@pytest.fixture(autouse=True)
def _isolate_localappdata(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """Every default path (gpu.lock, worker.stop, sweeper-state.json) points into tmp, never the real ones."""
    fake = tmp_path / "localappdata"
    fake.mkdir()
    monkeypatch.setenv("LOCALAPPDATA", str(fake))
    yield
