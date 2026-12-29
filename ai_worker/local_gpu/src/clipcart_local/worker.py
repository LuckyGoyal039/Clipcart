"""Local queue worker: claims `generate` (GPU), `analyze_photos` (CPU) and `generate_video` jobs from Postgres.

`generate` runs clipcart_core.run_job on the GPU; `analyze_photos` checks a character's photos on
the CPU (clipcart_local.analyze). `--types analyze_photos` is a CPU-only analyzer (no CUDA, no SDXL).
`generate_video` runs the configured video engine (clipcart_core.video, CLIPCART_VIDEO_ENGINE); with the
placeholder (kenburns, needs_gpu=False) `--types generate_video` never touches CUDA or the GPU lock.
`generate_talking` (V4) speaks a script with the TTS engine (CLIPCART_TTS_ENGINE, default tones) and renders it
with the talking engine (CLIPCART_TALKING_ENGINE, default audiopulse); with those CPU placeholders a talking-only
worker never touches CUDA or the GPU lock either.
`face_compare` (the Face match game) scores two uploaded photos against each other with the face models on the CPU
(clipcart_local.face_compare); on Modal the analyze pool runs it. `--types face_compare` loads only the face models.

Loads the models ONCE at startup, then loops: claim one job (FOR UPDATE SKIP LOCKED), run it,
upload the WebP + 256 px thumbnail, record the result; poll every 2 s when the queue is empty.

Ctrl-C once: finish the current job, then exit. Ctrl-C twice: give the job back (waiting) and exit.
Logs are JSON lines on stderr (structlog, no prompt text). Secrets are never logged.
"""

from __future__ import annotations

import argparse
import os
import signal
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import timedelta
from decimal import Decimal
from typing import Any

from clipcart_core.errors import JobError
from clipcart_core.job import run_job
from clipcart_core.log import get_logger
from clipcart_core.timing import Deadline

from clipcart_local import analyze, face_compare, policy, story_job, talking_job, video_job
from clipcart_local.db import JOB_TYPES, LostLock, payload_uuid
from clipcart_local.loras import LoraStore, NoLoraStore
from clipcart_local.policy import Failure
from clipcart_local.progress import ProgressWriter
from clipcart_local.heartbeat import Heartbeat
from clipcart_local.service import GpuLock, WorkerHooks, add_service_args, apply_priority, wait_for_gpu
from clipcart_local.storage import Storage, StorageError, make_thumbnail
from clipcart_local.sweeper import IdleSweeper, default_state_path

EXIT_OK = 0
EXIT_CONFIG = 3
EXIT_NO_GPU = 4
EXIT_RETIRED = 5
EXIT_INTERRUPTED = 41

DEFAULT_OFFLOAD = "group"
DEFAULT_DEADLINE_S = 900.0
DEFAULT_VIDEO_DEADLINE_S = 600.0
# A talking video: up to 180 s of speech, then the clip (Kokoro about 110 s + Ditto about 580 s on Modal, plus cold
# starts). The cloud media pool's MEDIA_CLIP_JOB_S (1200) is this plus source, probe, poster and upload. A story's
# deadline grows with its scenes (clipcart_local.story_policy.story_deadline_s: 150 s per 5 s scene, the voice and
# the join; MEDIA_JOB_MAX_S covers the longest, 36 scenes); each of its AI renders is capped by the video deadline
# and by the time the rest of the story still needs (story_policy.attempt_cap_s).
DEFAULT_TALKING_DEADLINE_S = 1080.0
STALE_AFTER = timedelta(minutes=10)

log = get_logger(component="clipcart-local-worker")


@dataclass
class Runtime:
    """Everything process_job needs; real or fake."""

    repo: Any
    storage: Storage
    engine: Any
    faces: Any
    cold_start_ms: int = 0
    deadline_s: float = DEFAULT_DEADLINE_S
    gpu_type: str = policy.GPU_TYPE
    clock: Callable[[], float] = time.monotonic
    progress_interval: float = 1.0
    disabled_face_methods: frozenset[str] = frozenset()  # per-method kill switch (CLIPCART_DISABLED_FACE_METHODS)
    loras: LoraStore = field(default_factory=NoLoraStore)  # LoRA files: none on the laptop, the Volume on Modal
    video_engine: Any = None  # clipcart_core.video engine (generate_video), checked and loaded at startup
    video_deadline_s: float = DEFAULT_VIDEO_DEADLINE_S
    talking_deadline_s: float = DEFAULT_TALKING_DEADLINE_S  # generate_talking jobs (voice + clip)
    video_repo: Callable[[Any], Any] | None = None  # tests: Runtime -> VideoRepo-like; default VideoRepo(repo.conn)
    alive: Callable[[], None] | None = None  # called after each progress write (Heartbeat.touch)
    tts_engine: Any = None  # clipcart_core.talking TTS engine (generate_talking), checked at startup
    talking_engine: Any = None  # clipcart_core.talking talking engine (generate_talking), checked and loaded at startup
    talking_gpu_type: str | None = None  # videos.gpu_type of talking jobs when it differs (Modal: ditto_modal = L4)
    # clipcart_core.lipsync engine of story scripts (generate_story jobs of kind "script"); None = no lip-sync (the
    # job records lipsync "none"). The cloud media pool passes it with the video engine (lipsync.registry follows it).
    lipsync_engine: Any = None
    # Extra video engines a story script can pick by model (settings.script.model -> script.MODEL_ENGINE), by name;
    # the cloud media pool fills it (drain.safe_load_extra_video). None/empty = only video_engine.
    video_engines: dict[str, Any] | None = None
    stats: dict[str, int] = field(default_factory=lambda: {"succeeded": 0, "failed": 0, "retried": 0})


@dataclass(frozen=True)
class JobResult:
    status: str  # succeeded | failed | waiting | skipped
    failure: Failure | None = None
    retire: bool = False


def _generation_id(job: dict[str, Any]) -> str | None:
    """payload.generationId when the payload is an object and the id a string (a list or number payload must
    never crash the loop)."""
    payload = job.get("payload")
    gid = payload.get("generationId") if isinstance(payload, dict) else None
    return gid if isinstance(gid, str) and gid else None


