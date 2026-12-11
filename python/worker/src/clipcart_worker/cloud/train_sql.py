"""SQL of M4 LoRA training on Modal, and the spawn check wake/sweep share. Light module (stdlib + cloud.* +
clipcart_local.db; psycopg only through queue_sql.connect_light).

Every jobs UPDATE here is scoped by `type = 'train_lora'` and, once claimed, by `locked_by = <this worker>`
(prefix `modal-train:`, never `modal:`, so the generate sweep and requeue never touch a training). The generate
queue SQL (queue_sql.py, clipcart_local.db) is not changed and never sees a train_lora job.

A training job: payload {loraId, characterId, userId}, max_attempts 1 (every failure is final).
"""

from __future__ import annotations

import json
import os
import uuid
from dataclasses import dataclass
from datetime import timedelta
from decimal import Decimal
from typing import Any

from clipcart_local.db import LostLock

from clipcart_worker.cloud.constants import (
    TRAIN_LEDGER_KIND,
    TRAIN_PREFIX,
    TRAIN_QUEUE_TIMEOUT_MIN,
    TRAIN_RESERVE_FALLBACK_USD,
    TRAIN_STALE_AFTER_S,
)
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.queue_sql import SPENT_MONTH_SQL, SPENT_TODAY_SQL, connect_light, like_prefix

# ---------------------------------------------------------------------------- queue
# The oldest runnable training whose lora is still queued, with the money the web reserved for it.
WAITING_TRAIN_SQL = """
SELECT j.id AS job_id, l.id AS lora_id, l.preset,
       coalesce((l.config->>'reserveUsd')::numeric, %(fallback)s) AS reserve_usd
  FROM jobs j JOIN loras l ON l.id::text = j.payload->>'loraId'
 WHERE j.type = 'train_lora' AND j.status = 'waiting' AND j.run_after <= now() AND l.status = 'queued'
   AND (%(email)s::text IS NULL OR EXISTS (SELECT 1 FROM characters c JOIN "user" u ON u.id = c.user_id
                                            WHERE c.id = l.character_id AND u.email LIKE %(email)s::text))
 ORDER BY j.created_at
 LIMIT 1
"""

RUNNING_TRAIN_SQL = """
SELECT count(*)::int AS n FROM jobs WHERE type = 'train_lora' AND status = 'running'
"""

# Claims exactly the job that was peeked (its reserve is what the budget check used).
CLAIM_TRAIN_SQL = """
UPDATE jobs SET status = 'running', locked_at = now(), locked_by = %(worker)s, attempts = attempts + 1,
       updated_at = now()
 WHERE id = (SELECT id FROM jobs
              WHERE id = %(job)s AND type = 'train_lora' AND status = 'waiting' AND run_after <= now()
              FOR UPDATE SKIP LOCKED)
RETURNING *
"""

# queued -> training. 0 rows: the lora was deleted or canceled meanwhile (the job is skipped, no GPU work).
START_SQL = """
UPDATE loras l SET status = 'training', step = 0, started_at = now(), updated_at = now()
  FROM characters c
 WHERE l.id = %(lora)s AND l.status = 'queued' AND c.id = l.character_id
RETURNING l.id, l.character_id, l.preset, l.config, l.photo_ids, l.trigger_word, l.base_model, l.total_steps,
          c.user_id
"""

SKIP_SQL = """
UPDATE jobs SET status = 'done', finished_at = now(), result = %(result)s::jsonb, locked_at = NULL,
       updated_at = now()
 WHERE id = %(job)s AND type = 'train_lora' AND status = 'running' AND locked_by = %(worker)s
"""

# Training photos: the lora's photo_ids that are still accepted and not held out, in photo_ids order.
TRAIN_PHOTOS_SQL = """
SELECT id, storage_key, face_bbox FROM character_photos
 WHERE id = ANY(%(ids)s::uuid[]) AND character_id = %(char)s AND status = 'accepted' AND role <> 'holdout'
 ORDER BY array_position(%(ids)s::uuid[], id)
"""

