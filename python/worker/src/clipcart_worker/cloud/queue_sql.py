"""Queue SQL for the cloud worker: PgRepo (the laptop worker's SQL) plus the few queries M3 adds.

Light module: stdlib + clipcart_local.{db,policy}; psycopg is imported only inside connect_light.
Everything here is scoped to `type = 'generate'`; the sweep only touches jobs locked by `modal:`.
"""

from __future__ import annotations

import json
import os
import uuid
from datetime import timedelta
from decimal import Decimal
from typing import Any

from clipcart_local.db import PgRepo

from clipcart_worker.cloud.constants import DB_CONNECT_TIMEOUT_S, STALE_AFTER_S, WORKER_PREFIX

QUEUE_TIMEOUT_CODE = "TIMEOUT"
QUEUE_TIMEOUT_REASON = "queue_timeout"
QUEUE_TIMEOUT_MESSAGE = "No GPU worker picked this up within 30 minutes. Try again."

RUNNABLE_SQL = """
SELECT count(*)::int AS n FROM jobs
 WHERE type = 'generate' AND status = 'waiting' AND run_after <= now()
"""

# No GREATEST(0, ...) here: Postgres GREATEST skips NULL, so an empty queue would read as "due now".
# min() is NULL when nothing is due -> None; next_due_within() clamps negatives to 0 in Python.
NEXT_DUE_SQL = """
SELECT EXTRACT(EPOCH FROM (min(run_after) - now()))::float8 AS s FROM jobs
 WHERE type = 'generate' AND status = 'waiting' AND run_after <= now() + make_interval(secs => %(secs)s)
"""

# Same rule as the web's GLOBAL_DAILY_BUDGET check: every usage_events row since 00:00 UTC.
SPENT_TODAY_SQL = """
SELECT coalesce(sum(cost_usd), 0) AS usd FROM usage_events
 WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
"""

FAIL_OVERDUE_JOBS_SQL = """
WITH overdue AS (
    SELECT id FROM jobs
     WHERE status = 'waiting' AND type = 'generate' AND run_after < now() - make_interval(mins => %(mins)s)
     ORDER BY run_after
     FOR UPDATE SKIP LOCKED
)
UPDATE jobs j SET status = 'failed', finished_at = now(), locked_at = NULL, locked_by = NULL,
       last_error = %(err)s, result = %(result)s::jsonb, updated_at = now()
  FROM overdue o
 WHERE j.id = o.id
RETURNING j.id, j.payload
"""

FAIL_OVERDUE_GENERATIONS_SQL = """
UPDATE generations SET status = 'failed', error_code = %(code)s, error_message = %(msg)s,
       completed_at = now(), updated_at = now()
 WHERE id = ANY(%(ids)s::uuid[]) AND status = 'queued'
"""


def modal_worker_id(environ: Any = None) -> str:
    """`modal:<task id>:<pid>`, stored in jobs.locked_by (the sweep and requeue-modal key on the prefix)."""
    environ = os.environ if environ is None else environ
    return f"{WORKER_PREFIX}{environ.get('MODAL_TASK_ID') or 'local'}:{os.getpid()}"


def like_prefix(prefix: str) -> str:
    """LIKE pattern for `prefix%` with % and _ escaped (same escaping as PgRepo.reset_stale)."""
    return prefix.replace("%", r"\%").replace("_", r"\_") + "%"


def generation_id_of(payload: Any) -> str | None:
    """A job payload's generationId when it is a valid UUID, else None."""
    gid = payload.get("generationId") if isinstance(payload, dict) else None
    if not gid:
        return None
    try:
        return str(uuid.UUID(str(gid)))
    except ValueError:
        return None


def connect_light(url: str, application_name: str = "clipcart-modal-light") -> Any:
    """Same options as clipcart_local.db.connect (autocommit, no prepared statements, dict rows) with a
    short connect timeout for the light functions."""
    import psycopg
    from psycopg.rows import dict_row

    return psycopg.connect(
        url, autocommit=True, prepare_threshold=None, row_factory=dict_row, connect_timeout=DB_CONNECT_TIMEOUT_S,
        application_name=application_name,
    )


class QueueOps(PgRepo):
    def __init__(self, conn: Any, worker_id: str | None = None, schema: str = "public") -> None:
        # Generate jobs only: the cloud worker's ledger kind, runnable count and sweep are generate-only,
        # and photo checks (analyze_photos) run on the CPU analyzer, never on a paid GPU.
        super().__init__(conn, worker_id or modal_worker_id(), schema, types=("generate",))

    def runnable_count(self) -> int:
        row = self.conn.execute(RUNNABLE_SQL).fetchone()
        return int(row["n"]) if row else 0

    def next_due_within(self, seconds: float) -> float | None:
        """Seconds until the next waiting generate job when one is due within `seconds`, else None."""
        row = self.conn.execute(NEXT_DUE_SQL, {"secs": float(seconds)}).fetchone()
        if not row or row["s"] is None:
            return None
        return max(0.0, float(row["s"]))

    def spent_today(self) -> Decimal:
        row = self.conn.execute(SPENT_TODAY_SQL).fetchone()
        return Decimal(str(row["usd"])) if row and row["usd"] is not None else Decimal(0)

    def reset_modal_stale(self) -> list[dict[str, Any]]:
        """Back to waiting (or failed when out of attempts) every `modal:` job running > STALE_AFTER_S."""
        return self.reset_stale(WORKER_PREFIX, timedelta(seconds=STALE_AFTER_S))

    def fail_overdue(self, minutes: int) -> list[str]:
        """Fail every waiting generate job whose run_after is more than `minutes` old. Returns the job ids."""
        err = f"{QUEUE_TIMEOUT_CODE}/{QUEUE_TIMEOUT_REASON}: {QUEUE_TIMEOUT_MESSAGE}"
        result = json.dumps({"error": {"code": QUEUE_TIMEOUT_CODE, "reason": QUEUE_TIMEOUT_REASON}})
        with self.conn.transaction():
            rows = self.conn.execute(
                FAIL_OVERDUE_JOBS_SQL, {"mins": int(minutes), "err": err, "result": result}
            ).fetchall()
            gids = [g for g in (generation_id_of(r.get("payload")) for r in rows) if g]
            if gids:
                self.conn.execute(
                    FAIL_OVERDUE_GENERATIONS_SQL, {"code": QUEUE_TIMEOUT_CODE, "msg": QUEUE_TIMEOUT_MESSAGE, "ids": gids}
                )
        return [str(r["id"]) for r in rows]

    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001
            pass