def reference_image_id(gen: dict[str, Any]) -> str | None:
    """settings.referenceImageId of a generation when it is a uuid string (a story script's keyframe of an
    AI-portrait cast member), else None."""
    return payload_uuid(gen.get("settings"), "referenceImageId")


def invalid_payload_failure(why: str) -> Failure:
    return Failure("VALIDATION_FAILED", "invalid_payload", f"The generate job is malformed: {why}.", False)


def process_job(rt: Runtime, job: dict[str, Any]) -> JobResult:
    """Run one claimed job to a final DB state. KeyboardInterrupt propagates (the caller releases the job)."""
    payload = job.get("payload")
    gid = _generation_id(job)
    jlog = log.bind(jobId=str(job["id"]), generationId=str(gid), requestId=job.get("request_id") or str(job["id"]),
                    attempt=int(job.get("attempts") or 0))
    if not isinstance(payload, dict):
        return _fail(rt, job, None, invalid_payload_failure("payload must be an object"), jlog)
    if payload.get("generationId") is not None and gid is None:
        return _fail(rt, job, None, invalid_payload_failure("generationId must be a string"), jlog)
    # A string that is not a uuid finds no row (PgRepo.load_generation), so it fails as a missing generation.
    gen = rt.repo.load_generation(gid) if gid else None
    if gen is None:
        return _fail(rt, job, None, policy.missing_generation_failure(), jlog)
    jlog = jlog.bind(userId=str(gen["user_id"]))
    if gen.get("status") in ("canceled", "succeeded", "failed"):
        rt.repo.finish_skipped(job, f"generation_{gen['status']}")
        jlog.info("job_skipped", generationStatus=gen["status"])
        return JobResult("skipped")

    started = False

    def write(stage: str, p: int) -> None:
        nonlocal started
        if not started:  # the first write also sets status=running, started_at, queue_ms
            rt.repo.mark_started(gen["id"], stage, p)
            started = True
        else:
            rt.repo.write_progress(gen["id"], stage, p)
        if rt.alive is not None:  # a progress write that went through: the job (and the DB) are alive
            rt.alive()

    # One writer for the whole job, so every generations write (claim included) is <= 1 per second.
    progress = ProgressWriter(write, min_interval=rt.progress_interval, clock=rt.clock)
    progress.update("starting_gpu")
    jlog.info("job_claimed")

    # A generation with no character (plain text-to-image) has no reference photo: no face to copy or score. A story
    # script's keyframe of an AI-portrait cast member names its reference image instead (settings.referenceImageId,
    # a generation image of the same user; never a storage key).
    reference: bytes | None = None
    ref_image = reference_image_id(gen)
    if ref_image is not None:
        photo = rt.repo.reference_image(gen["user_id"], ref_image)
    else:
        photo = rt.repo.reference_photo(gen["character_id"]) if gen.get("character_id") is not None else None
    if photo is None and (ref_image is not None or str(gen.get("face_method") or "") in policy.REFERENCE_METHODS):
        return _fail(rt, job, gen["id"], policy.missing_reference_failure(), jlog)
    if photo is not None:
        try:
            reference = rt.storage.get(photo["storage_key"])
        except StorageError as exc:
            jlog.warning("reference_download_failed", error=str(exc))
            return _fail(rt, job, gen["id"], policy.storage_failure("reference_download_failed"), jlog)

    return _generate_images(rt, job, gen, reference, progress, jlog)


