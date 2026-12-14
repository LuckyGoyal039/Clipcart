"""Queue SQL for the cloud worker: PgRepo (the shared job SQL) plus the few queries the cloud adds.

Light module: stdlib + clipcart_local.{db,policy}; psycopg is imported only inside connect_light.
A QueueOps is scoped to ONE pool (constants.Pool): its job types and its lock prefix. Spend queries
(today, this month) read the whole usage_events ledger, so every pool counts toward one budget.
"""

from __future__ import annotations

import json
import os
import uuid
from datetime import timedelta
from decimal import Decimal
from typing import Any

from clipcart_local.db import PgRepo

from clipcart_worker.cloud.constants import (
    ANALYZE_POOL,
    CONTROL_WORKER_ID,
    DB_CONNECT_TIMEOUT_S,
    GPU_POOL,
    GUEST_DELETE_BATCH,
    GUEST_TTL_HOURS,
    MEDIA_POOL,
    POOLS,
    QUEUE_TIMEOUT_MIN,
    STALE_AFTER_S,
    Pool,
)

QUEUE_TIMEOUT_CODE = "TIMEOUT"
QUEUE_TIMEOUT_REASON = "queue_timeout"
QUEUE_TIMEOUT_MESSAGE = "No GPU worker picked this up within 30 minutes. Try again."

RUNNABLE_SQL = """
SELECT count(*)::int AS n FROM jobs
 WHERE type = ANY(%(types)s) AND status = 'waiting' AND run_after <= now()
"""

# One round trip for wake/sweep: runnable jobs per type.
RUNNABLE_BY_TYPE_SQL = """
SELECT type, count(*)::int AS n FROM jobs
 WHERE status = 'waiting' AND run_after <= now()
 GROUP BY type
"""

# No GREATEST(0, ...) here: Postgres GREATEST skips NULL, so an empty queue would read as "due now".
# min() is NULL when nothing is due -> None; next_due_within() clamps negatives to 0 in Python.
NEXT_DUE_SQL = """
SELECT EXTRACT(EPOCH FROM (min(run_after) - now()))::float8 AS s FROM jobs
 WHERE type = ANY(%(types)s) AND status = 'waiting' AND run_after <= now() + make_interval(secs => %(secs)s)
"""

# Same rule as the web's GLOBAL_DAILY_BUDGET check: every usage_events row since 00:00 UTC.
SPENT_TODAY_SQL = """
SELECT coalesce(sum(cost_usd), 0) AS usd FROM usage_events
 WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
"""

# Same rule as the web's GLOBAL_MONTHLY_BUDGET check: every usage_events row since the 1st, 00:00 UTC.
SPENT_MONTH_SQL = """
SELECT coalesce(sum(cost_usd), 0) AS usd FROM usage_events
 WHERE created_at >= (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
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

# A waiting analyze_photos job that no analyzer picked up for this long fails, and its character's photos still
# `uploaded`/`analyzing` show "Check failed" with Re-check (never "being checked" forever).
# The same rule for the analyze pool's other type, face_compare: its face_compares row fails with TIMEOUT.
FAIL_OVERDUE_ANALYZE_SQL = """
WITH overdue AS (
    SELECT id FROM jobs
     WHERE status = 'waiting' AND type = ANY(%(types)s) AND run_after < now() - make_interval(mins => %(mins)s)
     ORDER BY run_after
     FOR UPDATE SKIP LOCKED
)
UPDATE jobs j SET status = 'failed', finished_at = now(), locked_at = NULL, locked_by = NULL,
       last_error = %(err)s, result = %(result)s::jsonb, updated_at = now()
  FROM overdue o
 WHERE j.id = o.id
RETURNING j.id, j.type, j.payload
"""

# Waiting video jobs (generate_video, generate_talking) no media worker picked up for this long fail, and their
# queued videos fail with the web's lazy-expiry message (apps/web/src/server/overdue-sql.ts, the same rule), so a
# user who never comes back does not keep a job that wakes the media pool forever.
FAIL_OVERDUE_VIDEO_JOBS_SQL = """
WITH overdue AS (
    SELECT id FROM jobs
     WHERE status = 'waiting' AND type = ANY(%(types)s) AND run_after < now() - make_interval(mins => %(mins)s)
     ORDER BY run_after
     FOR UPDATE SKIP LOCKED
)
UPDATE jobs j SET status = 'failed', finished_at = now(), locked_at = NULL, locked_by = NULL,
       last_error = %(err)s, result = %(result)s::jsonb, updated_at = now()
  FROM overdue o
 WHERE j.id = o.id
