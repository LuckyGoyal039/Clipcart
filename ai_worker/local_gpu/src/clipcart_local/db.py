"""Postgres access for the queue (psycopg 3, autocommit, pooled Neon URL safe: no prepared statements).

Every write that finishes a job is guarded by `locked_by = <this worker>` so a job that was reset
by a sweeper (or another worker) in the meantime is never overwritten.
"""

from __future__ import annotations

import json
import re
from datetime import timedelta
from typing import Any

from clipcart_local.policy import Failure

TABLES = ("jobs", "generations", "generation_images", "characters", "character_photos")

JOB_TYPES = ("generate", "analyze_photos", "generate_video", "generate_talking", "face_compare")
# Job types whose subject is a `videos` row (payload {videoId, characterId}): reset and release treat them alike.
# generate_story (story mode) is claimed by the cloud media pool only, so it is not in JOB_TYPES (the laptop's --types).
VIDEO_JOB_TYPES = ("generate_video", "generate_talking", "generate_story")

# The video writes of PgRepo.reset_stale and the sweeper (sweeper_sql re-exports them) (generate_video jobs), the same values as for
# generations, on `videos`.
REQUEUE_VIDEO_SQL = (
    "UPDATE videos SET status='queued', stage='queued', progress=0, updated_at=now() "
    "WHERE id=%s AND status IN ('queued','running')"
)
FAIL_VIDEO_SQL = (
    "UPDATE videos SET status='failed', error_code='WORKER_CRASHED', "
    "error_message='The worker stopped while running this job.', completed_at=now(), updated_at=now() "
    "WHERE id=%s AND status IN ('queued','running')"
)
# face_compare (the Face match game): its subject is the face_compares row named by payload.faceCompareId (the web
# gives the job the same id). Reset, release and the cloud gates move that row with the job.
REQUEUE_FACE_COMPARE_SQL = "UPDATE face_compares SET status = 'waiting' WHERE id = %s AND status IN ('waiting','running')"
FAIL_FACE_COMPARE_SQL = (
    "UPDATE face_compares SET status = 'failed', error = %s, finished_at = now() "
    "WHERE id = %s AND status IN ('waiting','running')"
)
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

# analyze_photos first (seconds of CPU, it unblocks the user); never a second analyze job for a
# character while one is running (photos_db.finalize also takes the per-character advisory lock).
# A claim of a character's job holds a per-character try-lock until it commits, so a claim that
# runs meanwhile (and cannot see the uncommitted `running` row) skips that character instead.
CLAIM_SQL = """
UPDATE jobs SET status = 'running', locked_at = now(), locked_by = %(worker)s,
       attempts = attempts + 1, updated_at = now()
 WHERE id = (SELECT j.id FROM jobs j
              WHERE j.type = ANY(%(types)s) AND j.status = 'waiting' AND j.run_after <= now()
                AND (%(only)s::uuid IS NULL OR j.id = %(only)s::uuid)
                AND NOT (j.type = 'analyze_photos' AND EXISTS (
                         SELECT 1 FROM jobs r
                          WHERE r.type = 'analyze_photos' AND r.status = 'running'
                            AND r.payload->>'characterId' = j.payload->>'characterId'))
                AND CASE WHEN j.type = 'analyze_photos'
                         THEN pg_try_advisory_xact_lock(hashtext('analyze-run:' || (j.payload->>'characterId')))
                         ELSE true END
                AND (%(email)s::text IS NULL OR EXISTS (
                         SELECT 1 FROM "user" u
                          WHERE u.email LIKE %(email)s::text
                            AND u.id IN (SELECT c.user_id FROM characters c WHERE c.id::text = j.payload->>'characterId'
                                         UNION ALL
                                         SELECT g.user_id FROM generations g WHERE g.id::text = j.payload->>'generationId'
                                         UNION ALL
                                         SELECT v.user_id FROM videos v WHERE v.id::text = j.payload->>'videoId'
                                         UNION ALL
                                         SELECT f.user_id FROM face_compares f WHERE f.id::text = j.payload->>'faceCompareId')))
              ORDER BY (j.type = 'analyze_photos') DESC, j.created_at
              FOR UPDATE SKIP LOCKED
              LIMIT 1)
RETURNING *
"""

# After a FINAL failure of an analyze job: photos still `analyzing` go back to `uploaded` with the
# error code, so the UI shows "Check failed" + Re-check instead of spinning. Params: (code, characterId).
RESET_ANALYZING_SQL = """
UPDATE character_photos SET status = 'uploaded',
       analysis = COALESCE(analysis, '{}'::jsonb) || jsonb_build_object('error', %s::text),
       updated_at = now()
 WHERE character_id = %s::uuid AND status = 'analyzing'
"""