HEARTBEAT_SQL = """
UPDATE jobs SET locked_at = now(), updated_at = now()
 WHERE id = %(job)s AND type = 'train_lora' AND status = 'running' AND locked_by = %(worker)s
"""

PROGRESS_SQL = """
UPDATE loras SET step = %(step)s, updated_at = now()
 WHERE id = %(lora)s AND status = 'training'
   AND EXISTS (SELECT 1 FROM jobs WHERE id = %(job)s AND type = 'train_lora' AND status = 'running'
                                    AND locked_by = %(worker)s)
"""

FINISH_JOB_OK_SQL = """
UPDATE jobs SET status = 'done', finished_at = now(), result = %(result)s::jsonb, locked_at = NULL,
       last_error = NULL, updated_at = now()
 WHERE id = %(job)s AND type = 'train_lora' AND status = 'running' AND locked_by = %(worker)s
"""

FINISH_LORA_OK_SQL = """
UPDATE loras SET status = 'ready', step = total_steps, volume_path = %(path)s, train_seconds = %(secs)s,
       cost_usd = %(cost)s, completed_at = now(), error_code = NULL, error_message = NULL, updated_at = now()
 WHERE id = %(lora)s AND status = 'training'
"""

FINISH_JOB_FAIL_SQL = """
UPDATE jobs SET status = 'failed', finished_at = now(), result = %(result)s::jsonb, locked_at = NULL,
       last_error = %(err)s, updated_at = now()
 WHERE id = %(job)s AND type = 'train_lora' AND status = 'running' AND locked_by = %(worker)s
"""

FAIL_LORA_SQL = """
UPDATE loras SET status = 'failed', error_code = %(code)s, error_message = %(msg)s, train_seconds = %(secs)s,
       cost_usd = %(cost)s, completed_at = now(), updated_at = now()
 WHERE id = ANY(%(ids)s::uuid[]) AND status IN ('queued', 'training')
"""

# One ledger row per training attempt. The user may be gone (account deleted): user_id is then NULL.
INSERT_TRAIN_USAGE_SQL = """
INSERT INTO usage_events (user_id, job_id, kind, gpu_type, gpu_seconds, cost_usd)
VALUES ((SELECT id FROM "user" WHERE id = %(user)s), %(job)s, %(kind)s, %(gpu)s, %(secs)s, %(cost)s)
"""

# ---------------------------------------------------------------------------- sweep
RESET_STALE_TRAIN_SQL = """
UPDATE jobs SET status = 'failed', finished_at = now(), locked_at = NULL, locked_by = NULL,
       last_error = %(err)s, result = %(result)s::jsonb, updated_at = now()
 WHERE type = 'train_lora' AND status = 'running' AND locked_by LIKE %(prefix)s
   AND locked_at < now() - %(age)s
RETURNING id, payload
"""

FAIL_OVERDUE_TRAIN_SQL = """
WITH overdue AS (
    SELECT id FROM jobs
     WHERE type = 'train_lora' AND status = 'waiting' AND run_after < now() - make_interval(mins => %(mins)s)
     FOR UPDATE SKIP LOCKED
)
UPDATE jobs j SET status = 'failed', finished_at = now(), last_error = %(err)s, result = %(result)s::jsonb,
       updated_at = now()
  FROM overdue o WHERE j.id = o.id
RETURNING j.id, j.payload
"""

# Waiting trainings whose lora row is gone or no longer queued (character deleted, canceled): never runnable.
FAIL_ORPHAN_TRAIN_SQL = """
WITH orphan AS (
    SELECT j.id FROM jobs j
     WHERE j.type = 'train_lora' AND j.status = 'waiting'
       AND NOT EXISTS (SELECT 1 FROM loras l WHERE l.id::text = j.payload->>'loraId' AND l.status = 'queued')
     FOR UPDATE OF j SKIP LOCKED
)
UPDATE jobs j SET status = 'failed', finished_at = now(), last_error = %(err)s, result = %(result)s::jsonb,
       updated_at = now()
  FROM orphan o WHERE j.id = o.id
RETURNING j.id
"""

# Files of these loras stay on the Volume; every other .safetensors under /loras is garbage.
LIVE_LORA_IDS_SQL = """
SELECT id::text AS id FROM loras WHERE status IN ('queued', 'training', 'ready')
"""

