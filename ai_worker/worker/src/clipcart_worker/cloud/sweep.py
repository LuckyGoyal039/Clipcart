"""The sweep (scheduled Modal function, every SWEEP_PERIOD_MIN): the queue's safety net. Light module.

Steps, each in its own try so one failure never skips the next:
1. reset    - per pool, jobs locked by that pool's prefix (`modal:`, `modal-cpu:`) running longer than
              STALE_AFTER_S go back to waiting (or failed when out of attempts). Other prefixes are never touched.
2. overdue  - waiting generate jobs more than QUEUE_TIMEOUT_MIN past run_after fail (TIMEOUT); waiting
              analyze_photos jobs too, and their photos show "Check failed" (Re-check) instead of spinning;
              waiting video and talking jobs too, with their queued videos (the web's lazy-expiry rule).
3. control  - the badge's control row (worker_heartbeats `modal:control`): paused (killed | breaker_open |
              over_budget) or idle.
4. guests   - "Try it free" guests not linked to an account within GUEST_TTL_HOURS are deleted with their rows
              (their files go with the daily housekeep orphan pass: files of users that no longer exist).
5. spawn    - the same check as the wake endpoint for every pool (kill switch, breakers, budgets; jobs
              waiting while paused or over budget fail at once); a DB error fails open with one spawn per pool.
Old pending uploads, old heartbeat rows and orphan files are the daily `housekeep` function's job.

M4 (only when SweepDeps.train is set; each step in its own try, results under out["train"]):
5. train_reset   - `modal-train:` jobs with no heartbeat for TRAIN_STALE_AFTER_S -> failed (WORKER_CRASHED)
6. train_overdue - trainings waiting > TRAIN_QUEUE_TIMEOUT_MIN -> failed (TIMEOUT)
7. train_orphans - waiting trainings whose lora row is gone -> failed
8. train_spawn   - check_and_spawn_train (fails closed on a DB error)
9. lora_gc       - delete LoRA files whose lora is not live (the sweep mounts the LoRA Volume for this)
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.constants import (
    GUEST_TTL_HOURS,
    LORA_MOUNT,
    POOLS,
    QUEUE_TIMEOUT_MIN,
    TRAIN_QUEUE_TIMEOUT_MIN,
)
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.settings import CloudSettings
from clipcart_worker.cloud.train_sql import check_and_spawn_train
from clipcart_worker.cloud.wake import check_and_spawn


@dataclass
class TrainSweep:
    """What the M4 steps need: the training queue, train_worker.spawn and the LoRA Volume."""

    repo_factory: Callable[[], Any]  # -> train_sql.TrainQueue
    spawn: Callable[[], Any]
    lora_root: Path = field(default_factory=lambda: Path(LORA_MOUNT))
    reload: Callable[[], Any] | None = None
    commit: Callable[[], Any] | None = None


@dataclass
class SweepDeps:
    settings: CloudSettings
    repo_factory: Callable[..., Any]  # (pool=...) -> QueueOps of that pool
    breaker: Breaker
    spawn: Mapping[str, Callable[[], Any]]
    train: TrainSweep | None = None

    # check_and_spawn_train reads these two off the deps
    @property
    def spawn_train(self) -> Callable[[], Any] | None:
        return self.train.spawn if self.train else None

    @property
    def train_repo_factory(self) -> Callable[[], Any] | None:
        return self.train.repo_factory if self.train else None


def _paused_reason(deps: SweepDeps, repo: Any) -> str | None:
    if deps.breaker.is_paused():
        return "killed"
    if deps.breaker.for_pool("gpu").is_open()[0]:
        return "breaker_open"
    if deps.settings.over_budget(repo.spent_today(), repo.spent_month()) is not None:
        return "over_budget"
    return None


def sweep(deps: SweepDeps) -> dict[str, Any]:
    out: dict[str, Any] = {"reset": {}, "overdue": None, "overdueAnalyze": None, "overdueVideos": None,
                           "guests": None, "control": None, "spawned": {}, "errors": {}}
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
            out["overdueVideos"] = len(repo.fail_overdue_videos(QUEUE_TIMEOUT_MIN))
        except Exception as exc:  # noqa: BLE001
            out["errors"]["overdue_videos"] = type(exc).__name__
        try:
            out["guests"] = len(repo.delete_expired_guests(GUEST_TTL_HOURS))
        except Exception as exc:  # noqa: BLE001
            out["errors"]["guests"] = type(exc).__name__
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
    if deps.train is not None:
        out["train"] = sweep_train(deps)
    emit("sweep", level="warning" if out["errors"] or (out.get("train") or {}).get("errors") else "info", **out)
    return out


def sweep_train(deps: SweepDeps) -> dict[str, Any]:
    from clipcart_worker.cloud import lora_gc

    t = deps.train
    assert t is not None
    res: dict[str, Any] = {"reset": None, "overdue": None, "orphans": None, "spawned": False, "reason": None,
                           "gc": None, "errors": {}}
    repo = None
    try:
        repo = t.repo_factory()
    except Exception as exc:  # noqa: BLE001
        res["errors"]["connect"] = type(exc).__name__
    live: set[str] | None = None
    if repo is not None:
        for key, fn in (("reset", repo.reset_stale), ("overdue", lambda: repo.fail_overdue(TRAIN_QUEUE_TIMEOUT_MIN)),
                        ("orphans", repo.fail_orphans)):
            try:
                res[key] = len(fn())
            except Exception as exc:  # noqa: BLE001
                res["errors"][key] = type(exc).__name__
        try:
            live = repo.live_lora_ids()
        except Exception as exc:  # noqa: BLE001
            res["errors"]["live"] = type(exc).__name__
        try:
            repo.close()
        except Exception:  # noqa: BLE001
            pass
    try:
        res["spawned"], res["reason"] = check_and_spawn_train(deps, "sweep")
    except Exception as exc:  # noqa: BLE001
        res["errors"]["spawn"] = type(exc).__name__
    if live is not None:  # never GC without knowing which LoRAs are live
        try:
            res["gc"] = lora_gc.gc(t.lora_root, live, reload=t.reload, commit=t.commit)
        except Exception as exc:  # noqa: BLE001
            res["errors"]["gc"] = type(exc).__name__
    return res


def default_deps(state: Any, spawn: Mapping[str, Callable[[], Any]], spawn_train: Callable[[], Any] | None = None,
                 lora_reload: Callable[[], Any] | None = None, lora_commit: Callable[[], Any] | None = None) -> SweepDeps:
    from clipcart_worker.cloud.queue_sql import QueueOps, connect_light
    from clipcart_worker.cloud.train_sql import connect_train_queue

    settings = CloudSettings.from_environ()
    settings.check_stage()  # a Secret of the wrong stage never touches a database

    def repo_factory(pool: Any = POOLS[0]) -> Any:
        settings.require("DATABASE_URL")
        return QueueOps(connect_light(settings.database_url), pool=pool, email_like=settings.claim_email_like or None)

    def train_repo_factory() -> Any:
        settings.require("DATABASE_URL")
        return connect_train_queue(settings.database_url, email_like=settings.claim_email_like or None)

    train = TrainSweep(train_repo_factory, spawn_train, reload=lora_reload, commit=lora_commit) if spawn_train else None
    return SweepDeps(settings=settings, repo_factory=repo_factory, breaker=Breaker(state), spawn=spawn, train=train)