RETURNING j.id, j.payload
"""
# "Try it free" guests (user.is_anonymous, migration 0019) older than GUEST_TTL_HOURS: their jobs (no foreign key) go,
# then the user row, which cascades to sessions, characters, photos, generations and images. Their stored files
# are removed by the daily housekeep orphan pass (files of users that no longer exist). A guest who signed up is
# already gone (Better Auth deletes it after moving its rows), so only unlinked guests match.
DELETE_EXPIRED_GUESTS_SQL = """
WITH gone AS (
    SELECT id FROM "user"
     WHERE is_anonymous = true AND created_at < now() - make_interval(hours => %(hours)s){scope}
     ORDER BY created_at
     LIMIT %(limit)s
     FOR UPDATE SKIP LOCKED
), gone_jobs AS (
    DELETE FROM jobs
     WHERE payload->>'generationId' IN (SELECT g.id::text FROM generations g WHERE g.user_id IN (SELECT id FROM gone))
        OR payload->>'characterId' IN (SELECT c.id::text FROM characters c WHERE c.user_id IN (SELECT id FROM gone))
    RETURNING 1
)
DELETE FROM "user" u USING gone WHERE u.id = gone.id
RETURNING u.id
"""
# Dev with a claim scope (CLAIM_EMAIL_LIKE): only guests whose email matches (none, in practice).
GUEST_SCOPE_SQL = " AND email LIKE %(email)s::text"

VIDEO_QUEUE_TIMEOUT_MESSAGE = "No video worker picked this up within 30 minutes. Try again."

RESET_PHOTOS_SQL = """
UPDATE character_photos SET status = 'uploaded',
       analysis = COALESCE(analysis, '{}'::jsonb) || jsonb_build_object('error', %(code)s::text),
       updated_at = now()
 WHERE character_id = ANY(%(ids)s::uuid[]) AND status IN ('uploaded', 'analyzing')
"""

# Fail EVERY waiting job of the given types at once (budget used up, or the owner paused the service).
FAIL_WAITING_SQL = """
WITH w AS (
    SELECT id FROM jobs WHERE status = 'waiting' AND type = ANY(%(types)s) FOR UPDATE SKIP LOCKED
)
UPDATE jobs j SET status = 'failed', finished_at = now(), locked_at = NULL, locked_by = NULL,
       last_error = %(err)s, result = %(result)s::jsonb, updated_at = now()
  FROM w
 WHERE j.id = w.id
RETURNING j.id, j.type, j.payload
"""

# The control row the web badge reads (worker_heartbeats, kind 'modal'): 'paused' + info.pausedReason
# (killed | breaker_open | over_budget) or 'idle'. Written by the sweep, by ops pause/resume (through the sweep)
# and by a drain whose model load opened the breaker. host = 'modal:<stage>'.
CONTROL_UPSERT_SQL = """
INSERT INTO worker_heartbeats (worker_id, kind, host, job_types, state, current_job_id, info, started_at, last_seen_at)
VALUES (%(id)s, 'modal', %(host)s, %(types)s, %(state)s, NULL, %(info)s::jsonb, now(), now())
ON CONFLICT (worker_id) DO UPDATE SET
    kind = EXCLUDED.kind, host = EXCLUDED.host, job_types = EXCLUDED.job_types, state = EXCLUDED.state,
    current_job_id = NULL, info = EXCLUDED.info, last_seen_at = now()
"""

FAIL_WAITING_VIDEOS_SQL = """
UPDATE videos SET status = 'failed', error_code = %(code)s, error_message = %(msg)s,
       completed_at = now(), updated_at = now()
 WHERE id = ANY(%(ids)s::uuid[]) AND status = 'queued'
"""

FAIL_FACE_COMPARES_SQL = """
UPDATE face_compares SET status = 'failed', error = %(code)s, finished_at = now()
 WHERE id = ANY(%(ids)s::uuid[]) AND status IN ('waiting', 'running')
"""

FAIL_WAITING_LORAS_SQL = """
UPDATE loras SET status = 'failed', error_code = %(code)s, error_message = %(msg)s,
       completed_at = now(), updated_at = now()
 WHERE id = ANY(%(ids)s::uuid[]) AND status = 'queued'
