"""The `analyze_photos` job: check a character's photos on the CPU and re-decide the whole set.

Payload: {"characterId": uuid, "reason": "upload"|"delete"|"reanalyze"|"backfill"|"followup", "photoIds"?: [uuid]}.

1. The photos this job owns (uploaded/analyzing, listed, or analysed by another analyzer version)
   are marked `analyzing`.
2. Only photos WITHOUT current-version facts are downloaded and analysed (clipcart_core.photo_analysis),
   with a 256 px WebP thumbnail next to the photo. A delete or re-check of already-analysed photos
   is therefore finalize-only: zero downloads.
3. finalize: one transaction re-decides the set (clipcart_core.photo_set) and marks the job done.

Failures: a missing object is a fact (`unreadable`); any other storage error is a retryable
STORAGE_ERROR (facts already written are kept, so a retry only redoes the rest). On a FINAL
failure the photos still `analyzing` go back to `uploaded` with `analysis.error`.
A soft deadline (240 s) finalizes what is done and queues a follow-up job for the rest.
"""

from __future__ import annotations

import io
import re
import time
from collections.abc import Mapping
from typing import Any, Final

import numpy as np
from PIL import Image

from clipcart_core.log import get_logger
from clipcart_core.photo_analysis import ANALYZER_VERSION, PhotoFacts, analyze_photo

from clipcart_local import policy
from clipcart_local.db import LostLock
from clipcart_local.photos_db import PhotoRepo, has_facts
from clipcart_local.policy import Failure
from clipcart_local.storage import THUMB_QUALITY, StorageError, StorageNotFound

ANALYZE_DEADLINE_S: Final[float] = 240.0  # design: analyze jobs have 300 s
# The web keeps at most 100 live ids per job; photos waiting for a check are picked up by status
# anyway, so a longer (older, merged) list is accepted rather than failing the job for good.
MAX_PAYLOAD_PHOTO_IDS: Final[int] = 1000
REASONS: Final[frozenset[str]] = frozenset({"upload", "delete", "reanalyze", "backfill", "followup"})
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

log = get_logger(component="clipcart-local-worker")


def photo_thumb_key(user_id: str, character_id: Any, photo_id: Any) -> str:
    return f"u/{user_id}/c/{character_id}/photos/{photo_id}-thumb.webp"


def thumbnail_from_rgb(rgb: np.ndarray, side: int = policy.THUMB_SIDE) -> bytes:
    """256 px (long side) WebP of the analysed, EXIF-rotated pixels; no metadata."""
    im = Image.fromarray(np.ascontiguousarray(rgb))
    im.thumbnail((side, side), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, format="WEBP", quality=THUMB_QUALITY, method=4)
    return buf.getvalue()


def parse_payload(payload: Any) -> tuple[str | None, list[str], str | None]:
    """-> (characterId, photoIds, error)."""
    if not isinstance(payload, Mapping):
        return None, [], "payload must be an object"
    cid = payload.get("characterId")
    if not isinstance(cid, str) or not _UUID.match(cid):
        return None, [], "characterId must be a uuid"
    reason = payload.get("reason", "upload")
    if reason not in REASONS:
        return None, [], f"unknown reason {str(reason)[:40]!r}"
    ids = payload.get("photoIds", [])
    if ids is None:
        ids = []
    if not isinstance(ids, list) or len(ids) > MAX_PAYLOAD_PHOTO_IDS or not all(isinstance(x, str) and _UUID.match(x) for x in ids):
        return None, [], "photoIds must be a list of uuids"
    return cid.lower(), [x.lower() for x in ids], None


def invalid_payload_failure(why: str) -> Failure:
    return Failure("VALIDATION_FAILED", "invalid_payload", f"The analyze job is malformed: {why}.", False)


def _is_missing(exc: StorageError) -> bool:
    return isinstance(exc, StorageNotFound) or str(exc) in ("NoSuchKey", "NotFound", "404")


def _photo_repo(rt: Any) -> Any:
    """PhotoRepo on the queue repo's connection (a reconnect is picked up automatically).
    Test fakes provide `photo_repo()` instead of a connection."""
    make = getattr(rt.repo, "photo_repo", None)
    return make() if callable(make) else PhotoRepo(rt.repo.conn, rt.repo.worker_id)