# Analyze claims are serialized by this transaction lock: under READ COMMITTED a claim that runs
# while another one is still uncommitted cannot see its `running` row, so two workers could each
# start a job of the same character. Taken in its own statement, the claim's UPDATE then gets a
# fresh snapshot that sees the other claim's committed row.
CLAIM_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('analyze-claim'))"

# Rule A7 (one rule, two places): the web app's `referenceOrder` (apps/web/src/server/photo-analysis.ts)
# orders the same way, so the UI "Ref" badge is the photo the generator uses.
REFERENCE_WHERE = "status = 'accepted' AND role <> 'holdout'"
REFERENCE_ORDER = "quality DESC NULLS LAST, created_at, id"
REFERENCE_SQL = f"""
SELECT id, storage_key, content_type, size_bytes FROM character_photos
 WHERE character_id = %s AND {REFERENCE_WHERE}
 ORDER BY {REFERENCE_ORDER} LIMIT 1
"""

# A story script's keyframe of an AI-portrait cast member (generations.settings.referenceImageId, no character): the
# reference face is that generation image, looked up by id and scoped to the generation's own user.
REFERENCE_IMAGE_SQL = """
SELECT gi.id, gi.storage_key FROM generation_images gi JOIN generations g ON g.id = gi.generation_id
 WHERE gi.id = %s AND g.user_id = %s
"""


# A dead TCP connection (laptop sleep, Wi-Fi change, Neon closing an idle connection) must fail a query in
# about a minute instead of hanging it: libpq otherwise uses the OS keepalive (2 hours on Windows), so a claim
# or heartbeat on a half-open socket waited for hours. Windows sends 10 probes `keepalives_interval` apart after
# `keepalives_idle` (~45 s); Linux uses keepalives_count and tcp_user_timeout (unacknowledged writes).
CONNECT_TIMEOUT_S = 15
KEEPALIVE_PARAMS: dict[str, int] = {
    "keepalives": 1, "keepalives_idle": 15, "keepalives_interval": 3, "keepalives_count": 3, "tcp_user_timeout": 30_000,
}


def is_uuid(value: Any) -> bool:
    """A uuid (object or text). Anything else in a uuid column comparison aborts the statement (and its
    transaction) with a cast error, so ids from a job payload are checked before they reach SQL."""
    import uuid

    return isinstance(value, uuid.UUID) or (isinstance(value, str) and _UUID.match(value) is not None)


def payload_uuid(payload: Any, key: str) -> str | None:
    """payload[key] when the payload is an object and the value is a uuid string, else None."""
    value = payload.get(key) if isinstance(payload, dict) else None
    return value if isinstance(value, str) and _UUID.match(value) else None


def connect(url: str, schema: str | None = None) -> Any:
    import psycopg
    from psycopg.rows import dict_row

    conn = psycopg.connect(
        url, autocommit=True, prepare_threshold=None, row_factory=dict_row, connect_timeout=CONNECT_TIMEOUT_S,
        application_name="clipcart-local-worker", **KEEPALIVE_PARAMS,
    )
    if schema:
        conn.execute(f'SET search_path TO "{schema}", public')
    return conn