def _generate_images(rt: Runtime, job: dict[str, Any], gen: dict[str, Any], reference: bytes | None,
                     progress: ProgressWriter, jlog: Any) -> JobResult:
    """Make the generation's missing images, one run_job call each (seed + position), in order.

    Each image is uploaded and saved as soon as it is made (save_image also refreshes the job lock),
    so a retry or a crash resumes from the saved positions. The loop stops at the first failure:
    retryable with attempts left -> waiting (saved images kept); else >= 1 image -> succeeded with
    the error recorded (partial); else failed as before.
    """
    method = str(gen.get("face_method") or "")
    if method in rt.disabled_face_methods:  # per-method kill switch, before any GPU work
        return _fail(rt, job, gen["id"], policy.method_disabled_failure(method), jlog)
    lora = None
    if method in LORA_METHODS:  # M4: resolve the LoRA once per job, before any GPU work; a failure is final
        try:
            lora = rt.loras.resolve(gen, _lora_strength(gen))
        except JobError as exc:
            return _fail(rt, job, gen["id"], Failure(exc.code.value, exc.reason, exc.message, False), jlog)
    n = max(1, int(gen.get("num_images") or 1))
    saved = rt.repo.saved_images(gen["id"])
    todo = [i for i in range(n) if i not in saved]
    rows: dict[int, dict[str, Any]] = {i: dict(r) for i, r in saved.items() if i < n}
    made = len(rows)
    run_ms = 0
    cold = rt.cold_start_ms
    last: dict[str, Any] | None = None
    failure: Failure | None = None
    failed_at: int | None = None
    retire = False
    if todo:
        _safe_progress(progress, "loading_model", jlog)  # models are already resident; this is the hand-off to the GPU
    if saved:
        jlog.info("job_resumed", saved=sorted(saved), todo=todo)

    for i in todo:
        k = made  # bound now (the lambda below must not see a later value)
        outcome = run_job(
            policy.build_request(gen),
            reference,
            engine=rt.engine,
            faces=rt.faces,
            request_id=job.get("request_id") or str(job["id"]),
            cold_start_ms=cold,
            gpu_type=rt.gpu_type,
            deadline=Deadline(rt.deadline_s),  # the soft deadline is per image
            # run_job reports "done" before we upload; the worker writes done itself in finish_success.
            on_stage=lambda stage, p, k=k: None if stage == "done" else progress(*policy.image_progress(stage, p, k, n)),
            rate_usd_s=Decimal(0),
            pipeline="local",
            image_index=i,
            **({"lora": lora} if lora is not None else {}),
        )
        cold = 0
        if outcome["status"] != "succeeded":
            failure = Failure.from_outcome_error(outcome["error"] or {})
            retire = policy.must_retire(failure, bool(outcome.get("retire")))
            failed_at = i
            break

        result = outcome["result"]
        webp: bytes = outcome["imageWebp"]
        up_stage, up_p = policy.image_progress("uploading", 0, k, n)  # "generating" except on the last image
        _safe_progress(progress, up_stage, jlog, up_p)
        ikey = policy.image_key(gen["user_id"], gen["character_id"], gen["id"], i)
        tkey = policy.thumb_key(gen["user_id"], gen["character_id"], gen["id"], i)
        try:
            thumb, _, _ = make_thumbnail(webp)
            rt.storage.put(ikey, webp, "image/webp")
            rt.storage.put(tkey, thumb, "image/webp")
        except StorageError as exc:
            jlog.warning("upload_failed", error=str(exc), position=i)
            failure, failed_at = policy.storage_failure("upload_failed"), i
            break

        arcface = (result.get("scores") or {}).get("arcface")
        row = {
            "position": i,
            "seed": int(result["seed"]),
            "storage_key": ikey,
            "thumb_key": tkey,
            "width": int(result["image"]["width"]),
            "height": int(result["image"]["height"]),
            "face_detected": bool(result["faceDetected"]),
            "arcface_score": float(arcface) if arcface is not None else None,
        }
        try:
            rt.repo.save_image(job, gen["id"], row)  # heartbeat + insert
        except LostLock:
            raise  # canceled or reset while we ran: nothing of ours to write (run_loop)
        except Exception as exc:  # noqa: BLE001 - a DB error here follows the partial rule like any failure
            jlog.warning("image_save_failed", error=type(exc).__name__, position=i)
            failure, failed_at = policy.worker_failure(), i
            break
        rows[i] = row
        made += 1
        run_ms += int(result["timings"]["runMs"])
        last = result
        jlog.info("image_saved", position=i, of=n, runMs=int(result["timings"]["runMs"]), arcface=row["arcface_score"],
                  faceDetected=row["face_detected"])

    if failure is not None:
        decision = policy.decide_retry(failure, int(job.get("attempts") or 0), int(job.get("max_attempts") or 3))
        if decision.retry or made == 0:
            res = _fail(rt, job, gen["id"], failure, jlog)
            return JobResult(res.status, failure, retire)

    partial = policy.partial_failure(failure, made, n) if failure is not None else None
    stats = _success_stats(rt, gen, rows, last, run_ms, rt.cold_start_ms if last is not None else 0,
                           None if failure is None else {"position": failed_at, "code": failure.code,
                                                         "reason": failure.reason})
    rt.repo.finish_success(job, gen, stats, partial)
    rt.cold_start_ms = 0  # only the first job after startup pays the model load
    rt.stats["succeeded"] += 1
    best = max((r["arcface_score"] for r in rows.values() if r["arcface_score"] is not None), default=None)
    jlog.info("job_succeeded", durationMs=stats["runMs"], images=made, of=n, bestArcface=best,
              partial=partial.code if partial else None,
              peakVramMb=stats["jobResult"]["diagnostics"].get("peakVramMb"))
    if partial is not None:
        return JobResult("succeeded", partial, retire)
    return JobResult("succeeded")


LORA_METHODS = ("lora", "lora_instantid")


def _lora_strength(gen: dict[str, Any]) -> float:
    settings = gen.get("settings") or {}
    try:
        return float(settings.get("loraStrength", 0.9)) if isinstance(settings, dict) else 0.9
    except (TypeError, ValueError):
        return 0.9


def _success_stats(rt: Runtime, gen: dict[str, Any], rows: dict[int, dict[str, Any]], last: dict[str, Any] | None,
                   run_ms: int, cold_ms: int, failed: dict[str, Any] | None) -> dict[str, Any]:
    """jobs.result: today's top-level keys (from the lowest-position image) plus images[] and failed."""
    first = rows[min(rows)]
    timings = (last or {}).get("timings") or {}
    images = [
        {"position": p, "seed": int(r["seed"]), "storageKey": r["storage_key"], "thumbKey": r["thumb_key"],
         "faceDetected": bool(r["face_detected"]),
         "arcface": float(r["arcface_score"]) if r["arcface_score"] is not None else None}
        for p, r in sorted(rows.items())
    ]
    return {
        "runMs": int(run_ms),
        "coldStartMs": int(cold_ms),
        "gpuType": rt.gpu_type,
        "jobResult": {
            "generationId": str(gen["id"]),
            "storageKey": first["storage_key"],
            "thumbKey": first["thumb_key"],
            "seed": int(first["seed"]),
            "faceDetected": bool(first["face_detected"]),
            "arcface": float(first["arcface_score"]) if first["arcface_score"] is not None else None,
            "runMs": int(run_ms),
            "stagesMs": timings.get("stagesMs") or {},
            "warnings": list((last or {}).get("warnings") or []),
            "diagnostics": dict((last or {}).get("diagnostics") or {}),
            "images": images,
            "failed": failed,
        },
    }


def _safe_progress(progress: ProgressWriter, stage: str, jlog: Any, p: int = 0) -> None:
    try:
        progress.update(stage, p)
    except Exception as exc:  # noqa: BLE001 - a progress write never fails a job
        jlog.warning("progress_write_failed", stage=stage, error=type(exc).__name__)


def _fail(rt: Runtime, job: dict[str, Any], generation_id: Any, failure: Failure, jlog: Any) -> JobResult:
    decision = policy.decide_retry(failure, int(job.get("attempts") or 0), int(job.get("max_attempts") or 3))
    status = rt.repo.finish_failure(job, generation_id, failure, decision.delay)
    if status == "waiting":
        rt.stats["retried"] += 1
    else:
        rt.stats["failed"] += 1
    jlog.warning("job_failed", code=failure.code, reason=failure.reason, retryable=failure.retryable, jobStatus=status,
                 retryInS=int(decision.delay.total_seconds()) if decision.delay else None)
    return JobResult(status, failure)