FAIL_TRAIN_QUEUE_SQL = """
UPDATE jobs SET status = 'failed', finished_at = now(), last_error = %(err)s, result = %(result)s::jsonb,
       updated_at = now()
 WHERE type = 'train_lora' AND status = 'waiting'
RETURNING id, payload
"""


def train_worker_id(environ: Any = None) -> str:
    environ = os.environ if environ is None else environ
    return f"{TRAIN_PREFIX}{environ.get('MODAL_TASK_ID') or 'local'}:{os.getpid()}"


def lora_id_of(payload: Any) -> str | None:
    lid = payload.get("loraId") if isinstance(payload, dict) else None
    try:
        return str(uuid.UUID(str(lid))) if lid else None
    except ValueError:
        return None


def _error_json(code: str, reason: str) -> str:
    return json.dumps({"error": {"code": code, "reason": reason}})


@dataclass(frozen=True)
class WaitingTrain:
    job_id: str
    lora_id: str
    preset: str
    reserve_usd: Decimal


class LoraGone(Exception):
    """The lora row was deleted (character deleted) or is no longer `training` while the job ran."""


class TrainQueue:
    """Every SQL statement of a training. `conn` is a psycopg connection (autocommit, dict rows)."""

    def __init__(self, conn: Any, worker_id: str | None = None, email_like: str | None = None) -> None:
        self.conn = conn
        self.worker_id = worker_id or train_worker_id()
        # dev-only claim scope (Secret CLAIM_EMAIL_LIKE): only trainings of matching users are peeked, so only
        # they are spawned for and claimed (the claim takes exactly the peeked job)
        self.email_like = email_like or None

    # ------------------------------------------------------------------ peek / spend
    def waiting_train(self) -> WaitingTrain | None:
        row = self.conn.execute(WAITING_TRAIN_SQL, {"fallback": TRAIN_RESERVE_FALLBACK_USD,
                                                    "email": self.email_like}).fetchone()
        if not row:
            return None
        return WaitingTrain(str(row["job_id"]), str(row["lora_id"]), str(row["preset"]),
                            Decimal(str(row["reserve_usd"])))

    def running_train_count(self) -> int:
        row = self.conn.execute(RUNNING_TRAIN_SQL).fetchone()
        return int(row["n"]) if row else 0

    def spent_today(self) -> Decimal:
        row = self.conn.execute(SPENT_TODAY_SQL).fetchone()
        return Decimal(str(row["usd"])) if row and row["usd"] is not None else Decimal(0)

    def spent_month(self) -> Decimal:
        row = self.conn.execute(SPENT_MONTH_SQL).fetchone()
        return Decimal(str(row["usd"])) if row and row["usd"] is not None else Decimal(0)

    # ------------------------------------------------------------------ one training
    def claim(self, job_id: str) -> dict[str, Any] | None:
        return self.conn.execute(CLAIM_TRAIN_SQL, {"worker": self.worker_id, "job": job_id}).fetchone()

    def start(self, lora_id: str) -> dict[str, Any] | None:
        return self.conn.execute(START_SQL, {"lora": lora_id}).fetchone()

    def skip(self, job: dict[str, Any], why: str, ledger: dict[str, Any] | None = None) -> None:
        with self.conn.transaction():
            cur = self.conn.execute(SKIP_SQL, {"job": job["id"], "worker": self.worker_id,
                                               "result": json.dumps({"skipped": why})})
            if cur.rowcount != 1:
                raise LostLock(job["id"])
            if ledger:
                self._ledger(job, ledger)

    def train_photos(self, lora: dict[str, Any]) -> list[dict[str, Any]]:
        ids = [str(i) for i in (lora.get("photo_ids") or [])]
        if not ids:
            return []
        return list(self.conn.execute(TRAIN_PHOTOS_SQL, {"ids": ids, "char": lora["character_id"]}).fetchall())

    def heartbeat(self, job: dict[str, Any]) -> None:
        cur = self.conn.execute(HEARTBEAT_SQL, {"job": job["id"], "worker": self.worker_id})
        if cur.rowcount != 1:
            raise LostLock(job["id"])

    def progress(self, job: dict[str, Any], lora_id: str, step: int) -> None:
        cur = self.conn.execute(PROGRESS_SQL, {"job": job["id"], "worker": self.worker_id, "lora": lora_id,
                                               "step": int(step)})
        if cur.rowcount != 1:
            raise LostLock(job["id"])  # the job was reset or the lora deleted: stop training

    def finish_ok(self, job: dict[str, Any], lora_id: str, *, path: str, train_seconds: int, cost: Decimal,
                  result: dict[str, Any], ledger: dict[str, Any]) -> None:
        with self.conn.transaction():
            cur = self.conn.execute(FINISH_JOB_OK_SQL, {"job": job["id"], "worker": self.worker_id,
                                                        "result": json.dumps(result)})
            if cur.rowcount != 1:
                raise LostLock(job["id"])
            cur = self.conn.execute(FINISH_LORA_OK_SQL, {"lora": lora_id, "path": path, "secs": int(train_seconds),
                                                         "cost": _cost4(cost)})
            if cur.rowcount != 1:
                raise LoraGone(lora_id)
            self._ledger(job, ledger)

    def finish_fail(self, job: dict[str, Any], lora_id: str | None, *, code: str, reason: str, message: str,
                    train_seconds: int, cost: Decimal, result: dict[str, Any], ledger: dict[str, Any]) -> None:
        with self.conn.transaction():
            cur = self.conn.execute(FINISH_JOB_FAIL_SQL, {
                "job": job["id"], "worker": self.worker_id, "err": f"{code}/{reason}: {message}"[:1000],
                "result": json.dumps({**result, "error": {"code": code, "reason": reason}})})
            if cur.rowcount != 1:
                raise LostLock(job["id"])
            if lora_id:
                self.conn.execute(FAIL_LORA_SQL, {"ids": [lora_id], "code": code, "msg": message[:500],
                                                  "secs": int(train_seconds), "cost": _cost4(cost)})
            self._ledger(job, ledger)

    def charge_alone(self, job: dict[str, Any], ledger: dict[str, Any]) -> None:
        with self.conn.transaction():
            self._ledger(job, ledger)

    def charge_overhead(self, ledger: dict[str, Any]) -> None:
        self._ledger(None, ledger)

    def _ledger(self, job: dict[str, Any] | None, ledger: dict[str, Any]) -> None:
        payload = (job or {}).get("payload") or {}
        self.conn.execute(INSERT_TRAIN_USAGE_SQL, {
            "user": payload.get("userId") if isinstance(payload, dict) else None,
            "job": job["id"] if job else None, "kind": TRAIN_LEDGER_KIND, "gpu": ledger["gpu"],
            "secs": ledger["secs"], "cost": ledger["cost"]})

    # ------------------------------------------------------------------ sweep
    def _fail_loras_of(self, rows: list[dict[str, Any]], code: str, msg: str) -> None:
        ids = [i for i in (lora_id_of(r.get("payload")) for r in rows) if i]
        if ids:
            self.conn.execute(FAIL_LORA_SQL, {"ids": ids, "code": code, "msg": msg, "secs": None, "cost": None})

    def reset_stale(self) -> list[str]:
        msg = "The training stopped without finishing. Train again."
        with self.conn.transaction():
            rows = self.conn.execute(RESET_STALE_TRAIN_SQL, {
                "err": f"WORKER_CRASHED/container_lost: {msg}", "result": _error_json("WORKER_CRASHED", "container_lost"),
                "prefix": like_prefix(TRAIN_PREFIX), "age": timedelta(seconds=TRAIN_STALE_AFTER_S)}).fetchall()
            self._fail_loras_of(rows, "WORKER_CRASHED", msg)
        return [str(r["id"]) for r in rows]

    def fail_overdue(self, minutes: int = TRAIN_QUEUE_TIMEOUT_MIN) -> list[str]:
        msg = f"No GPU picked this training up within {minutes} minutes. Try again."
        with self.conn.transaction():
            rows = self.conn.execute(FAIL_OVERDUE_TRAIN_SQL, {
                "mins": int(minutes), "err": f"TIMEOUT/queue_timeout: {msg}",
                "result": _error_json("TIMEOUT", "queue_timeout")}).fetchall()
            self._fail_loras_of(rows, "TIMEOUT", msg)
        return [str(r["id"]) for r in rows]

    def fail_orphans(self) -> list[str]:
        rows = self.conn.execute(FAIL_ORPHAN_TRAIN_SQL, {
            "err": "INTERNAL/lora_gone: the LoRA of this training was deleted.",
            "result": _error_json("INTERNAL", "lora_gone")}).fetchall()
        return [str(r["id"]) for r in rows]

    def live_lora_ids(self) -> set[str]:
        return {str(r["id"]) for r in self.conn.execute(LIVE_LORA_IDS_SQL).fetchall()}

    def fail_queue(self) -> list[str]:
        """Rollback (ops fail-train-queue): fail every waiting training and its lora."""
        msg = "LoRA training was switched off. Try again later."
        with self.conn.transaction():
            rows = self.conn.execute(FAIL_TRAIN_QUEUE_SQL, {
                "err": f"INTERNAL/training_disabled: {msg}",
                "result": _error_json("INTERNAL", "training_disabled")}).fetchall()
            self._fail_loras_of(rows, "INTERNAL", msg)
        return [str(r["id"]) for r in rows]

    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001
            pass


