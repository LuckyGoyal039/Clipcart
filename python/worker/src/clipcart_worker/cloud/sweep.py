"""The 30-minute sweep (scheduled Modal function). Light module.

Steps, each in its own try so one failure never skips the next:
1. reset  - `modal:` generate jobs running longer than STALE_AFTER_S go back to waiting (or failed when
            out of attempts). Laptop jobs and other job types are never touched.
2. overdue - waiting generate jobs whose run_after is more than QUEUE_TIMEOUT_MIN old are failed (TIMEOUT).
3. spawn  - the same check as the wake endpoint (runnable, breaker, budget); a DB error fails open with one spawn.

M4 (only when SweepDeps.train is set; each step in its own try, results under out["train"], never in the keys
above, so the generate sweep behaves exactly as before):
4. train_reset   - `modal-train:` jobs with no heartbeat for TRAIN_STALE_AFTER_S -> failed (WORKER_CRASHED)
5. train_overdue - trainings waiting > TRAIN_QUEUE_TIMEOUT_MIN -> failed (TIMEOUT)
6. train_orphans - waiting trainings whose lora row is gone -> failed
7. train_spawn   - check_and_spawn_train (fails closed on a DB error)
8. lora_gc       - delete LoRA files whose lora is not live (the sweep mounts the LoRA Volume for this)
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.constants import LORA_MOUNT, QUEUE_TIMEOUT_MIN, TRAIN_QUEUE_TIMEOUT_MIN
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
    repo_factory: Callable[[], Any]
    breaker: Breaker
    spawn: Callable[[], Any]
    train: TrainSweep | None = None

    # check_and_spawn_train reads these two off the deps
    @property
    def spawn_train(self) -> Callable[[], Any] | None:
        return self.train.spawn if self.train else None

    @property
    def train_repo_factory(self) -> Callable[[], Any] | None:
        return self.train.repo_factory if self.train else None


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


def default_deps(state: Any, spawn: Callable[[], Any], spawn_train: Callable[[], Any] | None = None,
                 lora_reload: Callable[[], Any] | None = None, lora_commit: Callable[[], Any] | None = None) -> SweepDeps:
    from clipcart_worker.cloud.queue_sql import QueueOps, connect_light
    from clipcart_worker.cloud.train_sql import connect_train_queue

    settings = CloudSettings.from_environ()

    def repo_factory() -> Any:
        settings.require("DATABASE_URL")
        return QueueOps(connect_light(settings.database_url))

    def train_repo_factory() -> Any:
        settings.require("DATABASE_URL")
        return connect_train_queue(settings.database_url)

    train = TrainSweep(train_repo_factory, spawn_train, reload=lora_reload, commit=lora_commit) if spawn_train else None
    return SweepDeps(settings=settings, repo_factory=repo_factory, breaker=Breaker(state), spawn=spawn, train=train)