def process_analyze(rt: Any, job: dict[str, Any], repo: Any = None) -> Any:
    """Run one claimed analyze_photos job to a final DB state. LostLock and KeyboardInterrupt propagate."""
    from clipcart_local.worker import JobResult, _fail  # lazy: worker imports this module

    started = rt.clock()
    cid, photo_ids, err = parse_payload(job.get("payload"))
    jlog = log.bind(jobId=str(job["id"]), jobType="analyze_photos", characterId=str(cid),
                    requestId=job.get("request_id") or str(job["id"]), attempt=int(job.get("attempts") or 0))
    if err is not None:
        return _fail(rt, job, None, invalid_payload_failure(err), jlog)
    repo = repo if repo is not None else _photo_repo(rt)

    def final_or_retry(failure: Failure) -> Any:
        res = _fail(rt, job, None, failure, jlog)
        if res.status == "failed":
            try:
                n = repo.reset_analyzing(cid, failure.code)
                jlog.warning("photos_reset_after_failure", photos=n, code=failure.code)
            except Exception as exc:  # noqa: BLE001 - the job is already failed; never mask that
                jlog.warning("photos_reset_failed", error=type(exc).__name__)
        return res

    try:
        char = repo.load_character(cid)
        if char is None:
            rt.repo.finish_skipped(job, "character_deleted")
            jlog.info("job_skipped", why="character_deleted")
            return JobResult("skipped")
        jlog = jlog.bind(userId=str(char["user_id"]))
        todo = repo.mark_analyzing(cid, photo_ids, ANALYZER_VERSION)
        need = [r for r in todo if not has_facts(r.get("analysis"), bool(r.get("has_embedding")))]
        jlog.info("job_claimed", photos=len(todo), toAnalyze=len(need))

        analyzed, deferred = 0, 0
        for i, row in enumerate(need):
            if rt.clock() - started > ANALYZE_DEADLINE_S:
                deferred = len(need) - i
                break
            t0 = time.perf_counter()
            try:
                data = rt.storage.get(row["storage_key"])
            except StorageError as exc:
                if not _is_missing(exc):
                    jlog.warning("photo_download_failed", photoId=str(row["id"]), error=str(exc))
                    return final_or_retry(policy.storage_failure("photo_download_failed"))
                facts = PhotoFacts(sha256="", quality_reject="unreadable")
            else:
                facts = analyze_photo(data, rt.faces, keep_rgb=True)
            thumb_key = None
            if facts.rgb is not None:
                key = photo_thumb_key(char["user_id"], cid, row["id"])
                try:
                    rt.storage.put(key, thumbnail_from_rgb(facts.rgb), "image/webp")
                    thumb_key = key
                except StorageError as exc:  # the UI falls back to the original; not a failure
                    jlog.warning("photo_thumb_upload_failed", photoId=str(row["id"]), error=str(exc))
            if repo.write_facts(cid, row["id"], facts, thumb_key):
                analyzed += 1
            jlog.info("photo_analyzed", photoId=str(row["id"]), reject=facts.quality_reject,
                      sharpness=None if facts.sharpness is None else round(facts.sharpness, 1),
                      durationMs=int((time.perf_counter() - t0) * 1000))
        if deferred:
            followup = repo.enqueue_followup(cid, job.get("request_id"))
            jlog.warning("analyze_deadline_split", deferred=deferred, followupJobId=str(followup))
        result = repo.finalize(job, cid, analyzed, int((rt.clock() - started) * 1000), deferred)
        rt.stats["succeeded"] += 1
        jlog.info("job_succeeded", **{k: v for k, v in result.items() if k != "byReason"}, byReason=result["byReason"])
        return JobResult("succeeded")
    except (LostLock, KeyboardInterrupt):
        raise
    except Exception as exc:  # noqa: BLE001 - a bug must not leave photos spinning in `analyzing`
        jlog.error("analyze_error", error=type(exc).__name__, exc_info=True)
        return final_or_retry(policy.worker_failure())
