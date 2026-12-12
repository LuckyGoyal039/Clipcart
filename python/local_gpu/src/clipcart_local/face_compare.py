"""The `face_compare` job (the Face match game): how alike are the faces in two photos?

Payload: {"faceCompareId": uuid, "userId": str, "keyA": str, "keyB": str}. The web gives the job the same id as its
face_compares row, and both keys are `u/{userId}/fm/{faceCompareId}/{a|b}.{jpg|png|webp}` (checked again here).

1. Download both photos (a missing one is a final failure; any other storage error is retried).
2. Score them exactly as the bench does (clipcart_bench.scorers): photo A is the reference
   (clipcart_core.job.prepare_reference: its largest usable face, normalized ArcFace embedding), photo B is
   scored against it (clipcart_core.scoring.score_image: its largest face, cosine). No usable face in A or B
   -> done with score NULL and the face flags.
3. One transaction marks the job done and writes the row (status, score, face_a, face_b, finished_at).
4. Both photos are deleted once the row is final (best effort; the sweeper deletes any fm/ file older than 1 h).

A retry re-reads the photos (they are only deleted after a final state). CPU only: the analyze pool runs it with the
face models it already loads for photo checks.
"""

from __future__ import annotations

import json
import re
import time
from collections.abc import Mapping
from typing import Any, Final

from clipcart_core.errors import JobError
from clipcart_core.images import load_reference
from clipcart_core.job import prepare_reference
from clipcart_core.log import get_logger
from clipcart_core.scoring import score_image

from clipcart_local import policy
from clipcart_local.db import FAIL_FACE_COMPARE_SQL, REQUEUE_FACE_COMPARE_SQL, LostLock
from clipcart_local.policy import Failure
from clipcart_local.storage import StorageError, StorageNotFound

JOB_TYPE: Final[str] = "face_compare"
_UID = r"[A-Za-z0-9_-]{8,64}"
_ID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
# The upload keys (apps/web/src/server/storage.ts keys.faceMatch). The sweeper deletes these after 1 h.
KEY_PATTERN: Final[re.Pattern[str]] = re.compile(rf"^u/(?P<user>{_UID})/fm/(?P<id>{_ID})/(?P<side>[ab])\.(jpg|png|webp)$")

log = get_logger(component="clipcart-local-worker")


def parse_payload(payload: Any) -> tuple[dict[str, str] | None, str | None]:
    """-> ({id, userId, keyA, keyB}, None) or (None, why)."""
    if not isinstance(payload, Mapping):
        return None, "payload must be an object"
    fid, uid, ka, kb = (payload.get(k) for k in ("faceCompareId", "userId", "keyA", "keyB"))
    if not isinstance(fid, str) or not re.fullmatch(_ID, fid):
        return None, "faceCompareId must be a lower-case uuid"
    if not isinstance(uid, str) or not re.fullmatch(_UID, uid):
        return None, "userId is malformed"
    for side, key in (("a", ka), ("b", kb)):
        m = KEY_PATTERN.fullmatch(key) if isinstance(key, str) else None
        if m is None or m["user"] != uid or m["id"] != fid or m["side"] != side:
            return None, f"key{side.upper()} is not this user's photo {side}"
    return {"id": fid, "userId": uid, "keyA": ka, "keyB": kb}, None


def invalid_payload_failure(why: str) -> Failure:
    return Failure("VALIDATION_FAILED", "invalid_payload", f"The face compare job is malformed: {why}.", False)


def missing_photo_failure() -> Failure:
    return Failure("VALIDATION_FAILED", "photo_missing", "A photo was not found. Upload both photos again.", False)


def compare_faces(a: bytes, b: bytes, faces: Any) -> tuple[float | None, bool, bool]:
    """(score, face in A, face in B). Score = ArcFace cosine of B's largest face against A's largest usable face, as the
    bench scores an output against its reference; None when either photo has no usable face (or is unreadable)."""
    try:
        ref = prepare_reference(a, faces)
    except JobError:  # no usable face (none, too small, unclear) or not a readable image
        ref = None
    try:
        rgb_b = load_reference(b).rgb  # the same decode (EXIF rotation, size limits) as photo A
    except JobError:
        return None, ref is not None, False
    if ref is None:
        return None, False, bool(faces.detect(rgb_b))
    sc = score_image(rgb_b, [ref.score_emb_norm], faces)
    return (sc.arcface if sc.face_detected else None), True, sc.face_detected