def fail_job(rt: Runtime, job: dict[str, Any], failure: Failure, jlog: Any = None) -> JobResult:
    """Fail (or retry) a job after a crash in its handler, with its subject row, by job type.

    run_loop's crash path uses this so no job type is left `running` by a worker bug."""
    jlog = jlog or log.bind(jobId=str(job["id"]), jobType=str(job.get("type")))
    payload = job.get("payload") if isinstance(job.get("payload"), dict) else {}
    handler = FAILERS.get(str(job.get("type")))
    if handler is not None:
        return handler(rt, job, failure, jlog)
    gid = _generation_id(job) if job.get("type") == "generate" else None
    return _fail(rt, job, gid, failure, jlog)


def _unknown(rt: Runtime, job: dict[str, Any]) -> JobResult:
    f = Failure("VALIDATION_FAILED", "unknown_job_type", f"This worker cannot run {str(job.get('type'))[:40]!r} jobs.", False)
    return _fail(rt, job, None, f, log.bind(jobId=str(job["id"]), jobType=str(job.get("type"))))


# The single dispatch point: other job types register here (one line each), never a second branch.
HANDLERS: dict[str, Callable[[Runtime, dict[str, Any]], JobResult]] = {
    "generate": process_job,
    "analyze_photos": analyze.process_analyze,
    "generate_video": video_job.process_video,
    "generate_talking": talking_job.process_talking,
    # Story mode: run by the cloud media pool only (it passes its own types); the laptop's --types never offers it.
    "generate_story": story_job.process_story,
    "face_compare": face_compare.process_face_compare,
}

# Job types whose subject row is not a generation register their crash handler here (fail_job).
FAILERS: dict[str, Callable[[Runtime, dict[str, Any], Failure, Any], JobResult]] = {
    "generate_video": video_job.fail,
    "generate_talking": video_job.fail,  # kind-agnostic: fails or retries the job AND its videos row
    "generate_story": video_job.fail,
    "face_compare": face_compare.fail,  # fails or retries the job AND its face_compares row
}


# ---------------------------------------------------------------------------- loop
class StopFlag:
    """First Ctrl-C: stop after the current job. Second: KeyboardInterrupt (abort the job)."""

    def __init__(self) -> None:
        self.requested = False

    def handler(self, signum: int, _frame: Any) -> None:
        if self.requested:
            raise KeyboardInterrupt
        self.requested = True
        log.info("stop_requested", hint="finishing the current job; press Ctrl-C again to abort it")

    def install(self) -> None:
        signal.signal(signal.SIGINT, self.handler)
        if hasattr(signal, "SIGBREAK"):
            signal.signal(signal.SIGBREAK, self.handler)


# While the database is unreachable: wait this long before reconnect attempt 1, 2, 3, ... (then the last value
# until it works). The cap bounds how long the worker stays down after the network comes back: one wait + one
# connect attempt (<= CONNECT_DEADLINE_S) - about a minute at worst, seconds usually.
RECONNECT_BACKOFF_S: tuple[float, ...] = (1.0, 2.0, 5.0, 10.0, 20.0, 30.0)
# One reconnect attempt never takes longer than this, whatever libpq or DNS does (it runs on a helper thread that
# is abandoned, and closes what it made, when it is late).
CONNECT_DEADLINE_S = 45.0
# A 0.25 s sleep slice that took this long means the process was frozen: the laptop slept (or hibernated).
# time.monotonic counts suspended time on Windows (GetTickCount64), so the gap shows up here on resume.
RESUME_GAP_S = 30.0
LOG_EVERY_N_FAILURES = 20  # after the first 5 failed reconnects, log one in 20 (a night offline = a few lines)


@dataclass
class _DbDown:
    since: float
    attempts: int = 0


