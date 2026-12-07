"""The 30-minute sweep (scheduled Modal function). Light module.

Steps, each in its own try so one failure never skips the next:
1. reset  - `modal:` generate jobs running longer than STALE_AFTER_S go back to waiting (or failed when
            out of attempts). Laptop jobs and other job types are never touched.
2. overdue - waiting generate jobs whose run_after is more than QUEUE_TIMEOUT_MIN old are failed (TIMEOUT).
3. spawn  - the same check as the wake endpoint (runnable, breaker, budget); a DB error fails open with one spawn.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.constants import QUEUE_TIMEOUT_MIN
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.settings import CloudSettings
from clipcart_worker.cloud.wake import check_and_spawn


@dataclass
class SweepDeps:
    settings: CloudSettings
    repo_factory: Callable[[], Any]
    breaker: Breaker
    spawn: Callable[[], Any]


def sweep(deps: SweepDeps) -> dict[str, Any]:
    out: dict[str, Any] = {"reset": None, "overdue": None, "spawned": False, "reason": None, "errors": {}}
    repo = None
    try:
        repo = deps.repo_factory()
    except Exception as exc:  # noqa: BLE001
        out["errors"]["connect"] = type(exc).__name__
    if repo is not None:
        try:
            out["reset"] = len(repo.reset_modal_stale())
        except Exception as exc:  # noqa: BLE001
            out["errors"]["reset"] = type(exc).__name__
        try:
            out["overdue"] = len(repo.fail_overdue(QUEUE_TIMEOUT_MIN))
        except Exception as exc:  # noqa: BLE001
            out["errors"]["overdue"] = type(exc).__name__
        try:
            repo.close()
        except Exception:  # noqa: BLE001
            pass
    try:
        out["spawned"], out["reason"] = check_and_spawn(deps, "sweep")
    except Exception as exc:  # noqa: BLE001 - check_and_spawn never raises; belt and braces
        out["errors"]["spawn"] = type(exc).__name__
    emit("sweep", level="warning" if out["errors"] else "info", **out)
    return out


def default_deps(state: Any, spawn: Callable[[], Any]) -> SweepDeps:
    from clipcart_worker.cloud.queue_sql import QueueOps, connect_light

    settings = CloudSettings.from_environ()

    def repo_factory() -> Any:
        settings.require("DATABASE_URL")
        return QueueOps(connect_light(settings.database_url))

    return SweepDeps(settings=settings, repo_factory=repo_factory, breaker=Breaker(state), spawn=spawn)
