"""The daily housekeeping (scheduled Modal function `housekeep`, CPU, GPU image for boto3 + structlog).

It runs the shared sweeper steps (clipcart_local.sweeper) that used to run only inside the laptop worker:
- stuck            generate jobs left `running` by a dead non-Modal worker (the old laptop worker)
- pending_uploads  photo rows still `pending_upload` after a day: delete the object, then the row
- heartbeats       worker_heartbeats rows not seen for 7 days
- orphans          "timer" mode: stored files of users that no longer exist (the account-deletion backstop).
                   Files of existing users are never deleted here; a breaker stops a suspicious mass delete.
Each step has its own connection and its own try (sweeper.sweep). Never raises.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.settings import DB_KEYS, S3_KEYS, CloudConfigError, CloudSettings

STEPS: tuple[str, ...] = ("stuck", "pending_uploads", "heartbeats", "orphans")
ME = "modal:housekeep"


def housekeep(settings_fn: Callable[[], CloudSettings] = CloudSettings.from_environ,
              run: Callable[..., Any] | None = None, connect: Callable[[str], Any] | None = None,
              make_storage: Callable[[CloudSettings], Any] | None = None) -> dict[str, Any]:
    try:
        settings = settings_fn()
        settings.require(*DB_KEYS, *S3_KEYS)
        settings.check_stage()
    except CloudConfigError as exc:
        emit("housekeep_config_error", level="error", missing=exc.missing, invalid=exc.invalid)
        return {"status": "config_error"}
    try:
        if run is None:
            from clipcart_local.sweeper import sweep as run
        if connect is None:
            from clipcart_local.db import connect
        if make_storage is None:
            from clipcart_local.storage import S3Storage

            make_storage = S3Storage.from_settings
        storage = make_storage(settings)
        res = run(lambda: connect(settings.database_url), storage, me=ME, steps=STEPS, apply=True,
                  orphan_delete=True, orphan_mode="timer", event="housekeep")
        out = {"status": "ok", "counts": getattr(res, "counts", {}), "errors": getattr(res, "errors", {}),
               "breaker": bool(getattr(res, "breaker", False))}
    except Exception as exc:  # noqa: BLE001
        emit("housekeep_error", level="error", error=type(exc).__name__)
        return {"status": "error"}
    emit("housekeep_done", level="warning" if out["errors"] or out["breaker"] else "info", **out)
    return out