def run_loop(rt: Runtime, stop: StopFlag, *, poll_s: float = 2.0, once: bool = False, max_jobs: int | None = None,
             sleep: Callable[[float], None] = time.sleep, reconnect: Callable[[], Any] | None = None,
             hooks: Any = None, clock: Callable[[], float] | None = None,
             gpu_check: Callable[[], bool] | None = None, connect_deadline_s: float | None = CONNECT_DEADLINE_S) -> int:
    """Claim and run jobs until stopped. `once`: return after the first job (or immediately when the queue is empty).

    `hooks` (service.WorkerHooks): busy(job) before a job, done(job, stop) after it, idle(stop) on an empty queue,
    db_down() when the database is lost, resumed() after the laptop woke up.

    DB loss: the dead connection is closed at once and never used again; reconnects back off 1 s .. 30 s and each
    attempt is bounded by `connect_deadline_s`. After a reconnect (and after any final write that failed) the jobs
    this worker id still holds are reset (PgRepo.reset_own_orphans). After a sleep/resume the claim connection is
    replaced before it is used, and `gpu_check()` (generate workers) must pass or the worker retires (exit 5, the
    supervisor restarts it with a fresh CUDA context)."""
    now = clock or (lambda: time.monotonic())
    done = 0
    down: _DbDown | None = None
    reconcile = False
    while not stop.requested:
        if down is not None:
            assert reconnect is not None
            woke = _interruptible_sleep(stop, RECONNECT_BACKOFF_S[min(down.attempts, len(RECONNECT_BACKOFF_S) - 1)],
                                        sleep, now)
            if stop.requested:
                break
            if woke:
                code = _on_resume(woke, gpu_check, hooks)
                if code is not None:
                    return code
            down.attempts += 1
            try:
                new = _call_with_deadline(reconnect, connect_deadline_s)
            except Exception as exc:  # noqa: BLE001 - still offline: try again after the next wait
                if down.attempts <= 5 or down.attempts % LOG_EVERY_N_FAILURES == 0:
                    log.warning("reconnect_failed", error=type(exc).__name__, attempt=down.attempts,
                                downS=int(now() - down.since),
                                retryInS=RECONNECT_BACKOFF_S[min(down.attempts, len(RECONNECT_BACKOFF_S) - 1)])
                continue
            log.info("reconnected", attempts=down.attempts, downS=int(now() - down.since))
            rt.repo = new
            down = None
            reconcile = True
        if reconcile and hasattr(rt.repo, "reset_own_orphans"):
            try:
                orphans = rt.repo.reset_own_orphans()
            except Exception as exc:  # noqa: BLE001
                log.warning("orphan_reset_failed", error=type(exc).__name__)
                if reconnect is not None:
                    down = _lose_db(rt, reconnect, hooks, now, exc)
                    continue
            else:
                reconcile = False
                if orphans:
                    log.warning("own_jobs_reset", count=len(orphans), jobIds=[str(r["id"]) for r in orphans])
        try:
            job = rt.repo.claim()
        except Exception as exc:  # noqa: BLE001 - DB hiccup (Neon pooler drop, laptop sleep): reconnect, keep going
            log.warning("claim_failed", error=type(exc).__name__)
            down = _lose_db(rt, reconnect, hooks, now, exc)
            reconcile = True  # the claim may have committed on the server with its reply lost
            continue
        if job is None:
            if once:
                return EXIT_OK
            if hooks is not None:
                hooks.idle(stop)
            woke = _interruptible_sleep(stop, poll_s, sleep, now)
            if woke and not stop.requested:
                code = _on_resume(woke, gpu_check, hooks)
                if code is not None:
                    return code
                if reconnect is not None:  # the claim connection is most likely dead: replace it before using it
                    _close_repo(rt.repo)
                    down = _DbDown(since=now())
                    reconcile = True
            continue
        if hooks is not None:
            hooks.busy(job)
        try:
            res = HANDLERS.get(job["type"], _unknown)(rt, job)
        except KeyboardInterrupt:
            log.warning("job_aborted", jobId=str(job["id"]))
            try:
                rt.repo.release(job)  # the repo finds the subject row from the job type
            except Exception as exc:  # noqa: BLE001
                log.warning("release_failed", error=type(exc).__name__)
            return EXIT_INTERRUPTED
        except LostLock:
            # Canceled (web app) or reset by a sweeper while we ran: nothing of ours to write.
            log.warning("job_lock_lost", jobId=str(job["id"]))
            res = JobResult("lost")
        except Exception as exc:  # noqa: BLE001 - a bug in the worker must not leave the job 'running'
            log.error("worker_error", jobId=str(job["id"]), error=type(exc).__name__, exc_info=True)
            try:
                fail_job(rt, job, policy.worker_failure())
            except Exception as exc2:  # noqa: BLE001
                log.error("fail_write_failed", error=type(exc2).__name__)
                reconcile = True  # the job is still 'running' under our id: reset it before the next claim
            res = JobResult("failed")
        if hooks is not None:
            hooks.done(job, stop)
        done += 1
        if res.retire:
            log.error("worker_retiring", reason=res.failure.reason if res.failure else "unknown",
                      hint="restart the worker")
            return EXIT_RETIRED
        if once or (max_jobs is not None and done >= max_jobs):
            return EXIT_OK
    return EXIT_OK


def _lose_db(rt: Runtime, reconnect: Callable[[], Any] | None, hooks: Any, now: Callable[[], float],
             exc: BaseException) -> _DbDown:
    """The claim connection failed: close it (never reuse a dead connection) and go into reconnect mode."""
    if reconnect is None:
        raise exc
    _close_repo(rt.repo)
    _hook(hooks, "db_down")
    return _DbDown(since=now())


def _on_resume(gap_s: float, gpu_check: Callable[[], bool] | None, hooks: Any) -> int | None:
    log.warning("resume_detected", gapS=int(gap_s), hint="the laptop slept; reconnecting and checking the GPU")
    _hook(hooks, "resumed")
    if gpu_check is not None and not gpu_check():
        log.error("worker_retiring", reason="cuda_lost_after_resume", hint="restart the worker")
        return EXIT_RETIRED
    return None


def _hook(hooks: Any, name: str) -> None:
    fn = getattr(hooks, name, None)
    if callable(fn):
        try:
            fn()
        except Exception as exc:  # noqa: BLE001 - hooks never take the worker down
            log.warning("hook_failed", hook=name, error=type(exc).__name__)


def _close_repo(repo: Any) -> None:
    close = getattr(repo, "close", None)
    if not callable(close):
        conn = getattr(repo, "conn", None)
        close = getattr(conn, "close", None)
    if callable(close):
        try:
            close()
        except Exception:  # noqa: BLE001
            pass


def _call_with_deadline(fn: Callable[[], Any], timeout_s: float | None) -> Any:
    """fn() on a helper thread, given up after `timeout_s` (TimeoutError).

    psycopg's connect_timeout covers each TCP/TLS attempt but not DNS, and a host with several addresses multiplies
    it; this bounds the whole thing. A late result is closed by the helper thread itself, so nothing leaks.
    A second Ctrl-C still interrupts the wait (KeyboardInterrupt)."""
    if timeout_s is None:
        return fn()
    import threading

    box: dict[str, Any] = {}
    finished = threading.Event()
    guard = threading.Lock()
    abandoned = [False]

    def run() -> None:
        value: Any = None
        error: BaseException | None = None
        try:
            value = fn()
        except BaseException as exc:  # noqa: BLE001 - handed to the caller
            error = exc
        with guard:
            if abandoned[0]:
                if value is not None:
                    _close_repo(value)
                return
            box["value"], box["error"] = value, error
            finished.set()

    threading.Thread(target=run, name="clipcart-connect", daemon=True).start()
    end = time.monotonic() + timeout_s
    while not finished.wait(0.25):
        if time.monotonic() >= end:
            with guard:
                if not finished.is_set():
                    abandoned[0] = True
                    raise TimeoutError(f"no answer within {timeout_s:.0f} s")
    if box["error"] is not None:
        raise box["error"]
    return box["value"]


