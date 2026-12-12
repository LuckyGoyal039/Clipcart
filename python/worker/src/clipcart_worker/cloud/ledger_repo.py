"""CloudRepo: the laptop worker's PgRepo SQL plus a per-attempt usage ledger (usage_events).

Rules (plan R4/R5):
- every attempt the cloud worker makes writes ONE usage_events row (kind=LEDGER_KIND): success, failure,
  retry, skip, release (cancellation, Ctrl-C) and lost lock alike. An attempt is charged at most once.
- the model load seconds are added to the first attempt charged after the load, once.
- on a terminal state (done / failed), generations.cost_usd and jobs.result.{costUsd,gpuSeconds,gpuType,
  pipeline} are set from ONE sum over usage_events for the job, inside the finish transaction.
- on LostLock the attempt row is written in its own transaction, then the error is re-raised.
- container overhead (boot, idle, unattributed seconds) goes in rows with job_id NULL and user_id NULL.

Overrides take `(job, *args, **kwargs)` so a changed PgRepo signature passes straight through (e.g. the
multi-image `finish_success(job, gen, stats, partial)`: a partial result is a terminal `done` like any success).
`save_image` (one call per image, also the job heartbeat) charges nothing unless it loses the lock.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from decimal import Decimal
from typing import Any

from clipcart_local.db import LostLock

from clipcart_worker.cloud import costs
from clipcart_worker.cloud.constants import GPU_POOL, PIPELINE, Pool
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.queue_sql import (
    QueueOps,
    character_id_of,
    face_compare_id_of,
    generation_id_of,
    video_id_of,
)

# The user is the owner of the generation (generate), the character (analyze_photos), the video (generate_video,
# generate_talking) or the face compare (face_compare).
INSERT_USAGE_SQL = """
INSERT INTO usage_events (user_id, job_id, kind, gpu_type, gpu_seconds, cost_usd)
VALUES (coalesce((SELECT user_id FROM generations WHERE id = %(gid)s::uuid),
                 (SELECT user_id FROM characters WHERE id = %(cid)s::uuid),
                 (SELECT user_id FROM videos WHERE id = %(vid)s::uuid),
                 (SELECT user_id FROM face_compares WHERE id = %(fid)s::uuid)),
        %(job)s, %(kind)s, %(gpu)s, %(secs)s, %(cost)s)
"""

INSERT_OVERHEAD_SQL = """
INSERT INTO usage_events (user_id, job_id, kind, gpu_type, gpu_seconds, cost_usd)
VALUES (NULL, NULL, %(kind)s, %(gpu)s, %(secs)s, %(cost)s)
"""

SET_GENERATION_COST_SQL = """
WITH s AS (SELECT coalesce(sum(cost_usd), 0) AS usd FROM usage_events WHERE job_id = %(job)s)
UPDATE generations g SET cost_usd = s.usd, updated_at = now() FROM s WHERE g.id = %(gid)s::uuid
"""

SET_JOB_RESULT_COST_SQL = """
WITH s AS (SELECT coalesce(sum(cost_usd), 0) AS usd, coalesce(sum(gpu_seconds), 0) AS secs
             FROM usage_events WHERE job_id = %(job)s)
UPDATE jobs j SET result = coalesce(j.result, '{}'::jsonb) || jsonb_build_object(
           'costUsd', s.usd::text, 'gpuSeconds', s.secs::text, 'gpuType', %(gpu)s::text, 'pipeline', %(pipeline)s::text),
       updated_at = now()
  FROM s WHERE j.id = %(job)s