class FaceCompareRepo:
    """All SQL of the face_compare job, on the queue repo's connection."""

    def __init__(self, conn: Any, worker_id: str) -> None:
        self.conn = conn
        self.worker_id = worker_id

    def load(self, compare_id: str) -> dict[str, Any] | None:
        return self.conn.execute("SELECT id, user_id, status FROM face_compares WHERE id = %s", (compare_id,)).fetchone()

    def mark_running(self, compare_id: str) -> None:
        self.conn.execute(
            "UPDATE face_compares SET status = 'running' WHERE id = %s AND status IN ('waiting','running')", (compare_id,)
        )

    def finish(self, job: Mapping[str, Any], compare_id: str, score: float | None, face_a: bool, face_b: bool,
               result: dict[str, Any]) -> bool:
        """Job done and row done in one transaction (guarded by locked_by: a job that lost its lock writes nothing)."""
        with self.conn.transaction():
            cur = self.conn.execute(
                """
                UPDATE jobs SET status = 'done', finished_at = now(), result = %s, last_error = NULL, updated_at = now()
                 WHERE id = %s AND status = 'running' AND locked_by = %s
                """,
                (json.dumps(result), job["id"], self.worker_id),
            )
            if cur.rowcount != 1:
                raise LostLock(job["id"])
            self.conn.execute(
                """
                UPDATE face_compares SET status = 'done', score = %s, face_a = %s, face_b = %s, error = NULL,
                       finished_at = now()
                 WHERE id = %s
                """,
                (score, face_a, face_b, compare_id),
            )
        return True

    def mark_failed(self, compare_id: str, code: str) -> None:
        self.conn.execute(FAIL_FACE_COMPARE_SQL, (code, compare_id))

    def mark_waiting(self, compare_id: str) -> None:
        self.conn.execute(REQUEUE_FACE_COMPARE_SQL, (compare_id,))


def _face_repo(rt: Any) -> Any:
    """FaceCompareRepo on the queue repo's connection (the cloud repo wraps finish with its ledger)."""
    make = getattr(rt.repo, "face_repo", None)
    return make() if callable(make) else FaceCompareRepo(rt.repo.conn, rt.repo.worker_id)


def _delete_photos(rt: Any, p: Mapping[str, str], jlog: Any) -> None:
    for key in (p["keyA"], p["keyB"]):
        try:
            rt.storage.delete(key)
        except Exception as exc:  # noqa: BLE001 - the sweeper deletes fm/ files older than 1 h
            jlog.warning("face_photo_delete_failed", error=type(exc).__name__)


def fail(rt: Any, job: dict[str, Any], failure: Failure, jlog: Any) -> Any:
    """run_loop's crash path (worker.FAILERS): fail or retry the job, and move its row with it."""
    from clipcart_local.worker import _fail  # lazy: worker imports this module

    res = _fail(rt, job, None, failure, jlog)
    p, _ = parse_payload(job.get("payload"))
    if p is not None:
        try:
            repo = _face_repo(rt)
            if res.status == "failed":
                repo.mark_failed(p["id"], failure.code)
            elif res.status == "waiting":
                repo.mark_waiting(p["id"])
        except Exception as exc:  # noqa: BLE001
            jlog.warning("face_compare_row_write_failed", error=type(exc).__name__)
    return res


def process_face_compare(rt: Any, job: dict[str, Any]) -> Any:
    """Run one claimed face_compare job to a final DB state. LostLock and KeyboardInterrupt propagate."""
    from clipcart_local.worker import JobResult, _fail  # lazy: worker imports this module

    started = time.perf_counter()
    p, err = parse_payload(job.get("payload"))
    jlog = log.bind(jobId=str(job["id"]), jobType=JOB_TYPE, requestId=job.get("request_id") or str(job["id"]),
                    attempt=int(job.get("attempts") or 0))
    if p is None:
        return _fail(rt, job, None, invalid_payload_failure(str(err)), jlog)
    jlog = jlog.bind(faceCompareId=p["id"], userId=p["userId"])
    repo = _face_repo(rt)

    def fail(failure: Failure) -> Any:
        res = _fail(rt, job, None, failure, jlog)
        try:
            if res.status == "failed":
                repo.mark_failed(p["id"], failure.code)
                _delete_photos(rt, p, jlog)
            elif res.status == "waiting":
                repo.mark_waiting(p["id"])
        except Exception as exc:  # noqa: BLE001 - the job is already final or waiting; never mask that
            jlog.warning("face_compare_row_write_failed", error=type(exc).__name__)
        return res

    try:
        row = repo.load(p["id"])
        if row is None or str(row["user_id"]) != p["userId"] or row["status"] in ("done", "failed"):
            why = "face_compare_deleted" if row is None or str(row["user_id"]) != p["userId"] else f"face_compare_{row['status']}"
            rt.repo.finish_skipped(job, why)
            _delete_photos(rt, p, jlog)
            jlog.info("job_skipped", why=why)
            return JobResult("skipped")
        repo.mark_running(p["id"])
        jlog.info("job_claimed")
        try:
            a = rt.storage.get(p["keyA"])
            b = rt.storage.get(p["keyB"])
        except StorageError as exc:
            if isinstance(exc, StorageNotFound) or str(exc) in ("NoSuchKey", "NotFound", "404"):
                return fail(missing_photo_failure())
            jlog.warning("face_photo_download_failed", error=str(exc))
            return fail(policy.storage_failure("face_photo_download_failed"))
        score, face_a, face_b = compare_faces(a, b, rt.faces)
        duration_ms = int((time.perf_counter() - started) * 1000)
        result = {"score": score, "faceA": face_a, "faceB": face_b, "durationMs": duration_ms}
        repo.finish(job, p["id"], score, face_a, face_b, result)
        _delete_photos(rt, p, jlog)
        rt.stats["succeeded"] += 1
        jlog.info("job_succeeded", faceA=face_a, faceB=face_b, scored=score is not None, durationMs=duration_ms)
        return JobResult("succeeded")
    except (LostLock, KeyboardInterrupt):
        raise
    except Exception as exc:  # noqa: BLE001 - a bug must not leave the row `running`
        jlog.error("face_compare_error", error=type(exc).__name__, exc_info=True)
        return fail(policy.worker_failure())