class PgRepo:
    """All SQL the worker runs. `schema` is only for the throwaway test schema."""

    def __init__(self, conn: Any, worker_id: str, schema: str = "public", only_job: str | None = None,
                 types: tuple[str, ...] = JOB_TYPES, email_like: str | None = None) -> None:
        self.only_job = only_job  # tests: claim only this job id
        self.types = list(types)
        self.email_like = email_like  # tests: claim only jobs of matching users
        self.conn = conn
        self.worker_id = worker_id
        self.schema = schema

    # ------------------------------------------------------------------ startup
    def missing_tables(self) -> list[str]:
        missing = []
        for t in TABLES:
            row = self.conn.execute("SELECT to_regclass(%s) AS r", (f'"{self.schema}"."{t}"',)).fetchone()
            if row["r"] is None:
                missing.append(t)
        return missing

    def close(self) -> None:
        """Close the connection; never raises (it is usually already broken when this is called)."""
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001
            pass

    def reset_stale(self, host_prefix: str, older_than: timedelta = timedelta(minutes=10)) -> list[dict[str, Any]]:
        """Jobs left 'running' by a dead worker on this host: back to waiting (or failed when out of attempts)."""
        return self._reset(
            "locked_by LIKE %(prefix)s AND locked_at < now() - %(age)s",
            {"prefix": host_prefix.replace("%", r"\%").replace("_", r"\_") + "%", "age": older_than},
        )

    def reset_own_orphans(self) -> list[dict[str, Any]]:
        """Jobs still 'running' under THIS worker id while the loop runs none: a claim whose reply was lost when the
        connection dropped (committed on the server, never seen here), or a job whose final write failed. Nothing
        else would ever reset them: the sweeper skips this worker's own jobs and its heartbeat stays fresh. Call it
        only between jobs."""
        return self._reset("locked_by = %(me)s", {"me": self.worker_id})

    def _reset(self, owner_sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        with self.conn.transaction():
            rows = self.conn.execute(
                """
                UPDATE jobs SET
                    status = CASE WHEN attempts < max_attempts THEN 'waiting' ELSE 'failed' END,
                    run_after = now(),
                    locked_at = NULL, locked_by = NULL,
                    last_error = 'WORKER_CRASHED/worker_lost: the worker stopped while running this job.',
                    finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END,
                    updated_at = now()
                 WHERE status = 'running' AND type = ANY(%(types)s)
                   AND """ + owner_sql + """
                RETURNING id, type, status, payload
                """,
                {**params, "types": self.types},
            ).fetchall()
            for r in rows:
                # A malformed payload (not an object, or an id that is not a uuid) must not abort the whole reset on
                # a cast error: the job is still reset, only its subject write is skipped.
                self._reset_subject(r)
        return rows

    def _reset_subject(self, r: dict[str, Any]) -> None:
        """reset_stale's per-type follow-up: the job's subject row goes back to queued (or failed)."""
        payload = r["payload"] if isinstance(r["payload"], dict) else {}
        if r["type"] == "analyze_photos":
            cid = payload.get("characterId")
            if r["status"] == "failed" and isinstance(cid, str) and _UUID.match(cid):
                # Final failure: photos must not spin in `analyzing` forever (same as PhotoRepo.reset_analyzing).
                self.conn.execute(RESET_ANALYZING_SQL, ("WORKER_CRASHED", str(cid)))
        elif r["type"] in VIDEO_JOB_TYPES:
            vid = payload_uuid(payload, "videoId")
            if vid:
                self.conn.execute(REQUEUE_VIDEO_SQL if r["status"] == "waiting" else FAIL_VIDEO_SQL, (vid,))
        elif r["type"] == "face_compare":
            fid = payload_uuid(payload, "faceCompareId")
            if fid:
                if r["status"] == "waiting":
                    self.conn.execute(REQUEUE_FACE_COMPARE_SQL, (fid,))
                else:
                    self.conn.execute(FAIL_FACE_COMPARE_SQL, ("WORKER_CRASHED", fid))
        elif r["type"] == "generate":
            gid = payload_uuid(payload, "generationId")
            if not gid:
                return
            if r["status"] == "waiting":
                self.conn.execute(
                    "UPDATE generations SET status='queued', stage='queued', progress=0, updated_at=now() "
                    "WHERE id=%s AND status IN ('queued','running')",
                    (gid,),
                )
            else:
                self.conn.execute(
                    "UPDATE generations SET status='failed', error_code='WORKER_CRASHED', "
                    "error_message='The worker stopped while running this job.', completed_at=now(), updated_at=now() "
                    "WHERE id=%s AND status IN ('queued','running')",
                    (gid,),
                )

    # --------------------------------------------------------------------- queue
    def claim(self) -> dict[str, Any] | None:
        params = {"worker": self.worker_id, "only": self.only_job, "types": self.types, "email": self.email_like}
        if "analyze_photos" not in self.types:
            return self.conn.execute(CLAIM_SQL, params).fetchone()
        with self.conn.transaction():
            self.conn.execute(CLAIM_LOCK_SQL)
            return self.conn.execute(CLAIM_SQL, params).fetchone()

    def load_generation(self, generation_id: str) -> dict[str, Any] | None:
        if not is_uuid(generation_id):  # a malformed payload id: no such generation (never a cast error)
            return None
        return self.conn.execute(
            """
            SELECT id, user_id, character_id, lora_id, base_model, face_method, prompt, negative_prompt, num_images,
                   seed, settings, status
              FROM generations WHERE id = %s
            """,
            (generation_id,),
        ).fetchone()

    def reference_photo(self, character_id: Any) -> dict[str, Any] | None:
        return self.conn.execute(REFERENCE_SQL, (character_id,)).fetchone()

    def reference_image(self, user_id: Any, image_id: str) -> dict[str, Any] | None:
        """A generation image of this user used as the reference face (REFERENCE_IMAGE_SQL), or None."""
        if not is_uuid(image_id):
            return None
        return self.conn.execute(REFERENCE_IMAGE_SQL, (image_id, user_id)).fetchone()

    def mark_started(self, generation_id: Any, stage: str, progress: int) -> None:
        self.conn.execute(
            """
            UPDATE generations SET status = 'running', stage = %s, progress = %s,
                   started_at = COALESCE(started_at, now()),
                   queue_ms = COALESCE(queue_ms, GREATEST(0, (EXTRACT(EPOCH FROM (now() - created_at)) * 1000)::int)),
                   error_code = NULL, error_message = NULL, updated_at = now()
             WHERE id = %s AND status IN ('queued', 'running')
            """,
            (stage, progress, generation_id),
        )

    def write_progress(self, generation_id: Any, stage: str, progress: int) -> None:
        self.conn.execute(
            "UPDATE generations SET stage = %s, progress = %s, updated_at = now() WHERE id = %s AND status = 'running'",
            (stage, progress, generation_id),
        )

    # -------------------------------------------------------------------- images
    def saved_images(self, generation_id: Any) -> dict[int, dict[str, Any]]:
        """Images already saved for this generation (a retry or a crash resumes from them), by position."""
        rows = self.conn.execute(
            """
            SELECT position, seed, storage_key, thumb_key, face_detected, arcface_score
              FROM generation_images WHERE generation_id = %s ORDER BY position
            """,
            (generation_id,),
        ).fetchall()
        return {int(r["position"]): dict(r) for r in rows}

    def save_image(self, job: dict[str, Any], generation_id: Any, image: dict[str, Any]) -> None:
        """Insert one finished image under the job lock. Refreshing locked_at doubles as a heartbeat."""
        import psycopg

        try:
            with self.conn.transaction():
                cur = self.conn.execute(
                    "UPDATE jobs SET locked_at = now(), updated_at = now() WHERE id = %s AND status = 'running' AND locked_by = %s",
                    (job["id"], self.worker_id),
                )
                if cur.rowcount != 1:
                    raise LostLock(job["id"])
                self.conn.execute(
                    """
                    INSERT INTO generation_images
                        (generation_id, position, seed, storage_key, thumb_key, width, height, face_detected, arcface_score)
                    VALUES (%(gid)s, %(position)s, %(seed)s, %(storage_key)s, %(thumb_key)s, %(width)s, %(height)s,
                            %(face_detected)s, %(arcface_score)s)
                    ON CONFLICT (generation_id, position) DO UPDATE SET
                        seed = EXCLUDED.seed, storage_key = EXCLUDED.storage_key, thumb_key = EXCLUDED.thumb_key,
                        width = EXCLUDED.width, height = EXCLUDED.height, face_detected = EXCLUDED.face_detected,
                        arcface_score = EXCLUDED.arcface_score
                    """,
                    {"gid": generation_id, **image},
                )
        except psycopg.errors.ForeignKeyViolation:
            raise LostLock(job["id"]) from None  # the generation was deleted while it ran

    # -------------------------------------------------------------------- finish
    def finish_success(
        self, job: dict[str, Any], gen: dict[str, Any], stats: dict[str, Any], partial: Failure | None = None
    ) -> bool:
        """Images are already saved (save_image). `partial`: fewer than numImages were made."""
        with self.conn.transaction():
            cur = self.conn.execute(
                """
                UPDATE jobs SET status = 'done', finished_at = now(), result = %s, last_error = %s, updated_at = now()
                 WHERE id = %s AND status = 'running' AND locked_by = %s
                """,
                (json.dumps(stats["jobResult"]), partial.last_error if partial else None, job["id"], self.worker_id),
            )
            if cur.rowcount != 1:
                raise LostLock(job["id"])
            self.conn.execute(
                """
                UPDATE generations SET status = 'succeeded', stage = 'done', progress = 100,
                       run_ms = %(run_ms)s, cold_start_ms = %(cold_start_ms)s, gpu_type = %(gpu_type)s, cost_usd = 0,
                       started_at = COALESCE(started_at, now()), completed_at = now(),
                       error_code = %(error_code)s, error_message = %(error_message)s, updated_at = now()
                 WHERE id = %(gid)s
                """,
                {"gid": gen["id"], "run_ms": stats["runMs"], "cold_start_ms": stats["coldStartMs"],
                 "gpu_type": stats["gpuType"], "error_code": partial.code if partial else None,
                 "error_message": partial.message if partial else None},
            )
        return True

    def finish_failure(
        self, job: dict[str, Any], generation_id: Any | None, failure: Failure, retry_delay: timedelta | None
    ) -> str:
        """retry_delay None -> final failure. Returns the new job status."""
        with self.conn.transaction():
            if retry_delay is not None:
                cur = self.conn.execute(
                    """
                    UPDATE jobs SET status = 'waiting', run_after = now() + %s, locked_at = NULL, locked_by = NULL,
                           last_error = %s, updated_at = now()
                     WHERE id = %s AND status = 'running' AND locked_by = %s
                    """,
                    (retry_delay, failure.last_error, job["id"], self.worker_id),
                )
                status = "waiting"
            else:
                cur = self.conn.execute(
                    """
                    UPDATE jobs SET status = 'failed', finished_at = now(), last_error = %s,
                           result = %s, updated_at = now()
                     WHERE id = %s AND status = 'running' AND locked_by = %s
                    """,
                    (failure.last_error, json.dumps({"error": {"code": failure.code, "reason": failure.reason}}),
                     job["id"], self.worker_id),
                )
                status = "failed"
            if cur.rowcount != 1:
                raise LostLock(job["id"])
            if is_uuid(generation_id):  # a malformed id must not roll back the job write with a cast error
                if status == "waiting":
                    self.conn.execute(
                        "UPDATE generations SET status = 'queued', stage = 'queued', progress = 0, updated_at = now() "
                        "WHERE id = %s AND status IN ('queued', 'running')",
                        (generation_id,),
                    )
                else:
                    self.conn.execute(
                        """
                        UPDATE generations SET status = 'failed', error_code = %s, error_message = %s,
                               completed_at = now(), updated_at = now()
                         WHERE id = %s AND status IN ('queued', 'running')
                        """,
                        (failure.code, failure.message, generation_id),
                    )
        return status

    def finish_skipped(self, job: dict[str, Any], why: str) -> None:
        self.conn.execute(
            """
            UPDATE jobs SET status = 'done', finished_at = now(), result = %s, updated_at = now()
             WHERE id = %s AND status = 'running' AND locked_by = %s
            """,
            (json.dumps({"skipped": why}), job["id"], self.worker_id),
        )

    def release(self, job: dict[str, Any], generation_id: Any | None = None) -> None:
        """Give a job back after Ctrl-C mid-run: waiting again, this attempt not counted.

        The subject row is found from the job type (a generate job's payload.generationId, a
        video job's payload.videoId: back to queued, stage queued, progress 0). The
        optional `generation_id` is kept for older callers (the Modal drain) and wins when given."""
        payload = job.get("payload") if isinstance(job.get("payload"), dict) else {}
        with self.conn.transaction():
            self.conn.execute(
                """
                UPDATE jobs SET status = 'waiting', run_after = now(), locked_at = NULL, locked_by = NULL,
                       attempts = GREATEST(0, attempts - 1), updated_at = now()
                 WHERE id = %s AND status = 'running' AND locked_by = %s
                """,
                (job["id"], self.worker_id),
            )
            if job.get("type") in VIDEO_JOB_TYPES:
                vid = payload_uuid(payload, "videoId")
                if vid:
                    self.conn.execute(
                        "UPDATE videos SET status = 'queued', stage = 'queued', progress = 0, updated_at = now() "
                        "WHERE id = %s AND status = 'running'",
                        (vid,),
                    )
                return
            if job.get("type") == "face_compare":
                fid = payload_uuid(payload, "faceCompareId")
                if fid:
                    self.conn.execute(REQUEUE_FACE_COMPARE_SQL, (fid,))
                return
            if generation_id is not None:
                gid = generation_id if is_uuid(generation_id) else None  # a malformed id must not abort the release
            else:
                gid = payload_uuid(payload, "generationId") if job.get("type", "generate") == "generate" else None
            if gid is not None:
                self.conn.execute(
                    "UPDATE generations SET status = 'queued', stage = 'queued', progress = 0, updated_at = now() "
                    "WHERE id = %s AND status = 'running'",
                    (gid,),
                )


class LostLock(Exception):
    """The job is no longer running under this worker (reset or taken elsewhere)."""
