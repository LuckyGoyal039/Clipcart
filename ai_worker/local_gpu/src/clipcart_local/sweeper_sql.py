"""SQL for the laptop sweeper (clipcart_local.sweeper). Strings only, so tests can compare them.

Ownership of each cleanup (who does what, so two cleaners never fight):
- Modal's 30-minute sweep: `modal:` jobs stuck in running, plus the overdue rule (all generate jobs).
- The laptop worker at startup (PgRepo.reset_stale): this host's own stuck jobs.
- This sweeper: stuck `generate` jobs of any dead non-Modal worker, the same overdue rule (the text is a
  verbatim copy of Modal's, so running both is harmless), old pending uploads, old heartbeat rows, and
  stored files whose rows are gone.
- Stuck video jobs (`generate_video`, `generate_talking`) of any dead non-Modal worker (stuck_videos, the same rule as `stuck`). reset_stale
  runs only at startup and only on jobs locked over 10 minutes ago, so a crash plus a quick restart would
  otherwise leave the video `running` forever. Overdue video jobs are NOT failed here: the web app's lazy
  expiry (expireOverdueVideosForUser) does that on every video list, detail and create.
- Other job types (analyze_photos, train_lora) are never touched here. Modal never touches video jobs.
"""

from __future__ import annotations

# ------------------------------------------------------------------ overdue (verbatim copy of Modal's rule)
# Source: ai_worker/worker/src/clipcart_worker/cloud/queue_sql.py. test_sweeper_contract.py asserts the text,
# the code, reason, message and the 30 minutes are identical.
QUEUE_TIMEOUT_MIN = 30
QUEUE_TIMEOUT_CODE = "TIMEOUT"
QUEUE_TIMEOUT_REASON = "queue_timeout"
QUEUE_TIMEOUT_MESSAGE = "No GPU worker picked this up within 30 minutes. Try again."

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

# ------------------------------------------------------------------ stuck jobs (same writes as PgRepo.reset_stale)
WORKER_LOST_ERROR = "WORKER_CRASHED/worker_lost: the worker stopped while running this job."
WORKER_LOST_MESSAGE = "The worker stopped while running this job."

# The SET list of PgRepo.reset_stale, unchanged.
_RESET_SET = """
    status = CASE WHEN attempts < max_attempts THEN 'waiting' ELSE 'failed' END,
    run_after = now(),
    locked_at = NULL, locked_by = NULL,
    last_error = 'WORKER_CRASHED/worker_lost: the worker stopped while running this job.',
    finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END,
    updated_at = now()
"""

STUCK_MIN = 10  # no lock refresh and no progress for this long
STUCK_CEILING_MIN = 90  # a job locked this long with no progress is reset even when its worker still beats
HEARTBEAT_FRESH_S = 120
STUCK_LIMIT = 50

# A generate job is stuck when it has been running for 10+ minutes with no progress for 10+ minutes AND its
# worker is gone (no fresh heartbeat for that exact locked_by), or it has hit the 90-minute ceiling.
# A job that is still making progress (generations.updated_at) is never reset. Modal's jobs and this
# process's own jobs are never touched.
STUCK_SQL = f"""
WITH s AS (
    SELECT j.id FROM jobs j
      LEFT JOIN generations g ON g.id::text = j.payload->>'generationId'
      LEFT JOIN worker_heartbeats h ON h.worker_id = j.locked_by
     WHERE j.status = 'running' AND j.type = 'generate'
       AND j.locked_by NOT LIKE 'modal:%%' AND j.locked_by <> %(me)s
       AND j.locked_at < now() - interval '{STUCK_MIN} minutes'
       AND COALESCE(g.updated_at, j.locked_at) < now() - interval '{STUCK_MIN} minutes'
       AND (h.worker_id IS NULL OR h.state = 'stopped'
            OR h.last_seen_at < now() - interval '{HEARTBEAT_FRESH_S} seconds'
            OR j.locked_at < now() - interval '{STUCK_CEILING_MIN} minutes')
     ORDER BY j.locked_at
     LIMIT {STUCK_LIMIT}
     FOR UPDATE OF j SKIP LOCKED
)
UPDATE jobs j SET {_RESET_SET}
  FROM s
 WHERE j.id = s.id
RETURNING j.id, j.status, j.payload
"""