def _cost4(cost: Decimal) -> Decimal:
    """loras.cost_usd is numeric(10,4): the ledger cost rounded UP to 4 places."""
    return Decimal(cost).quantize(Decimal("0.0001"), rounding="ROUND_CEILING")


def connect_train_queue(database_url: str, application_name: str = "clipcart-modal-light",
                        email_like: str | None = None) -> TrainQueue:
    return TrainQueue(connect_light(database_url, application_name), email_like=email_like)


def over_train_budget(repo: Any, settings: Any, reserve: Decimal) -> str | None:
    """'monthly' / 'daily' when spend + this training's reserve would pass that budget, else None.
    A repo without spent_month (an old fake) is checked against today's spend for both."""
    today = repo.spent_today()
    month = repo.spent_month() if hasattr(repo, "spent_month") else today
    if month + reserve > settings.monthly_budget_usd:
        return "monthly"
    if today + reserve > settings.daily_budget_usd:
        return "daily"
    return None


# ---------------------------------------------------------------------------- spawn check (wake + sweep)
def check_and_spawn_train(deps: Any, source: str) -> tuple[bool, str]:
    """Spawn train_worker once when: the owner's kill switch is off, the breaker is closed, a training is waiting,
    none is running, and today's AND this month's spend plus that training's reserve fit the budgets. A DB error
    spawns NOTHING (fails closed: a training is expensive, and the sweep tries again). Never raises.

    `deps` needs settings, breaker, train_repo_factory and spawn_train."""
    if getattr(deps, "spawn_train", None) is None or getattr(deps, "train_repo_factory", None) is None:
        return False, "not_configured"
    if deps.breaker.is_paused():
        return False, "paused"
    is_open, _why = deps.breaker.for_pool("train").is_open()  # training's own breaker, never the GPU pool's
    if is_open:
        return False, "breaker_open"
    repo = None
    try:
        repo = deps.train_repo_factory()
        nxt = repo.waiting_train()
        if nxt is None:
            return False, "no_runnable"
        if repo.running_train_count() > 0:
            return False, "already_running"
        if over_train_budget(repo, deps.settings, nxt.reserve_usd) is not None:
            return False, "over_budget"
    except Exception as exc:  # noqa: BLE001 - fail closed
        emit("train_spawn_check_db_error", level="warning", source=source, error=type(exc).__name__)
        return False, "db_error"
    finally:
        if repo is not None:
            try:
                repo.close()
            except Exception:  # noqa: BLE001
                pass
    try:
        deps.spawn_train()
    except Exception as exc:  # noqa: BLE001
        emit("train_spawn_failed", level="error", source=source, error=type(exc).__name__)
        return False, "spawn_failed"
    emit("train_worker_spawned", source=source)
    return True, "ok"