"""

FAIL_OVERDUE_GENERATIONS_SQL = """
UPDATE generations SET status = 'failed', error_code = %(code)s, error_message = %(msg)s,
       completed_at = now(), updated_at = now()
 WHERE id = ANY(%(ids)s::uuid[]) AND status = 'queued'
"""


ANALYZE_OVERDUE_MIN = 30
ANALYZE_TIMEOUT_CODE = "TIMEOUT"

# Codes of jobs failed by the budget gate or the kill switch (generations.error_code / analysis.error).
BUDGET_EXHAUSTED = ("BUDGET_EXHAUSTED", "budget_exhausted",
                    "The cloud GPU budget is used up for now, so this was not started. It did not count against your limits.")
SERVICE_PAUSED = ("SERVICE_PAUSED", "service_paused",
                  "Image making is paused by the site owner, so this was not started. It did not count against your limits.")


def modal_worker_id(environ: Any = None, prefix: str = GPU_POOL.prefix) -> str:
    """`<pool prefix><task id>:<pid>`, stored in jobs.locked_by (the sweep and requeue-modal key on the prefix)."""
    environ = os.environ if environ is None else environ
    return f"{prefix}{environ.get('MODAL_TASK_ID') or 'local'}:{os.getpid()}"


def _uuid_of(payload: Any, key: str) -> str | None:
    value = payload.get(key) if isinstance(payload, dict) else None
    if not value:
        return None
    try:
        return str(uuid.UUID(str(value)))
    except ValueError:
        return None


def video_id_of(payload: Any) -> str | None:
    vid = payload.get("videoId") if isinstance(payload, dict) else None
    if not vid:
        return None
    try:
        return str(uuid.UUID(str(vid)))
    except ValueError:
        return None


def face_compare_id_of(payload: Any) -> str | None:
    """A face_compare job payload's faceCompareId when it is a valid UUID, else None."""
    return _uuid_of(payload, "faceCompareId")


def character_id_of(payload: Any) -> str | None:
    cid = payload.get("characterId") if isinstance(payload, dict) else None
    if not cid:
        return None
    try:
        return str(uuid.UUID(str(cid)))
    except ValueError:
        return None


# Optional claim scope (Secret key CLAIM_EMAIL_LIKE, dev only): the cloud worker then counts, claims and fails
# ONLY jobs of users whose email matches (the same rule as the claim's email filter). While other tools still
# share the dev database this keeps the dev deployment off their jobs. Unset = every job (production).
SCOPE_SQL = """EXISTS (SELECT 1 FROM "user" u
         WHERE u.email LIKE %(email)s::text
           AND u.id IN (SELECT c.user_id FROM characters c WHERE c.id::text = jobs.payload->>'characterId'
                        UNION ALL
                        SELECT g.user_id FROM generations g WHERE g.id::text = jobs.payload->>'generationId'
                        UNION ALL
                        SELECT v.user_id FROM videos v WHERE v.id::text = jobs.payload->>'videoId'
                        UNION ALL
                        SELECT f.user_id FROM face_compares f WHERE f.id::text = jobs.payload->>'faceCompareId'))"""


def scoped(sql: str, email_like: str | None) -> str:
    """`sql` with the claim scope added to its first WHERE (always the one on `jobs`); unchanged when unset."""
    if not email_like:
        return sql
    head, sep, tail = sql.partition("WHERE ")
    if not sep:
        raise ValueError("scoped() needs a WHERE")
    return f"{head}WHERE {SCOPE_SQL} AND {tail}"


