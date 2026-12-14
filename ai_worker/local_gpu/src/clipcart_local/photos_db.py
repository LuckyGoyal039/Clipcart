"""Postgres access for the analyze_photos job (psycopg 3, autocommit, no prepared statements).

Rules shared with the web app (apps/web/src/server/photo-analysis.ts):
  - one advisory lock per character, `pg_advisory_xact_lock(hashtext('analyze:' || characterId))`,
    taken by the web enqueue, by `enqueue_followup` and by `finalize`;
  - at most one WAITING analyze job per character (reused, never duplicated).

Facts (embedding, bbox, pose, sharpness, ...) are written once per photo; `finalize` re-decides the
whole set from the stored facts in ONE transaction that also marks the job done (guarded by
locked_by, so a job that lost its lock writes nothing).
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any

import numpy as np

from clipcart_core.photo_analysis import ANALYZER_VERSION, PhotoFacts
from clipcart_core.photo_set import PhotoIn, SetDecision, decide

from clipcart_local.db import RESET_ANALYZING_SQL, LostLock

LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('analyze:' || %s::text))"
LOCK_CHARACTER_SQL = "SELECT id FROM characters WHERE id = %s FOR UPDATE"
EMB_DIMS = 512


# --------------------------------------------------------------------------- pgvector text codec
def to_vec(v: np.ndarray | None) -> str | None:
    """Normalized float[512] -> pgvector text '[...]'. Refuses anything that would break scoring later."""
    if v is None:
        return None
    a = np.asarray(v, dtype=np.float64).reshape(-1)
    if a.size != EMB_DIMS:
        raise ValueError(f"embedding must have {EMB_DIMS} dims, got {a.size}")
    if not np.isfinite(a).all():
        raise ValueError("embedding is not finite")
    n = float(np.linalg.norm(a))
    if abs(n - 1.0) > 1e-3:
        raise ValueError(f"embedding must be L2-normalized (norm {n:.4f})")
    return "[" + ",".join(f"{float(x):.8g}" for x in a.astype(np.float32)) + "]"


def from_vec(text: str | None) -> np.ndarray | None:
    if text is None:
        return None
    s = str(text).strip()
    if not (s.startswith("[") and s.endswith("]")):
        raise ValueError("not a pgvector text value")
    body = s[1:-1].strip()
    a = np.array([float(x) for x in body.split(",")] if body else [], dtype=np.float32)
    if a.size != EMB_DIMS or not np.isfinite(a).all():
        raise ValueError(f"stored embedding is not a finite float[{EMB_DIMS}]")
    return a


# --------------------------------------------------------------------------- pure row helpers
def has_facts(analysis: Mapping[str, Any] | None, has_embedding: bool, version: str = ANALYZER_VERSION) -> bool:
    """Facts of the current analyzer version are stored (an embedding, or a quality reject)."""
    if not isinstance(analysis, Mapping) or analysis.get("v") != version:
        return False
    return bool(analysis.get("qualityReject")) or bool(has_embedding)


def row_to_photo_in(row: Mapping[str, Any]) -> PhotoIn:
    a = row.get("analysis") or {}
    return PhotoIn(
        id=str(row["id"]),
        created_at=row["created_at"],
        sha256=row.get("sha256"),
        embedding=from_vec(row.get("embedding")),
        quality_reject=a.get("qualityReject"),
        role=row.get("role") or "unassigned",
        det_score=a.get("detScore"),
        face_short_side=a.get("faceShortSide"),
        sharpness=a.get("sharpness"),
        face_pose=row.get("face_pose"),
    )


def facts_columns(facts: PhotoFacts, thumb_key: str | None) -> dict[str, Any]:
    analysis = facts.analysis_json()
    if thumb_key:
        analysis["thumbKey"] = thumb_key
    return {
        "sha256": facts.sha256 or None,
        "width": facts.width,
        "height": facts.height,
        "face_count": facts.face_count,
        "face_bbox": json.dumps(facts.face_bbox) if facts.face_bbox is not None else None,
        "face_pose": json.dumps(facts.face_pose) if facts.face_pose is not None else None,
        "embedding": to_vec(facts.embedding),
        "quality": facts.prelim_quality,
        "analysis": json.dumps(analysis),
    }


def job_result(decision: SetDecision, analyzed: int, duration_ms: int, deferred: int = 0) -> dict[str, Any]:
    out = {"analyzed": int(analyzed), **decision.summary(), "durationMs": int(duration_ms)}
    if deferred:
        out["deferred"] = int(deferred)
    return out


class PhotoRepo:
    """All SQL of the analyze job. Built per job from the queue repo's connection."""

    def __init__(self, conn: Any, worker_id: str) -> None:
        self.conn = conn
        self.worker_id = worker_id

    def load_character(self, character_id: str) -> dict[str, Any] | None:
        return self.conn.execute("SELECT id, user_id FROM characters WHERE id = %s", (character_id,)).fetchone()

    def mark_analyzing(self, character_id: str, photo_ids: Sequence[str], version: str = ANALYZER_VERSION) -> list[dict[str, Any]]:
        """The photos this job owns: uploaded/analyzing ones, the listed ones, and any whose facts are
        from another analyzer version. All set to `analyzing` in one UPDATE."""
        rows = self.conn.execute(
            """
            UPDATE character_photos SET status = 'analyzing', updated_at = now()
             WHERE character_id = %(cid)s AND status <> 'pending_upload'
               AND (status IN ('uploaded', 'analyzing')
                    OR id = ANY(%(ids)s::uuid[])
                    OR COALESCE(analysis->>'v', '') <> %(v)s)
            RETURNING id, storage_key, created_at, analysis, (arcface_embedding IS NOT NULL) AS has_embedding
            """,
            {"cid": character_id, "ids": list(photo_ids), "v": version},
        ).fetchall()
        return sorted(rows, key=lambda r: (r["created_at"], str(r["id"])))

    def write_facts(self, character_id: str, photo_id: Any, facts: PhotoFacts, thumb_key: str | None) -> bool:
        """False when the photo was deleted meanwhile (nothing to write)."""
        cur = self.conn.execute(
            """
            UPDATE character_photos SET sha256 = %(sha256)s, width = %(width)s, height = %(height)s,
                   face_count = %(face_count)s, face_bbox = %(face_bbox)s::jsonb, face_pose = %(face_pose)s::jsonb,
                   arcface_embedding = %(embedding)s::vector, quality = %(quality)s, analysis = %(analysis)s::jsonb,
                   updated_at = now()
             WHERE id = %(id)s AND character_id = %(cid)s AND status <> 'pending_upload'
            """,
            {**facts_columns(facts, thumb_key), "id": photo_id, "cid": character_id},
        )
        return cur.rowcount == 1

    def finalize(self, job: Mapping[str, Any], character_id: str, analyzed: int, duration_ms: int,
                 deferred: int = 0) -> dict[str, Any]:
        """Re-decide the whole set from stored facts and mark the job done, in one transaction."""
        with self.conn.transaction():
            self.conn.execute(LOCK_SQL, (character_id,))
            # Lock the character before its photos: deleting a character (or its user) locks the
            # character row first and then cascades to the photos, so the same order avoids a deadlock.
            self.conn.execute(LOCK_CHARACTER_SQL, (character_id,))
            rows = self.conn.execute(
                """
                SELECT id, created_at, sha256, role, status, face_pose, analysis,
                       (arcface_embedding IS NOT NULL) AS has_embedding, arcface_embedding::text AS embedding
                  FROM character_photos
                 WHERE character_id = %s AND status <> 'pending_upload'
                 ORDER BY created_at, id
                   FOR UPDATE
                """,
                (character_id,),
            ).fetchall()
            ready = [r for r in rows if has_facts(r["analysis"], r["has_embedding"])]
            decision = decide(str(character_id), [row_to_photo_in(r) for r in ready])
            for pid, o in decision.photos.items():
                self.conn.execute(
                    """
                    UPDATE character_photos SET status = %(status)s, reject_reason = %(reason)s, role = %(role)s,
                           quality = %(quality)s, analyzed_at = now(),
                           analysis = (COALESCE(analysis, '{}'::jsonb) - 'error')
                                      || jsonb_build_object('consistency', %(consistency)s::float8),
                           updated_at = now()
                     WHERE id = %(id)s AND character_id = %(cid)s
                    """,
                    {"status": o.status, "reason": o.reject_reason, "role": o.role, "quality": o.quality,
                     "consistency": o.consistency, "id": pid, "cid": character_id},
                )
            self.conn.execute(
                "UPDATE characters SET arcface_ref = %s::vector, updated_at = now() WHERE id = %s",
                (to_vec(decision.arcface_ref), character_id),
            )
            result = job_result(decision, analyzed, duration_ms, deferred)
            cur = self.conn.execute(
                """
                UPDATE jobs SET status = 'done', finished_at = now(), result = %s, last_error = NULL, updated_at = now()
                 WHERE id = %s AND status = 'running' AND locked_by = %s
                """,
                (json.dumps(result), job["id"], self.worker_id),
            )
            if cur.rowcount != 1:
                raise LostLock(job["id"])  # rolls the whole decision back
        return result

    def enqueue_followup(self, character_id: str, request_id: str | None = None) -> Any:
        """Queue the rest of an over-deadline job, reusing a waiting job for the character (rule A3)."""
        with self.conn.transaction():
            self.conn.execute(LOCK_SQL, (character_id,))
            row = self.conn.execute(
                """
                SELECT id FROM jobs WHERE type = 'analyze_photos' AND status = 'waiting'
                   AND payload->>'characterId' = %s ORDER BY created_at LIMIT 1
                """,
                (str(character_id),),
            ).fetchone()
            if row is not None:
                self.conn.execute("UPDATE jobs SET run_after = now(), updated_at = now() WHERE id = %s", (row["id"],))
                return row["id"]
            return self.conn.execute(
                "INSERT INTO jobs (type, payload, request_id) VALUES ('analyze_photos', %s::jsonb, %s) RETURNING id",
                (json.dumps({"characterId": str(character_id), "reason": "followup"}), request_id),
            ).fetchone()["id"]

    def reset_analyzing(self, character_id: str, code: str) -> int:
        """After a FINAL failure: photos still `analyzing` go back to `uploaded` with the error code,
        so the UI shows "check failed, retry" instead of spinning forever."""
        cur = self.conn.execute(RESET_ANALYZING_SQL, (code, str(character_id)))
        return cur.rowcount
