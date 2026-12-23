"""Postgres access for generate_video jobs (the `videos` table). Built per job from the main repo's
connection, so it reconnects together with it.

Every write that finishes a job is guarded by `locked_by = <this worker>`, and every write to a video
by its status, so a job that was reset, a video that was canceled, or a row that was deleted (a
character delete cascades the video but leaves the job) is never overwritten: those raise LostLock.
"""

from __future__ import annotations

import json
from datetime import timedelta
from typing import Any

from clipcart_local.db import LostLock
from clipcart_local.policy import Failure

LOAD_VIDEO_SQL = """
SELECT id, user_id, character_id, source_kind, source_generation_id, source_image_id, source_photo_id,
       source_storage_key, prompt, duration_s, motion, aspect, seed, settings, status, kind, voice
  FROM videos WHERE id = %s
"""

# Refreshes the job lock (a heartbeat) and proves the video still exists and is still ours to finish.
# Why the EXISTS: a character delete cascades the videos row but leaves the jobs row (the claim happened
# while the video was still `queued`, so it passed CHARACTER_BUSY). A jobs-only guard would pass and the
# worker would upload into a deleted character's prefix.
TOUCH_SQL = """
UPDATE jobs SET locked_at = now(), updated_at = now()
 WHERE id = %(job)s AND status = 'running' AND locked_by = %(worker)s
   AND EXISTS (SELECT 1 FROM videos WHERE id = %(vid)s AND status = 'running')
"""

FINISH_JOB_SQL = """
UPDATE jobs SET status = 'done', finished_at = now(), result = %s, last_error = NULL, updated_at = now()
 WHERE id = %s AND status = 'running' AND locked_by = %s
"""

FINISH_VIDEO_SQL = """
UPDATE videos SET status = 'succeeded', stage = 'done', progress = 100,
       storage_key = %(storage_key)s, poster_key = %(poster_key)s, thumb_key = %(thumb_key)s,
       width = %(width)s, height = %(height)s, fps = %(fps)s, frame_count = %(frames)s,
       duration_ms = %(duration_ms)s, size_bytes = %(size_bytes)s, run_ms = %(run_ms)s,
       engine = %(engine)s, gpu_type = %(gpu_type)s,
       started_at = COALESCE(started_at, now()), completed_at = now(),
       error_code = NULL, error_message = NULL, updated_at = now()
 WHERE id = %(vid)s AND status = 'running'
"""


# A talking video's finish: the V2 columns plus the audio length, the voice engine and the final duration.
FINISH_TALKING_SQL = FINISH_VIDEO_SQL.replace(
    "engine = %(engine)s, gpu_type = %(gpu_type)s,",
    "engine = %(engine)s, gpu_type = %(gpu_type)s,\n"
    "       audio_duration_ms = %(audio_duration_ms)s, tts_engine = %(tts_engine)s, duration_s = %(duration_s)s,",
)
if FINISH_TALKING_SQL == FINISH_VIDEO_SQL:  # a V2 edit to FINISH_VIDEO_SQL must not drop the talking columns silently
    raise RuntimeError("videos_db: FINISH_TALKING_SQL replace found nothing")
# A story's finish: the talking columns plus the final coherency report (videos.coherency, migration 0020; a json
# string cast to jsonb, numbers and fixed words only).
FINISH_STORY_SQL = FINISH_TALKING_SQL.replace(
    "duration_s = %(duration_s)s,",
    "duration_s = %(duration_s)s,\n       coherency = %(coherency)s::jsonb,",
)
if FINISH_STORY_SQL == FINISH_TALKING_SQL:  # same guard: never drop the coherency column silently
    raise RuntimeError("videos_db: FINISH_STORY_SQL replace found nothing")
# The live coherency report of a running story, rewritten after every scene (best effort, like write_progress).
WRITE_COHERENCY_SQL = "UPDATE videos SET coherency = %s::jsonb, updated_at = now() WHERE id = %s AND status = 'running'"
# V3 end frames: settings.end holds ids only. The live row gives the storage key, scoped to the video's owner and
# character (a tampered settings.end can never point the worker at another user's or character's image).
END_IMAGE_SQL = """
SELECT gi.storage_key FROM generation_images gi JOIN generations g ON g.id = gi.generation_id
 WHERE gi.id = %(id)s AND g.user_id = %(user)s AND g.character_id = %(char)s
"""

# Story videos (generate_story): the scene list is read on its own, so animate and talking jobs keep working on a DB
# without the `scenes` column (0017). Scene images are looked up by id, scoped to the video's owner and to
# generations made with a character (the same rule as the web's POST); the storage key comes from the live row.
LOAD_SCENES_SQL = "SELECT scenes FROM videos WHERE id = %s"

SCENE_IMAGES_SQL = """
SELECT gi.id::text AS id, gi.storage_key FROM generation_images gi JOIN generations g ON g.id = gi.generation_id
 WHERE gi.id = ANY(%(ids)s::uuid[]) AND g.user_id = %(user)s AND g.character_id IS NOT NULL
"""

