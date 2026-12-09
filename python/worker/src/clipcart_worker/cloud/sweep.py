"""The sweep (scheduled Modal function, every SWEEP_PERIOD_MIN): the queue's safety net. Light module.

Steps, each in its own try so one failure never skips the next:
1. reset    - per pool, jobs locked by that pool's prefix (`modal:`, `modal-cpu:`) running longer than
              STALE_AFTER_S go back to waiting (or failed when out of attempts). Other prefixes are never touched.
2. overdue  - waiting generate jobs more than QUEUE_TIMEOUT_MIN past run_after fail (TIMEOUT); waiting
              analyze_photos jobs too, and their photos show "Check failed" (Re-check) instead of spinning.
3. control  - the badge's control row (worker_heartbeats `modal:control`): paused (killed | breaker_open |
              over_budget) or idle.
4. spawn    - the same check as the wake endpoint for every pool (kill switch, breakers, budgets; jobs
              waiting while paused or over budget fail at once); a DB error fails open with one spawn per pool.
Old pending uploads, old heartbeat rows and orphan files are the daily `housekeep` function's job.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.constants import POOLS, QUEUE_TIMEOUT_MIN
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.settings import CloudSettings
from clipcart_worker.cloud.wake import check_and_spawn


@dataclass
class SweepDeps:
    settings: CloudSettings
    repo_factory: Callable[..., Any]  # (pool=...) -> QueueOps of that pool
    breaker: Breaker
    spawn: Mapping[str, Callable[[], Any]]


def _paused_reason(deps: SweepDeps, repo: Any) -> str | None:
    if deps.breaker.is_paused():
        return "killed"
    if deps.breaker.for_pool("gpu").is_open()[0]:
        return "breaker_open"
    if deps.settings.over_budget(repo.spent_today(), repo.spent_month()) is not None:
        return "over_budget"
    return None


def sweep(deps: SweepDeps) -> dict[str, Any]:
    out: dict[str, Any] = {"reset": {}, "overdue": None, "overdueAnalyze": None, "control": None,
                           "spawned": {}, "errors": {}}
    repo = None
    try:
        repo = deps.repo_factory()
    except Exception as exc:  # noqa: BLE001
        out["errors"]["connect"] = type(exc).__name__
    if repo is not None:
        for pool in POOLS:
            try:
                out["reset"][pool.name] = len(repo.for_pool(pool).reset_modal_stale())
            except Exception as exc:  # noqa: BLE001
                out["errors"][f"reset_{pool.name}"] = type(exc).__name__
        try:
            out["overdue"] = len(repo.fail_overdue(QUEUE_TIMEOUT_MIN))
        except Exception as exc:  # noqa: BLE001
            out["errors"]["overdue"] = type(exc).__name__
        try:
            out["overdueAnalyze"] = len(repo.fail_overdue_analyze())
        except Exception as exc:  # noqa: BLE001
            out["errors"]["overdue_analyze"] = type(exc).__name__
        try:
            reason = _paused_reason(deps, repo)
            repo.write_control(reason, deps.settings.stage)
            out["control"] = reason or "ok"
        except Exception as exc:  # noqa: BLE001
            out["errors"]["control"] = type(exc).__name__
        try:
            repo.close()
        except Exception:  # noqa: BLE001
            pass
    try:
        out["spawned"] = {k: v[1] for k, v in check_and_spawn(deps, "sweep").items()}
    except Exception as exc:  # noqa: BLE001 - check_and_spawn never raises; belt and braces
        out["errors"]["spawn"] = type(exc).__name__
    emit("sweep", level="warning" if out["errors"] else "info", **out)
    return out


def default_deps(state: Any, spawn: Mapping[str, Callable[[], Any]]) -> SweepDeps:
    from clipcart_worker.cloud.queue_sql import QueueOps, connect_light

    settings = CloudSettings.from_environ()
    settings.check_stage()  # a Secret of the wrong stage never touches a database

    def repo_factory(pool: Any = POOLS[0]) -> Any:
        settings.require("DATABASE_URL")
        return QueueOps(connect_light(settings.database_url), pool=pool, email_like=settings.claim_email_like or None)

    return SweepDeps(settings=settings, repo_factory=repo_factory, breaker=Breaker(state), spawn=spawn)