"""


def _key(job: dict[str, Any]) -> tuple[str, int]:
    return str(job["id"]), int(job.get("attempts") or 0)


class CloudRepo(QueueOps):
    def __init__(self, conn: Any, worker_id: str | None = None, schema: str = "public",
                 clock: Callable[[], float] = time.monotonic, pool: Pool = GPU_POOL,
                 email_like: str | None = None) -> None:
        super().__init__(conn, worker_id, schema, pool=pool, email_like=email_like)
        self.clock = clock
        self.current_job: dict[str, Any] | None = None
        self.attempt_started: float | None = None
        self.charged: set[tuple[str, int]] = set()
        self.charged_seconds = 0.0  # attempt + load seconds already in the ledger
        self.pending_load_s = 0.0  # load seconds not yet charged to an attempt
        self.pending_remote: list[tuple[float, dict[str, Any]]] = []  # real-model GPU calls of the current attempt
        self.last_claim_empty = False

    # ------------------------------------------------------------------ queue
    def claim(self) -> dict[str, Any] | None:
        job = super().claim()
        if job is None:
            self.last_claim_empty = True
        else:
            self.last_claim_empty = False
            self.current_job = job
            self.attempt_started = self.clock()
        return job

    def photo_repo(self) -> Any:
        """The analyze handler's PhotoRepo on this connection; its finalize (the analyze job's "done") charges
        the attempt in the same transaction, like finish_success does for a generate job."""
        from clipcart_local.photos_db import PhotoRepo

        outer = self

        class _LedgerPhotoRepo(PhotoRepo):
            def finalize(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
                return outer._finish(job, lambda: PhotoRepo.finalize(self, job, *args, **kwargs), lambda _r: False)

        return _LedgerPhotoRepo(self.conn, self.worker_id)

    def face_repo(self) -> Any:
        """The face_compare handler's FaceCompareRepo on this connection; its finish (the job's "done") charges the
        attempt in the same transaction, like finish_success does for a generate job."""
        from clipcart_local.face_compare import FaceCompareRepo

        outer = self

        class _LedgerFaceRepo(FaceCompareRepo):
            def finish(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
                return outer._finish(job, lambda: FaceCompareRepo.finish(self, job, *args, **kwargs), lambda _r: True)

        return _LedgerFaceRepo(self.conn, self.worker_id)

    def video_repo(self) -> Any:
        """The video handler's VideoRepo on this connection; its finishes charge the attempt (and any remote GPU
        rows) in the same transaction, like finish_success does for a generate job."""
        from clipcart_local.videos_db import VideoRepo

        outer = self

        class _LedgerVideoRepo(VideoRepo):
            def finish_success(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
                return outer._finish(job, lambda: VideoRepo.finish_success(self, job, *args, **kwargs), lambda _r: True)

            def finish_failure(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
                return outer._finish(job, lambda: VideoRepo.finish_failure(self, job, *args, **kwargs),
                                     lambda status: status == "failed")

            def finish_skipped(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
                return outer._finish(job, lambda: VideoRepo.finish_skipped(self, job, *args, **kwargs), lambda _r: True)

        return _LedgerVideoRepo(self.conn, self.worker_id)

    def add_remote(self, seconds: float, spec: dict[str, Any]) -> None:
        """A real-model call (another Modal app's GPU) made for the current attempt: charged with the attempt."""
        self.pending_remote.append((float(seconds), dict(spec)))

    # ------------------------------------------------------------------ finish (ledger inside the transaction)
    def finish_success(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
        return self._finish(job, lambda: super(CloudRepo, self).finish_success(job, *args, **kwargs), lambda _r: True)

    def finish_failure(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
        return self._finish(job, lambda: super(CloudRepo, self).finish_failure(job, *args, **kwargs),
                            lambda status: status == "failed")

    def finish_skipped(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
        return self._finish(job, lambda: super(CloudRepo, self).finish_skipped(job, *args, **kwargs), lambda _r: True)

    def save_image(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
        """One image of a multi-image job (lock check + heartbeat + insert). Not a finish: nothing is charged
        here, unless the lock is gone, in which case the attempt ends now (charged alone, LostLock re-raised)."""
        try:
            return super().save_image(job, *args, **kwargs)
        except LostLock:
            self._charge_alone(job)
            raise

    def release(self, job: dict[str, Any], *args: Any, **kwargs: Any) -> Any:
        """Give the job back (attempt restored, never failed), then charge the attempt in its own transaction."""
        try:
            return super().release(job, *args, **kwargs)
        finally:
            self._charge_alone(job)

    def _finish(self, job: dict[str, Any], call: Callable[[], Any], terminal: Callable[[Any], bool]) -> Any:
        secs: float | None = None
        try:
            with self.conn.transaction():
                result = call()
                secs = self._insert_attempt(job)
                if terminal(result):
                    self._set_job_cost(job)
        except LostLock:
            self._charge_alone(job)
            raise
        if secs is not None:
            self._committed(job, secs)
        return result

    # ------------------------------------------------------------------ ledger
    def _attempt_seconds(self, job: dict[str, Any]) -> float:
        secs = 0.0
        cur = self.current_job
        if cur is not None and str(cur["id"]) == str(job["id"]) and self.attempt_started is not None:
            secs = max(0.0, self.clock() - self.attempt_started)
        return secs + self.pending_load_s

    def _insert_remote(self, job: dict[str, Any]) -> None:
        """The real-model calls (GPU or CPU) reported for this attempt, as rows of THIS job (cleared once committed)."""
        payload = job.get("payload")
        kind = self.pool.ledger_kind_of(job.get("type"))  # a talking job's rows are generate_talking
        for rsecs, spec in self.pending_remote:
            self.conn.execute(
                INSERT_USAGE_SQL,
                {"gid": generation_id_of(payload), "cid": character_id_of(payload), "vid": video_id_of(payload),
                 "fid": face_compare_id_of(payload), "job": job["id"], "kind": kind, "gpu": costs.remote_label(spec),
                 "secs": costs.seconds_3dp(rsecs), "cost": costs.remote_cost_of(rsecs, spec)},
            )

    def _insert_attempt(self, job: dict[str, Any]) -> float | None:
        if _key(job) in self.charged:
            # Already charged: a late remote report (e.g. a call that ended after a cancel) is still billed, to its
            # own job, and never carried into the next job's attempt.
            self._insert_remote(job)
            self.pending_remote = []
            return None
        secs = self._attempt_seconds(job)
        payload = job.get("payload")
        self._insert_remote(job)
        self.conn.execute(
            INSERT_USAGE_SQL,
            {"gid": generation_id_of(payload), "cid": character_id_of(payload), "vid": video_id_of(payload),
             "fid": face_compare_id_of(payload), "job": job["id"], "kind": self.pool.ledger_kind_of(job.get("type")), "gpu": self.pool.label,
             "secs": costs.seconds_3dp(secs),
             "cost": costs.cost_of(secs, self.pool)},
        )
        return secs

    def _committed(self, job: dict[str, Any], secs: float) -> None:
        self.charged.add(_key(job))
        self.pending_remote = []
        self.charged_seconds += secs
        self.pending_load_s = 0.0
        cur = self.current_job
        if cur is not None and str(cur["id"]) == str(job["id"]):
            self.current_job = None
            self.attempt_started = None

    def _charge_alone(self, job: dict[str, Any]) -> None:
        """Charge the attempt in its own transaction; a failure is logged (its seconds land in overhead)."""
        try:
            with self.conn.transaction():
                secs = self._insert_attempt(job)
        except Exception as exc:  # noqa: BLE001
            emit("ledger_write_failed", level="error", jobId=str(job.get("id")), error=type(exc).__name__)
            return
        if secs is not None:
            self._committed(job, secs)

    def _set_job_cost(self, job: dict[str, Any]) -> None:
        params = {"job": job["id"], "gid": generation_id_of(job.get("payload")), "gpu": self.pool.label,
                  "pipeline": PIPELINE}
        if params["gid"] is not None:
            self.conn.execute(SET_GENERATION_COST_SQL, params)
        self.conn.execute(SET_JOB_RESULT_COST_SQL, params)

    def charge_overhead(self, seconds: float) -> Decimal:
        """One row with job_id NULL and user_id NULL (counts toward the global daily budget only)."""
        if seconds <= 0:
            return Decimal(0)
        cost = costs.cost_of(seconds, self.pool)
        self.conn.execute(
            INSERT_OVERHEAD_SQL,
            {"kind": self.pool.ledger_kind, "gpu": self.pool.label, "secs": costs.seconds_3dp(seconds), "cost": cost},
        )
        return cost