# When worker_heartbeats does not exist yet (migration not applied): only the ceiling decides.
STUCK_SQL_NO_HB = f"""
WITH s AS (
    SELECT j.id FROM jobs j
      LEFT JOIN generations g ON g.id::text = j.payload->>'generationId'
     WHERE j.status = 'running' AND j.type = 'generate'
       AND j.locked_by NOT LIKE 'modal:%%' AND j.locked_by <> %(me)s
       AND j.locked_at < now() - interval '{STUCK_CEILING_MIN} minutes'
       AND COALESCE(g.updated_at, j.locked_at) < now() - interval '{STUCK_MIN} minutes'
     ORDER BY j.locked_at
     LIMIT {STUCK_LIMIT}
     FOR UPDATE OF j SKIP LOCKED
)
UPDATE jobs j SET {_RESET_SET}
  FROM s
 WHERE j.id = s.id
RETURNING j.id, j.status, j.payload
"""

# The same rule for video jobs (generate_video, V4's generate_talking and story mode's generate_story): progress is
# videos.updated_at. On a DB without the videos table this step fails inside its own try (sweep_step_failed) and the other steps still run.
_VIDEO_JOB_TYPES_SQL = "('generate_video','generate_talking','generate_story')"  # == clipcart_local.db.VIDEO_JOB_TYPES


def _video_variant(image_sql: str) -> str:
    out = image_sql
    for old, new in (("LEFT JOIN generations g ON g.id::text = j.payload->>'generationId'",
                      "LEFT JOIN videos v ON v.id::text = j.payload->>'videoId'"),
                     ("j.type = 'generate'", f"j.type IN {_VIDEO_JOB_TYPES_SQL}"),
                     ("COALESCE(g.updated_at", "COALESCE(v.updated_at")):
        # A V2 edit to STUCK_SQL must not make a replace silently do nothing (the video sweep would then
        # reset generate jobs or never match): fail at import instead (a raise, so `python -O` keeps it).
        if out.count(old) != 1:
            raise RuntimeError(f"sweeper_sql: {old!r} not found exactly once in the image SQL")
        out = out.replace(old, new)
    return out


STUCK_VIDEO_SQL = _video_variant(STUCK_SQL)
STUCK_VIDEO_SQL_NO_HB = _video_variant(STUCK_SQL_NO_HB)

# The generation writes of PgRepo.reset_stale, unchanged.
REQUEUE_GENERATION_SQL = (
    "UPDATE generations SET status='queued', stage='queued', progress=0, updated_at=now() "
    "WHERE id=%s AND status IN ('queued','running')"
)
FAIL_GENERATION_SQL = (
    "UPDATE generations SET status='failed', error_code='WORKER_CRASHED', "
    "error_message='The worker stopped while running this job.', completed_at=now(), updated_at=now() "
    "WHERE id=%s AND status IN ('queued','running')"
)

# The video writes of PgRepo.reset_stale (generate_video jobs), the same values as for generations, on `videos`.
# Defined in db.py: Modal's light image imports clipcart_local.db and must not pull in this module.
from clipcart_local.db import FAIL_VIDEO_SQL, REQUEUE_VIDEO_SQL  # noqa: E402,F401

# ------------------------------------------------------------------ pending uploads
PENDING_UPLOAD_LIMIT = 200
PENDING_UPLOADS_SQL = f"""
SELECT id, storage_key FROM character_photos
 WHERE status = 'pending_upload' AND created_at < now() - interval '1 day'
 ORDER BY created_at
 LIMIT {PENDING_UPLOAD_LIMIT}
 FOR UPDATE SKIP LOCKED
"""
DELETE_PENDING_UPLOAD_SQL = "DELETE FROM character_photos WHERE id = %s AND status = 'pending_upload'"

# ------------------------------------------------------------------ heartbeats
HEARTBEATS_TABLE_SQL = "SELECT to_regclass('worker_heartbeats') AS r"
PRUNE_HEARTBEATS_SQL = "DELETE FROM worker_heartbeats WHERE last_seen_at < now() - interval '7 days'"

# ------------------------------------------------------------------ orphans
USER_COUNT_SQL = 'SELECT count(*)::int AS n FROM "user"'
USERS_EXIST_SQL = 'SELECT id FROM "user" WHERE id = ANY(%s)'
PHOTOS_EXIST_SQL = "SELECT id::text AS id, character_id::text AS char FROM character_photos WHERE id = ANY(%s::uuid[])"
GENERATIONS_EXIST_SQL = "SELECT id::text AS id, character_id::text AS char FROM generations WHERE id = ANY(%s::uuid[])"
VIDEOS_EXIST_SQL = "SELECT id::text AS id, character_id::text AS char FROM videos WHERE id = ANY(%s::uuid[])"
# A script video's scene parts are only worth keeping while its job can still resume from them.
ACTIVE_VIDEOS_SQL = ("SELECT id::text AS id FROM videos WHERE id = ANY(%s::uuid[]) "
                     "AND status IN ('queued','running')")
