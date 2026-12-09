"""Local queue worker: claims `generate` (GPU), `analyze_photos` (CPU) and `generate_video` jobs from Postgres.

`generate` runs clipcart_core.run_job on the GPU; `analyze_photos` checks a character's photos on
the CPU (clipcart_local.analyze). `--types analyze_photos` is a CPU-only analyzer (no CUDA, no SDXL).
`generate_video` runs the configured video engine (clipcart_core.video, CLIPCART_VIDEO_ENGINE); with the
placeholder (kenburns, needs_gpu=False) `--types generate_video` never touches CUDA or the GPU lock.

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

from clipcart_core.job import run_job
from clipcart_core.log import get_logger
from clipcart_core.timing import Deadline

from clipcart_local import analyze, policy, video_job
from clipcart_local.db import JOB_TYPES, LostLock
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
    video_engine: Any = None  # clipcart_core.video engine (generate_video), checked and loaded at startup
    video_deadline_s: float = DEFAULT_VIDEO_DEADLINE_S
    video_repo: Callable[[Any], Any] | None = None  # tests: Runtime -> VideoRepo-like; default VideoRepo(repo.conn)
    stats: dict[str, int] = field(default_factory=lambda: {"succeeded": 0, "failed": 0, "retried": 0})


@dataclass(frozen=True)
class JobResult:
    status: str  # succeeded | failed | waiting | skipped
    failure: Failure | None = None
    retire: bool = False


def process_job(rt: Runtime, job: dict[str, Any]) -> JobResult:
    """Run one claimed job to a final DB state. KeyboardInterrupt propagates (the caller releases the job)."""
    payload = job.get("payload") or {}
    gid = payload.get("generationId") if isinstance(payload, dict) else None
    jlog = log.bind(jobId=str(job["id"]), generationId=str(gid), requestId=job.get("request_id") or str(job["id"]),
                    attempt=int(job.get("attempts") or 0))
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

    # One writer for the whole job, so every generations write (claim included) is <= 1 per second.
    progress = ProgressWriter(write, min_interval=rt.progress_interval, clock=rt.clock)
    progress.update("starting_gpu")
    jlog.info("job_claimed")

    photo = rt.repo.reference_photo(gen["character_id"])
    if photo is None:
        return _fail(rt, job, gen["id"], policy.missing_reference_failure(), jlog)
    try:
        reference = rt.storage.get(photo["storage_key"])
    except StorageError as exc:
        jlog.warning("reference_download_failed", error=str(exc))
        return _fail(rt, job, gen["id"], policy.storage_failure("reference_download_failed"), jlog)

    return _generate_images(rt, job, gen, reference, progress, jlog)


def _generate_images(rt: Runtime, job: dict[str, Any], gen: dict[str, Any], reference: bytes,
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
        )
        cold = 0
        if outcome["status"] != "succeeded":
            failure = Failure.from_outcome_error(outcome["error"] or {})
            retire = bool(outcome.get("retire")) and failure.reason == "cuda_error"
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
    gid = payload.get("generationId") if job.get("type") == "generate" else None
    return _fail(rt, job, gid, failure, jlog)


def _unknown(rt: Runtime, job: dict[str, Any]) -> JobResult:
    f = Failure("VALIDATION_FAILED", "unknown_job_type", f"This worker cannot run {str(job.get('type'))[:40]!r} jobs.", False)
    return _fail(rt, job, None, f, log.bind(jobId=str(job["id"]), jobType=str(job.get("type"))))


# The single dispatch point: other job types register here (one line each), never a second branch.
HANDLERS: dict[str, Callable[[Runtime, dict[str, Any]], JobResult]] = {
    "generate": process_job,
    "analyze_photos": analyze.process_analyze,
    "generate_video": video_job.process_video,
}

# Job types whose subject row is not a generation register their crash handler here (fail_job).
FAILERS: dict[str, Callable[[Runtime, dict[str, Any], Failure, Any], JobResult]] = {
    "generate_video": video_job.fail,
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


def run_loop(rt: Runtime, stop: StopFlag, *, poll_s: float = 2.0, once: bool = False, max_jobs: int | None = None,
             sleep: Callable[[float], None] = time.sleep, reconnect: Callable[[], Any] | None = None,
             hooks: Any = None) -> int:
    """Claim and run jobs until stopped. `once`: return after the first job (or immediately when the queue is empty).

    `hooks` (service.WorkerHooks): busy(job) before a job, done(job, stop) after it, idle(stop) on an empty queue."""
    done = 0
    while not stop.requested:
        try:
            job = rt.repo.claim()
        except Exception as exc:  # noqa: BLE001 - DB hiccup (Neon pooler drop): reconnect and keep going
            log.warning("claim_failed", error=type(exc).__name__)
            if reconnect is None:
                raise
            _interruptible_sleep(stop, 10.0, sleep)
            try:
                rt.repo = reconnect()
            except Exception as exc2:  # noqa: BLE001
                log.warning("reconnect_failed", error=type(exc2).__name__)
            continue
        if job is None:
            if once:
                return EXIT_OK
            if hooks is not None:
                hooks.idle(stop)
            _interruptible_sleep(stop, poll_s, sleep)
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
            res = JobResult("failed")
        if hooks is not None:
            hooks.done(job, stop)
        done += 1
        if res.retire:
            log.error("worker_retiring", reason="cuda_error", hint="restart the worker")
            return EXIT_RETIRED
        if once or (max_jobs is not None and done >= max_jobs):
            return EXIT_OK
    return EXIT_OK


def _interruptible_sleep(stop: StopFlag, seconds: float, sleep: Callable[[float], None]) -> None:
    end = time.monotonic() + seconds
    while not stop.requested:
        left = end - time.monotonic()
        if left <= 0:
            return
        sleep(min(0.25, left))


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
        raise SystemExit(f"models not ready in {models_dir}: {list(status.problems[:3])}")
    t0 = time.perf_counter()
    faces = InsightFaceAnalyzer(models_dir)
    engine = SdxlInstantIdEngine.load(models_dir, "cuda", dtype=torch.float16, offload=offload)
    ms = int((time.perf_counter() - t0) * 1000)
    log.info("models_loaded", durationMs=ms, offload=offload, gpu=torch.cuda.get_device_name(0),
             vramMb=int(torch.cuda.memory_allocated() // 2**20))
    return engine, faces, ms


def load_face_models() -> tuple[None, Any, int]:
    """CPU-only analyzer mode: the face models only (onnxruntime CPU); no torch CUDA, no SDXL."""
    from clipcart_core import weights
    from clipcart_core.face import InsightFaceAnalyzer, face_models_present

    models_dir = weights.default_models_dir()
    if not face_models_present(models_dir):
        raise SystemExit(f"face models missing in {models_dir}")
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


DEFAULT_TYPES: tuple[str, ...] = ("generate", "analyze_photos", "generate_video")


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
                   help="job types to claim, comma separated (default generate,analyze_photos,generate_video; "
                        "'analyze_photos' alone = CPU-only analyzer: no CUDA, no SDXL; 'generate_video' alone with "
                        "a CPU engine = video-only: no CUDA, no GPU lock). With the default, a video engine that "
                        "fails its check only drops generate_video (warning video_disabled).")
    p.add_argument("--video-engine", default=None,
                   help="video engine for generate_video (default: CLIPCART_VIDEO_ENGINE, else kenburns)")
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
    gpu = needs_gpu(types, video_engine)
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
    hb = Heartbeat(connect, settings.worker_id, socket.gethostname(), types,
                   info={"offload": args.offload} if gpu else {})
    hb.disabled = test_run
    hb.start()
    lock = GpuLock()
    stop_file = Path(args.stop_file) if args.stop_file else None
    try:
        if gpu and not args.no_gpu_lock:  # a CPU-only analyzer never takes the GPU lock
            if not wait_for_gpu(lock, hb, stop, stop_file):
                return EXIT_OK
            hb.set("starting")
        return _serve(args, settings, stop, hb, stop_file, connect, types, gpu, test_run, video_engine)
    finally:
        hb.stop()
        lock.release()


def needs_gpu(types: tuple[str, ...], video_engine: Any = None) -> bool:
    """The one GPU rule: the CUDA check, the GPU lock and the heartbeat offload info follow it."""
    return "generate" in types or ("generate_video" in types and bool(getattr(video_engine, "needs_gpu", False)))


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
           types: tuple[str, ...], gpu: bool, test_run: bool, video_engine: Any = None) -> int:
    """Startup checks, the startup sweep, model load, then the job loop."""
    from clipcart_local import db
    from clipcart_local.config import host_prefix
    from clipcart_local.storage import S3Storage

    def new_repo() -> db.PgRepo:
        return db.PgRepo(connect(), settings.worker_id, args.schema, only_job=args.job_id, types=types,
                         email_like=args.user_email_like)

    repo = new_repo()
    log.info("worker_starting", workerId=settings.worker_id, offload=args.offload, pollS=args.poll_seconds,
             types=list(types))
    if args.no_wait_tables:
        missing = repo.missing_tables()
        if missing:
            log.error("tables_missing", missing=missing)
            return EXIT_CONFIG
    elif not wait_for_tables(repo, stop):
        return EXIT_OK
    reset = repo.reset_stale(host_prefix(), STALE_AFTER)
    if reset:
        log.warning("stale_jobs_reset", count=len(reset), jobIds=[str(r["id"]) for r in reset])
    storage = S3Storage.from_settings(settings)
    sweeper = None
    # Housekeeping belongs to the generate or video worker; a CPU-only analyzer and test runs never sweep.
    # Two sweeping processes are harmless: every step is idempotent and uses SKIP LOCKED.
    if args.sweep_every_minutes > 0 and ("generate" in types or "generate_video" in types) and not test_run:
        sweeper = IdleSweeper(connect, storage, me=settings.worker_id, every_s=args.sweep_every_minutes * 60,
                              state_path=default_state_path())
        sweeper.startup()  # fails overdue jobs before the first claim

    # Models per type: SDXL (+ faces) only for generate, the face models for analyze_photos, the video engine
    # for generate_video. A video-only worker loads neither SDXL nor the face models.
    if "generate" in types:
        engine, faces, load_ms = load_models(args.offload)
    elif "analyze_photos" in types:
        engine, faces, load_ms = load_face_models()
    else:
        engine, faces, load_ms = None, None, 0
    if video_engine is not None:
        purged = video_job.purge_video_tmp()
        if purged:
            log.info("video_tmp_purged", count=purged)
        video_engine.load()
    rt = Runtime(repo=repo, storage=storage, engine=engine, faces=faces,
                 cold_start_ms=load_ms, deadline_s=args.deadline_seconds,
                 disabled_face_methods=frozenset(args.disabled_face_methods or ()),
                 video_engine=video_engine, video_deadline_s=args.video_deadline_seconds)
    log.info("worker_ready", workerId=settings.worker_id, disabledFaceMethods=sorted(rt.disabled_face_methods))
    try:
        code = run_loop(rt, stop, poll_s=args.poll_seconds, once=args.once, max_jobs=args.max_jobs, reconnect=new_repo,
                        hooks=WorkerHooks(hb, sweeper, stop_file))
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