END_PHOTO_SQL = """
SELECT p.storage_key FROM character_photos p JOIN characters c ON c.id = p.character_id
 WHERE p.id = %(id)s AND c.user_id = %(user)s AND p.character_id = %(char)s
"""


class VideoRepo:
    def __init__(self, conn: Any, worker_id: str) -> None:
        self.conn = conn
        self.worker_id = worker_id

    def load_video(self, video_id: str) -> dict[str, Any] | None:
        return self.conn.execute(LOAD_VIDEO_SQL, (video_id,)).fetchone()

    def load_end_source(self, video: dict[str, Any], ref: Any) -> str | None:
        """The end frame's storage key, or None when its row is gone (or not this user's / character's)."""
        sql, ident = (END_IMAGE_SQL, ref.image_id) if ref.kind == "generation_image" else (END_PHOTO_SQL, ref.photo_id)
        row = self.conn.execute(sql, {"id": ident, "user": video["user_id"], "char": video["character_id"]}).fetchone()
        return row["storage_key"] if row else None

    def load_scenes(self, video_id: str) -> Any:
        """videos.scenes of a story (a list of {generationId, imageId, motion, camera, seq, join, place}), or None."""
        row = self.conn.execute(LOAD_SCENES_SQL, (video_id,)).fetchone()
        return row["scenes"] if row else None

    def load_scene_sources(self, video: dict[str, Any], image_ids: list[str]) -> dict[str, str]:
        """{image id (lower case): storage key} of the scene images that still exist and are this user's."""
        rows = self.conn.execute(SCENE_IMAGES_SQL, {"ids": list(image_ids), "user": video["user_id"]}).fetchall()
        return {str(r["id"]).lower(): r["storage_key"] for r in rows}

    def mark_started(self, video_id: Any, stage: str, progress: int, engine: str, gpu_type: str) -> None:
        self.conn.execute(
            """
            UPDATE videos SET status = 'running', stage = %s, progress = %s, engine = %s, gpu_type = %s,
                   started_at = COALESCE(started_at, now()),
                   queue_ms = COALESCE(queue_ms, GREATEST(0, (EXTRACT(EPOCH FROM (now() - created_at)) * 1000)::int)),
                   error_code = NULL, error_message = NULL, updated_at = now()
             WHERE id = %s AND status IN ('queued', 'running')
            """,
            (stage, progress, engine, gpu_type, video_id),
        )

    def write_progress(self, video_id: Any, stage: str, progress: int) -> None:
        self.conn.execute(
            "UPDATE videos SET stage = %s, progress = %s, updated_at = now() WHERE id = %s AND status = 'running'",
            (stage, progress, video_id),
        )

    def write_coherency(self, video_id: Any, doc: dict[str, Any]) -> None:
        """A story's live coherency report (the scenes done so far, no score yet). Guarded by status = running."""
        self.conn.execute(WRITE_COHERENCY_SQL, (json.dumps(doc), video_id))

    def touch(self, job: dict[str, Any], video_id: Any) -> None:
        cur = self.conn.execute(TOUCH_SQL, {"job": job["id"], "worker": self.worker_id, "vid": video_id})
        if cur.rowcount != 1:
            raise LostLock(job["id"])

    def finish_success(self, job: dict[str, Any], video_id: Any, stats: dict[str, Any],
                       sql: str = FINISH_VIDEO_SQL) -> None:
        """One transaction: job -> done, video -> succeeded. Either update hitting 0 rows (or a foreign key
        violation) raises LostLock, which rolls back both. Talking videos pass FINISH_TALKING_SQL."""
        import psycopg

        try:
            with self.conn.transaction():
                cur = self.conn.execute(FINISH_JOB_SQL, (json.dumps(stats["jobResult"]), job["id"], self.worker_id))
                if cur.rowcount != 1:
                    raise LostLock(job["id"])
                cur = self.conn.execute(sql, {"vid": video_id, **stats["video"]})
                if cur.rowcount != 1:
                    raise LostLock(job["id"])
        except psycopg.errors.ForeignKeyViolation:
            raise LostLock(job["id"]) from None

    def finish_failure(self, job: dict[str, Any], video_id: Any | None, failure: Failure,
                       retry_delay: timedelta | None) -> str:
        """retry_delay None -> final failure. Returns the new job status (a mirror of PgRepo.finish_failure)."""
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
            if video_id is not None:
                if status == "waiting":
                    self.conn.execute(
                        "UPDATE videos SET status = 'queued', stage = 'queued', progress = 0, updated_at = now() "
                        "WHERE id = %s AND status IN ('queued', 'running')",
                        (video_id,),
                    )
                else:
                    self.conn.execute(
                        """
                        UPDATE videos SET status = 'failed', error_code = %s, error_message = %s,
                               completed_at = now(), updated_at = now()
                         WHERE id = %s AND status IN ('queued', 'running')
                        """,
                        (failure.code, failure.message, video_id),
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
