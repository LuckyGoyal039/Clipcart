"""Postgres access for generate_talking jobs: V2's VideoRepo plus the talking columns (kind, voice,
audio_duration_ms, tts_engine) that the talking migration adds (V4 phase B).

The SQL is derived from V2's strings by replaces that must each hit exactly once, so a V2 edit to
LOAD_VIDEO_SQL or FINISH_VIDEO_SQL fails at import instead of silently dropping a column.

TODO(R-gate): after the V2 freeze gate, LOAD_VIDEO_SQL itself reads `kind, voice` (the generate_video kind
guard needs it) and VideoRepo.finish_success takes the finish SQL as an argument; this subclass then shrinks
to nothing. Until the migration is applied this module must not run against a real DB (it is not registered
as a handler yet).
"""

from __future__ import annotations

import json
from typing import Any

from clipcart_local.db import LostLock
from clipcart_local.videos_db import FINISH_JOB_SQL, FINISH_VIDEO_SQL, LOAD_VIDEO_SQL, VideoRepo


def _replace_once(sql: str, old: str, new: str) -> str:
    if sql.count(old) != 1:
        raise RuntimeError(f"talking_db: {old!r} not found exactly once in the V2 SQL")
    return sql.replace(old, new)


LOAD_TALKING_SQL = _replace_once(LOAD_VIDEO_SQL, "seed, settings, status", "seed, settings, status, kind, voice")

FINISH_TALKING_SQL = _replace_once(
    FINISH_VIDEO_SQL,
    "engine = %(engine)s, gpu_type = %(gpu_type)s,",
    "engine = %(engine)s, gpu_type = %(gpu_type)s,\n"
    "       audio_duration_ms = %(audio_duration_ms)s, tts_engine = %(tts_engine)s, duration_s = %(duration_s)s,",
)


class TalkingRepo(VideoRepo):
    def load_video(self, video_id: str) -> dict[str, Any] | None:
        return self.conn.execute(LOAD_TALKING_SQL, (video_id,)).fetchone()

    def finish_success(self, job: dict[str, Any], video_id: Any, stats: dict[str, Any]) -> None:
        """VideoRepo.finish_success with FINISH_TALKING_SQL: one transaction, LostLock on 0 rows or an FK
        violation (both updates roll back)."""
        import psycopg

        try:
            with self.conn.transaction():
                cur = self.conn.execute(FINISH_JOB_SQL, (json.dumps(stats["jobResult"]), job["id"], self.worker_id))
                if cur.rowcount != 1:
                    raise LostLock(job["id"])
                cur = self.conn.execute(FINISH_TALKING_SQL, {"vid": video_id, **stats["video"]})
                if cur.rowcount != 1:
                    raise LostLock(job["id"])
        except psycopg.errors.ForeignKeyViolation:
            raise LostLock(job["id"]) from None