def runnable_by_pool(conn: Any, email_like: str | None = None) -> dict[str, int]:
    """{pool name: runnable job count} in one query."""
    rows = conn.execute(scoped(RUNNABLE_BY_TYPE_SQL, email_like), {"email": email_like}).fetchall()
    by_type = {str(r["type"]): int(r["n"]) for r in rows}
    return {p.name: sum(by_type.get(t, 0) for t in p.types) for p in POOLS}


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
    def __init__(self, conn: Any, worker_id: str | None = None, schema: str = "public", pool: Pool = GPU_POOL,
                 email_like: str | None = None) -> None:
        # One pool: generate jobs never reach the CPU analyzer and photo checks never take a paid GPU.
        super().__init__(conn, worker_id or modal_worker_id(prefix=pool.prefix), schema, types=pool.types,
                         email_like=email_like or None)
        self.pool = pool

    def _sql(self, sql: str) -> str:
        return scoped(sql, self.email_like)

    def for_pool(self, pool: Pool) -> QueueOps:
        """The same connection, scoped to another pool (the sweep resets each pool's stale jobs)."""
        return QueueOps(self.conn, pool=pool, email_like=self.email_like)

    def runnable_count(self) -> int:
        row = self.conn.execute(self._sql(RUNNABLE_SQL), {"types": list(self.pool.types), "email": self.email_like}).fetchone()
        return int(row["n"]) if row else 0

    def runnable_by_pool(self) -> dict[str, int]:
        return runnable_by_pool(self.conn, self.email_like)

    def next_due_within(self, seconds: float) -> float | None:
        """Seconds until the next waiting job of this pool when one is due within `seconds`, else None."""
        row = self.conn.execute(self._sql(NEXT_DUE_SQL),
                                {"secs": float(seconds), "types": list(self.pool.types), "email": self.email_like}).fetchone()
        if not row or row["s"] is None:
            return None
        return max(0.0, float(row["s"]))

    def spent_today(self) -> Decimal:
        row = self.conn.execute(SPENT_TODAY_SQL).fetchone()
        return Decimal(str(row["usd"])) if row and row["usd"] is not None else Decimal(0)

    def spent_month(self) -> Decimal:
        row = self.conn.execute(SPENT_MONTH_SQL).fetchone()
        return Decimal(str(row["usd"])) if row and row["usd"] is not None else Decimal(0)

    def reset_modal_stale(self) -> list[dict[str, Any]]:
        """Back to waiting (or failed when out of attempts) every job of this pool's prefix running > STALE_AFTER_S."""
        return self.reset_stale(self.pool.prefix, timedelta(seconds=STALE_AFTER_S))

    def fail_overdue_analyze(self, minutes: int = ANALYZE_OVERDUE_MIN) -> list[str]:
        """Fail waiting analyze-pool jobs older than `minutes`: photo checks (their photos show "Check failed" with
        Re-check) and face compares (their face_compares row fails with TIMEOUT)."""
        err = f"{ANALYZE_TIMEOUT_CODE}/{QUEUE_TIMEOUT_REASON}: no photo checker picked this up in time."
        result = json.dumps({"error": {"code": ANALYZE_TIMEOUT_CODE, "reason": QUEUE_TIMEOUT_REASON}})
        with self.conn.transaction():
            rows = self.conn.execute(
                self._sql(FAIL_OVERDUE_ANALYZE_SQL),
                {"types": list(ANALYZE_POOL.types), "mins": int(minutes), "err": err, "result": result,
                 "email": self.email_like},
            ).fetchall()
            cids = sorted({c for c in (character_id_of(r.get("payload")) for r in rows
                                       if r.get("type", "analyze_photos") == "analyze_photos") if c})
            if cids:
                self.conn.execute(RESET_PHOTOS_SQL, {"code": ANALYZE_TIMEOUT_CODE, "ids": cids})
            fids = [f for f in (face_compare_id_of(r.get("payload")) for r in rows if r.get("type") == "face_compare") if f]
            if fids:
                self.conn.execute(FAIL_FACE_COMPARES_SQL, {"code": ANALYZE_TIMEOUT_CODE, "ids": fids})
        return [str(r["id"]) for r in rows]

    def fail_waiting(self, why: tuple[str, str, str], types: tuple[str, ...]) -> list[str]:
        """Fail every waiting job of `types` with `why` = (code, reason, message): BUDGET_EXHAUSTED or
        SERVICE_PAUSED. Their queued generations fail with the same code; photos show "Check failed"."""
        code, reason, message = why
        err = f"{code}/{reason}: {message}"
        result = json.dumps({"error": {"code": code, "reason": reason}})
        with self.conn.transaction():
            rows = self.conn.execute(self._sql(FAIL_WAITING_SQL),
                                     {"types": list(types), "err": err, "result": result, "email": self.email_like}).fetchall()
            gids = [g for g in (generation_id_of(r.get("payload")) for r in rows if r.get("type") == "generate") if g]
            if gids:
                self.conn.execute(FAIL_OVERDUE_GENERATIONS_SQL, {"code": code, "msg": message, "ids": gids})
            cids = sorted({c for c in (character_id_of(r.get("payload")) for r in rows
                                       if r.get("type") == "analyze_photos") if c})
            if cids:
                self.conn.execute(RESET_PHOTOS_SQL, {"code": code, "ids": cids})
            vids = [v for v in (video_id_of(r.get("payload")) for r in rows if r.get("type") in MEDIA_POOL.types) if v]
            if vids:
                self.conn.execute(FAIL_WAITING_VIDEOS_SQL, {"code": code, "msg": message, "ids": vids})
            lids = [x for x in (_uuid_of(r.get("payload"), "loraId") for r in rows if r.get("type") == "train_lora") if x]
            if lids:
                self.conn.execute(FAIL_WAITING_LORAS_SQL, {"code": code, "msg": message, "ids": lids})
            fids = [x for x in (face_compare_id_of(r.get("payload")) for r in rows if r.get("type") == "face_compare") if x]
            if fids:
                self.conn.execute(FAIL_FACE_COMPARES_SQL, {"code": code, "ids": fids})
        return [str(r["id"]) for r in rows]

    def fail_overdue_videos(self, minutes: int = QUEUE_TIMEOUT_MIN) -> list[str]:
        """Fail waiting video and talking jobs older than `minutes` (TIMEOUT); their queued videos fail too."""
        err = f"{QUEUE_TIMEOUT_CODE}/{QUEUE_TIMEOUT_REASON}: {VIDEO_QUEUE_TIMEOUT_MESSAGE}"
        result = json.dumps({"error": {"code": QUEUE_TIMEOUT_CODE, "reason": QUEUE_TIMEOUT_REASON}})
        with self.conn.transaction():
            rows = self.conn.execute(
                self._sql(FAIL_OVERDUE_VIDEO_JOBS_SQL),
                {"types": list(MEDIA_POOL.types), "mins": int(minutes), "err": err, "result": result,
                 "email": self.email_like},
            ).fetchall()
            vids = [v for v in (video_id_of(r.get("payload")) for r in rows) if v]
            if vids:
                self.conn.execute(FAIL_WAITING_VIDEOS_SQL,
                                  {"code": QUEUE_TIMEOUT_CODE, "msg": VIDEO_QUEUE_TIMEOUT_MESSAGE, "ids": vids})
        return [str(r["id"]) for r in rows]

    def fail_overdue(self, minutes: int) -> list[str]:
        """Fail every waiting generate job whose run_after is more than `minutes` old. Returns the job ids."""
        err = f"{QUEUE_TIMEOUT_CODE}/{QUEUE_TIMEOUT_REASON}: {QUEUE_TIMEOUT_MESSAGE}"
        result = json.dumps({"error": {"code": QUEUE_TIMEOUT_CODE, "reason": QUEUE_TIMEOUT_REASON}})
        with self.conn.transaction():
            rows = self.conn.execute(
                self._sql(FAIL_OVERDUE_JOBS_SQL),
                {"mins": int(minutes), "err": err, "result": result, "email": self.email_like},
            ).fetchall()
            gids = [g for g in (generation_id_of(r.get("payload")) for r in rows) if g]
            if gids:
                self.conn.execute(
                    FAIL_OVERDUE_GENERATIONS_SQL, {"code": QUEUE_TIMEOUT_CODE, "msg": QUEUE_TIMEOUT_MESSAGE, "ids": gids}
                )
        return [str(r["id"]) for r in rows]

    def delete_expired_guests(self, hours: int = GUEST_TTL_HOURS, limit: int = GUEST_DELETE_BATCH) -> list[str]:
        """Delete "Try it free" guests older than `hours` with their data (oldest first, at most `limit`)."""
        sql = DELETE_EXPIRED_GUESTS_SQL.format(scope=GUEST_SCOPE_SQL if self.email_like else "")
        with self.conn.transaction():
            rows = self.conn.execute(sql, {"hours": int(hours), "limit": int(limit), "email": self.email_like}).fetchall()
        return [str(r["id"]) for r in rows]

    def write_control(self, paused_reason: str | None, stage: str = "") -> None:
        """The badge's control row: paused with a reason, or idle. Table missing (old DB) -> UndefinedTable raised."""
        info = json.dumps({"pausedReason": paused_reason} if paused_reason else {})
        self.conn.execute(CONTROL_UPSERT_SQL, {
            "id": CONTROL_WORKER_ID, "host": f"modal:{stage or 'unknown'}",
            "types": [t for p in POOLS for t in p.types], "state": "paused" if paused_reason else "idle", "info": info,
        })

    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001
            pass