def _interruptible_sleep(stop: StopFlag, seconds: float, sleep: Callable[[float], None],
                         clock: Callable[[], float] | None = None) -> float:
    """Sleep up to `seconds` in 0.25 s slices, returning early on stop. Returns the longest slice overrun when one
    slice took RESUME_GAP_S or more (the process was frozen: the laptop slept), else 0.0."""
    now = clock or (lambda: time.monotonic())
    end = now() + seconds
    gap = 0.0
    while not stop.requested:
        t0 = now()
        left = end - t0
        if left <= 0:
            break
        sleep(min(0.25, left))
        took = now() - t0
        if took >= RESUME_GAP_S:
            gap = max(gap, took)
            break
    return gap


# ----------------------------------------------------------------------- startup
def wait_for_tables(repo: Any, stop: StopFlag, interval_s: float = 30.0, sleep: Callable[[float], None] = time.sleep) -> bool:
    while not stop.requested:
        missing = repo.missing_tables()
        if not missing:
            return True
        log.info("waiting_for_tables", missing=missing, retryInS=interval_s)
        _interruptible_sleep(stop, interval_s, sleep)
    return False


def load_models(offload: str) -> tuple[Any, Any, int]:
    import torch

    from clipcart_core import weights
    from clipcart_core.engine import SdxlInstantIdEngine
    from clipcart_core.face import InsightFaceAnalyzer

    models_dir = weights.default_models_dir()
    status = weights.check_ready(models_dir)
    if not status.ok:
        raise ModelsMissing(f"models not ready in {models_dir}: {list(status.problems[:3])}")
    t0 = time.perf_counter()
    faces = InsightFaceAnalyzer(models_dir)
    engine = SdxlInstantIdEngine.load(models_dir, "cuda", dtype=torch.float16, offload=offload)
    ms = int((time.perf_counter() - t0) * 1000)
    log.info("models_loaded", durationMs=ms, offload=offload, gpu=torch.cuda.get_device_name(0),
             vramMb=int(torch.cuda.memory_allocated() // 2**20))
    return engine, faces, ms


class ModelsMissing(SystemExit):
    """The model weights are not on disk: a config problem (exit 3), not a crash to retry every few seconds.
    A SystemExit, as before: the Modal drain (clipcart_worker.cloud.drain.safe_load) catches exactly that."""


def cuda_healthy(timeout_s: float = 30.0) -> bool:
    """Is this process's CUDA context still usable? A tiny kernel + copy back, bounded in time (a wedged driver
    hangs instead of raising). Run after a sleep/resume: a lost context fails every later job, so the worker
    retires and the supervisor starts a fresh process instead."""
    def probe() -> bool:
        import torch

        torch.cuda.synchronize()
        x = torch.ones(8, device="cuda")
        ok = float((x * 2).sum().item()) == 16.0
        torch.cuda.synchronize()
        return ok

    try:
        ok = bool(_call_with_deadline(probe, timeout_s))
    except Exception as exc:  # noqa: BLE001 - any CUDA error here means the context is gone
        log.error("cuda_check_failed", error=type(exc).__name__)
        return False
    if ok:
        log.info("cuda_check_ok")
    else:
        log.error("cuda_check_failed", error="wrong_result")
    return ok


def load_face_models() -> tuple[None, Any, int]:
    """CPU-only analyzer mode: the face models only (onnxruntime CPU); no torch CUDA, no SDXL."""
    from clipcart_core import weights
    from clipcart_core.face import InsightFaceAnalyzer, face_models_present

    models_dir = weights.default_models_dir()
    if not face_models_present(models_dir):
        raise ModelsMissing(f"face models missing in {models_dir}")
    t0 = time.perf_counter()
    faces = InsightFaceAnalyzer(models_dir)
    ms = int((time.perf_counter() - t0) * 1000)
    log.info("models_loaded", durationMs=ms, mode="cpu_analyzer")
    return None, faces, ms


def parse_types(value: str) -> tuple[str, ...] | None:
    types = tuple(dict.fromkeys(t.strip() for t in value.split(",") if t.strip()))
    if not types or any(t not in JOB_TYPES for t in types):
        return None
    return types


DEFAULT_TYPES: tuple[str, ...] = ("generate", "analyze_photos", "generate_video", "generate_talking")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="clipcart-local-worker", description=__doc__.splitlines()[0])
    p.add_argument("--once", action="store_true", help="process at most one job, then exit (0 if the queue was empty)")
    p.add_argument("--max-jobs", type=int, default=None, help="exit after this many jobs")
    p.add_argument("--poll-seconds", type=float, default=2.0, help="idle poll interval (default 2)")
    p.add_argument("--offload", choices=["none", "model", "group", "sequential"], default=DEFAULT_OFFLOAD,
                   help=f"low-VRAM placement (default {DEFAULT_OFFLOAD}; see local_gpu/README.md)")
    p.add_argument("--deadline-seconds", type=float, default=DEFAULT_DEADLINE_S, help="soft deadline per image")
    p.add_argument("--env-file", default=None, help="env file (default CLIPCART_ENV_FILE or <repo>/.env.local)")
    p.add_argument("--types", default=None,
                   help="job types to claim, comma separated (default generate,analyze_photos,generate_video,"
                        "generate_talking; 'analyze_photos' alone = CPU-only analyzer: no CUDA, no SDXL; "
                        "'generate_video' or 'generate_talking' alone with CPU engines = no CUDA, no GPU lock). With "
                        "the default, an engine that fails its check only drops its own type (warning video_disabled "
                        "or talking_disabled).")
    p.add_argument("--video-engine", default=None,
                   help="video engine for generate_video (default: CLIPCART_VIDEO_ENGINE, else kenburns)")
    p.add_argument("--tts-engine", default=None,
                   help="voice engine for generate_talking (default: CLIPCART_TTS_ENGINE, else tones; sapi = the "
                        "Windows voices, dev only)")
    p.add_argument("--talking-engine", default=None,
                   help="talking engine for generate_talking (default: CLIPCART_TALKING_ENGINE, else audiopulse)")
    p.add_argument("--video-deadline-seconds", type=float, default=DEFAULT_VIDEO_DEADLINE_S,
                   help=f"soft deadline per video (default {DEFAULT_VIDEO_DEADLINE_S:g})")
    p.add_argument("--job-id", default=None, help="only claim this job id (testing)")
    p.add_argument("--user-email-like", default=None,
                   help="only claim jobs of users whose email matches this SQL LIKE pattern (testing)")
    p.add_argument("--schema", default="public", help=argparse.SUPPRESS)  # throwaway test schema only
    p.add_argument("--no-wait-tables", action="store_true", help="exit instead of waiting when tables are missing")
    p.add_argument("--disable-face-method", action="append", choices=list(DISABLEABLE_FACE_METHODS),
                   default=_env_disabled_face_methods(), dest="disabled_face_methods",
                   help="fail jobs of this face method at once, before any GPU work (repeatable; "
                        "default: env CLIPCART_DISABLED_FACE_METHODS, a comma list)")
    add_service_args(p)
    return p


DISABLEABLE_FACE_METHODS = ("prompt_only",)


def _env_disabled_face_methods() -> list[str]:
    raw = os.environ.get("CLIPCART_DISABLED_FACE_METHODS", "")
    names = [x.strip() for x in raw.split(",") if x.strip()]
    unknown = [x for x in names if x not in DISABLEABLE_FACE_METHODS]
    if unknown:
        raise SystemExit(f"CLIPCART_DISABLED_FACE_METHODS: unknown face method(s) {unknown}; "
                         f"allowed: {list(DISABLEABLE_FACE_METHODS)}")
    return names


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    from pathlib import Path

    from clipcart_local import db
    from clipcart_local.config import Settings

    stop = StopFlag()
    stop.install()
    try:
        settings = Settings.from_env(Path(args.env_file) if args.env_file else None)
    except SystemExit as exc:
        log.error("config_error", detail=str(exc))
        return EXIT_CONFIG

    explicit_types = args.types is not None
    types = parse_types(args.types if explicit_types else ",".join(DEFAULT_TYPES))
    if types is None:
        log.error("config_error", detail=f"--types must be a subset of {list(JOB_TYPES)}")
        return EXIT_CONFIG
    # The video engine is loaded and checked BEFORE the GPU rule, because the rule reads needs_gpu.
    video_engine = None
    if "generate_video" in types:
        video_engine, reason = load_video_engine(args.video_engine, settings)
        if video_engine is None:
            if explicit_types:
                log.error("video_engine_unavailable", reason=reason)
                return EXIT_CONFIG
            log.warning("video_disabled", reason=reason, hint="images keep running; install ffmpeg to enable videos")
            types = tuple(t for t in types if t != "generate_video")
    tts_engine = talking_engine = None
    if "generate_talking" in types:
        from clipcart_local.talking_engines import load_talking_engines

        tts_engine, talking_engine, reason = load_talking_engines(args.tts_engine, args.talking_engine, settings)
        if tts_engine is None:
            if explicit_types:
                log.error("talking_engine_unavailable", reason=reason)
                return EXIT_CONFIG
            log.warning("talking_disabled", reason=reason, hint="other job types keep running")
            types = tuple(t for t in types if t != "generate_talking")
    if not types:
        log.error("config_error", detail="no job type left to claim")
        return EXIT_CONFIG
    gpu = needs_gpu(types, video_engine, tts_engine, talking_engine)
    if gpu:
        import torch

        if not torch.cuda.is_available():
            log.error("no_cuda", torch=torch.__version__)
            return EXIT_NO_GPU

    import socket

    schema = None if args.schema == "public" else args.schema

    def connect() -> Any:
        return db.connect(settings.database_url, schema)

    apply_priority()
    # A test run (one job id, or only test users' jobs) never shows up as an online worker and never sweeps.
    test_run = args.job_id is not None or args.user_email_like is not None
    hb = Heartbeat(connect, settings.worker_id, socket.gethostname(), types, info=heartbeat_info(args, gpu, video_engine))
    hb.disabled = test_run
    hb.start()
    lock = GpuLock()
    stop_file = Path(args.stop_file) if args.stop_file else None
    try:
        if gpu and not args.no_gpu_lock:  # a CPU-only analyzer never takes the GPU lock
            if not wait_for_gpu(lock, hb, stop, stop_file):
                return EXIT_OK
            hb.set("starting")
        return _serve(args, settings, stop, hb, stop_file, connect, types, gpu, test_run, video_engine,
                      tts_engine, talking_engine)
    except KeyboardInterrupt:  # second Ctrl-C during startup (GPU wait, connect, sweep, model load): same code as mid-job
        log.warning("startup_interrupted")
        return EXIT_INTERRUPTED
    finally:
        hb.stop()
        lock.release()


def heartbeat_info(args: Any, gpu: bool, video_engine: Any = None) -> dict[str, Any]:
    """The heartbeat's info column: the offload mode of a GPU worker, and (V3) what the video engine can do, which the
    web app reads to show and accept only the options every live video worker supports."""
    from clipcart_core.video.api import capabilities_of, engine_label

    info: dict[str, Any] = {}
    if gpu:
        info["offload"] = args.offload
    if video_engine is not None:
        info["videoEngine"] = {"engine": engine_label(video_engine), **capabilities_of(video_engine).to_json()}
    return info


def needs_gpu(types: tuple[str, ...], video_engine: Any = None, tts_engine: Any = None,
              talking_engine: Any = None) -> bool:
    """The one GPU rule: the CUDA check, the GPU lock and the heartbeat offload info follow it."""
    from clipcart_local.talking_engines import talking_needs_gpu

    return ("generate" in types
            or ("generate_video" in types and bool(getattr(video_engine, "needs_gpu", False)))
            or ("generate_talking" in types and talking_needs_gpu(tts_engine, talking_engine)))


def load_video_engine(override: str | None, settings: Any = None) -> tuple[Any, str | None]:
    """(engine, None) when the engine loads and its check passes, else (None, reason). A cheap import plus
    engine.check(); the heavy load() runs later in _serve."""
    from clipcart_core.video import registry
    from clipcart_core.video.api import VideoError

    for key in ("CLIPCART_FFMPEG", "CLIPCART_FFPROBE"):  # env file values (the process env wins)
        value = getattr(settings, key.lower().removeprefix("clipcart_"), None)
        if value and not os.environ.get(key):
            os.environ[key] = value
    # Settings.video_engine already has the process env over the env file (config.load_env).
    name = registry.engine_name(override, {"CLIPCART_VIDEO_ENGINE": getattr(settings, "video_engine", None) or ""}
                                if settings is not None else None)
    try:
        engine = registry.load_engine(name)
        engine.check()
    except ValueError as exc:
        return None, f"unknown_engine: {exc}"
    except VideoError as exc:
        return None, exc.reason
    log.info("video_engine_ready", engine=f"{engine.name}@{engine.version}", needsGpu=bool(engine.needs_gpu))
    return engine, None


def _serve(args: Any, settings: Any, stop: StopFlag, hb: Heartbeat, stop_file: Any, connect: Callable[[], Any],
           types: tuple[str, ...], gpu: bool, test_run: bool, video_engine: Any = None, tts_engine: Any = None,
           talking_engine: Any = None) -> int:
    """Startup checks, the startup sweep, model load, then the job loop."""
    from clipcart_local import db
    from clipcart_local.config import host_prefix
    from clipcart_local.storage import S3Storage

    def new_repo() -> db.PgRepo:
        return db.PgRepo(connect(), settings.worker_id, args.schema, only_job=args.job_id, types=types,
                         email_like=args.user_email_like)

    log.info("worker_starting", workerId=settings.worker_id, offload=args.offload, pollS=args.poll_seconds,
             types=list(types))
    # The database may be unreachable at startup (logon before Wi-Fi, laptop just woke): wait for it with the same
    # bounded backoff as the job loop instead of crashing.
    failures = 0
    while True:
        repo = None
        try:
            repo = _call_with_deadline(new_repo, CONNECT_DEADLINE_S)
            if args.no_wait_tables:
                missing = repo.missing_tables()
                if missing:
                    log.error("tables_missing", missing=missing)
                    return EXIT_CONFIG
            elif not wait_for_tables(repo, stop):
                return EXIT_OK
            reset = repo.reset_stale(host_prefix(), STALE_AFTER)
            break
        except Exception as exc:  # noqa: BLE001
            failures += 1
            wait_s = RECONNECT_BACKOFF_S[min(failures, len(RECONNECT_BACKOFF_S)) - 1]
            if failures <= 5 or failures % LOG_EVERY_N_FAILURES == 0:
                log.warning("db_unreachable", where="startup", error=type(exc).__name__, attempt=failures,
                            retryInS=wait_s)
            if repo is not None:
                _close_repo(repo)
            _interruptible_sleep(stop, wait_s, time.sleep)
            if stop.requested:
                return EXIT_OK
    if reset:
        log.warning("stale_jobs_reset", count=len(reset), jobIds=[str(r["id"]) for r in reset])
    # V4 code reads videos.kind/voice for both video types: on a DB without the talking migration it would fail every
    # video job, so a video worker refuses to start before its first claim (apply 0008_talking_videos first).
    if any(t in db.VIDEO_JOB_TYPES for t in types):
        from clipcart_local.talking_engines import schema_ready

        if not schema_ready(repo):
            log.error("schema_too_old", hint="apply the 0008_talking_videos migration: pnpm --filter web db:migrate")
            _close_repo(repo)
            return EXIT_CONFIG
    storage = S3Storage.from_settings(settings)
    sweeper = None
    # Housekeeping belongs to the generate or video worker; a CPU-only analyzer and test runs never sweep.
    # Two sweeping processes are harmless: every step is idempotent and uses SKIP LOCKED.
    if args.sweep_every_minutes > 0 and any(t in types for t in ("generate", *db.VIDEO_JOB_TYPES)) and not test_run:
        sweeper = IdleSweeper(connect, storage, me=settings.worker_id, every_s=args.sweep_every_minutes * 60,
                              state_path=default_state_path())
        sweeper.startup()  # fails overdue jobs before the first claim

    # Models per type: SDXL (+ faces) only for generate, the face models for analyze_photos, the video engine
    # for generate_video. A video-only worker loads neither SDXL nor the face models.
    try:
        if "generate" in types:
            engine, faces, load_ms = load_models(args.offload)
        elif "analyze_photos" in types or "face_compare" in types:
            engine, faces, load_ms = load_face_models()
        else:
            engine, faces, load_ms = None, None, 0
    except ModelsMissing as exc:
        log.error("models_missing", detail=str(exc), hint="fetch the weights (local_gpu/README.md, Setup)")
        _close_repo(repo)
        return EXIT_CONFIG
    if video_engine is not None or talking_engine is not None:  # a talking-only worker purges too
        purged = video_job.purge_video_tmp()
        if purged:
            log.info("video_tmp_purged", count=purged)
    if video_engine is not None:
        video_engine.load()
    if talking_engine is not None:
        talking_engine.load()
    rt = Runtime(repo=repo, storage=storage, engine=engine, faces=faces,
                 cold_start_ms=load_ms, deadline_s=args.deadline_seconds,
                 disabled_face_methods=frozenset(args.disabled_face_methods or ()),
                 video_engine=video_engine, video_deadline_s=args.video_deadline_seconds,
                 alive=getattr(hb, "touch", None), tts_engine=tts_engine, talking_engine=talking_engine)
    log.info("worker_ready", workerId=settings.worker_id, disabledFaceMethods=sorted(rt.disabled_face_methods))
    try:
        code = run_loop(rt, stop, poll_s=args.poll_seconds, once=args.once, max_jobs=args.max_jobs, reconnect=new_repo,
                        hooks=WorkerHooks(hb, sweeper, stop_file), gpu_check=cuda_healthy if gpu else None)
    except KeyboardInterrupt:
        code = EXIT_INTERRUPTED
    log.info("worker_stopped", exitCode=code, **rt.stats)
    try:
        rt.repo.conn.close()
    except Exception:  # noqa: BLE001
        pass
    return code


def entrypoint() -> None:
    sys.exit(main())


if __name__ == "__main__":
    entrypoint()
