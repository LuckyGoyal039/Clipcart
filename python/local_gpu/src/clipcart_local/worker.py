"""Local queue worker: claims `generate` (GPU) and `analyze_photos` (CPU) jobs from Postgres.

`generate` runs clipcart_core.run_job on the GPU; `analyze_photos` checks a character's photos on
the CPU (clipcart_local.analyze). `--types analyze_photos` is a CPU-only analyzer (no CUDA, no SDXL).

Loads the models ONCE at startup, then loops: claim one job (FOR UPDATE SKIP LOCKED), run it,
upload the WebP + 256 px thumbnail, record the result; poll every 2 s when the queue is empty.

Ctrl-C once: finish the current job, then exit. Ctrl-C twice: give the job back (waiting) and exit.
Logs are JSON lines on stderr (structlog, no prompt text). Secrets are never logged.
"""

from __future__ import annotations

import argparse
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

from clipcart_local import analyze, policy
from clipcart_local.db import JOB_TYPES, LostLock
from clipcart_local.policy import Failure
from clipcart_local.progress import ProgressWriter
from clipcart_local.storage import Storage, StorageError, make_thumbnail

EXIT_OK = 0
EXIT_CONFIG = 3
EXIT_NO_GPU = 4
EXIT_RETIRED = 5
EXIT_INTERRUPTED = 41

DEFAULT_OFFLOAD = "group"
DEFAULT_DEADLINE_S = 900.0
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

    _safe_progress(progress, "loading_model", jlog)  # models are already resident; this is the hand-off to the GPU
    outcome = run_job(
        policy.build_request(gen),
        reference,
        engine=rt.engine,
        faces=rt.faces,
        request_id=job.get("request_id") or str(job["id"]),
        cold_start_ms=rt.cold_start_ms,
        gpu_type=rt.gpu_type,
        deadline=Deadline(rt.deadline_s),
        # run_job reports "done" before we upload; the worker writes done itself in finish_success.
        on_stage=lambda stage, p: None if stage == "done" else progress(stage, p),
        rate_usd_s=Decimal(0),
        pipeline="local",
    )
    if outcome["status"] != "succeeded":
        failure = Failure.from_outcome_error(outcome["error"] or {})
        retire = bool(outcome.get("retire")) and failure.reason == "cuda_error"
        res = _fail(rt, job, gen["id"], failure, jlog)
        return JobResult(res.status, failure, retire)

    result = outcome["result"]
    webp: bytes = outcome["imageWebp"]
    _safe_progress(progress, "uploading", jlog)
    ikey = policy.image_key(gen["user_id"], gen["character_id"], gen["id"], 0)
    tkey = policy.thumb_key(gen["user_id"], gen["character_id"], gen["id"], 0)
    try:
        thumb, _, _ = make_thumbnail(webp)
        rt.storage.put(ikey, webp, "image/webp")
        rt.storage.put(tkey, thumb, "image/webp")
    except StorageError as exc:
        jlog.warning("upload_failed", error=str(exc))
        return _fail(rt, job, gen["id"], policy.storage_failure("upload_failed"), jlog)

    arcface = (result.get("scores") or {}).get("arcface")
    image_row = {
        "position": 0,
        "seed": int(result["seed"]),
        "storage_key": ikey,
        "thumb_key": tkey,
        "width": int(result["image"]["width"]),
        "height": int(result["image"]["height"]),
        "face_detected": bool(result["faceDetected"]),
        "arcface_score": float(arcface) if arcface is not None else None,
    }
    timings = result["timings"]
    stats = {
        "runMs": int(timings["runMs"]),
        "coldStartMs": int(timings["coldStartMs"]),
        "gpuType": rt.gpu_type,
        "jobResult": {
            "generationId": str(gen["id"]),
            "storageKey": ikey,
            "thumbKey": tkey,
            "seed": int(result["seed"]),
            "faceDetected": bool(result["faceDetected"]),
            "arcface": image_row["arcface_score"],
            "runMs": int(timings["runMs"]),
            "stagesMs": timings.get("stagesMs") or {},
            "warnings": list(result.get("warnings") or []),
            "diagnostics": dict(result.get("diagnostics") or {}),
        },
    }
    rt.repo.finish_success(job, gen, image_row, stats)
    rt.cold_start_ms = 0  # only the first job after startup pays the model load
    rt.stats["succeeded"] += 1
    jlog.info("job_succeeded", durationMs=stats["runMs"], arcface=image_row["arcface_score"],
              faceDetected=image_row["face_detected"], peakVramMb=stats["jobResult"]["diagnostics"].get("peakVramMb"))
    return JobResult("succeeded")


def _safe_progress(progress: ProgressWriter, stage: str, jlog: Any) -> None:
    try:
        progress.update(stage)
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


def _unknown(rt: Runtime, job: dict[str, Any]) -> JobResult:
    f = Failure("VALIDATION_FAILED", "unknown_job_type", f"This worker cannot run {str(job.get('type'))[:40]!r} jobs.", False)
    return _fail(rt, job, None, f, log.bind(jobId=str(job["id"]), jobType=str(job.get("type"))))


# The single dispatch point: other job types register here (one line each), never a second branch.
HANDLERS: dict[str, Callable[[Runtime, dict[str, Any]], JobResult]] = {
    "generate": process_job,
    "analyze_photos": analyze.process_analyze,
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
             sleep: Callable[[float], None] = time.sleep, reconnect: Callable[[], Any] | None = None) -> int:
    """Claim and run jobs until stopped. `once`: return after the first job (or immediately when the queue is empty)."""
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
            _interruptible_sleep(stop, poll_s, sleep)
            continue
        gid = (job.get("payload") or {}).get("generationId")
        try:
            res = HANDLERS.get(job["type"], _unknown)(rt, job)
        except KeyboardInterrupt:
            log.warning("job_aborted", jobId=str(job["id"]))
            try:
                rt.repo.release(job, gid)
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
                _fail(rt, job, gid, policy.worker_failure(), log)
            except Exception as exc2:  # noqa: BLE001
                log.error("fail_write_failed", error=type(exc2).__name__)
            res = JobResult("failed")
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


DEFAULT_TYPES: tuple[str, ...] = ("generate", "analyze_photos")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="clipcart-local-worker", description=__doc__.splitlines()[0])
    p.add_argument("--once", action="store_true", help="process at most one job, then exit (0 if the queue was empty)")
    p.add_argument("--max-jobs", type=int, default=None, help="exit after this many jobs")
    p.add_argument("--poll-seconds", type=float, default=2.0, help="idle poll interval (default 2)")
    p.add_argument("--offload", choices=["none", "model", "group", "sequential"], default=DEFAULT_OFFLOAD,
                   help=f"low-VRAM placement (default {DEFAULT_OFFLOAD}; see local_gpu/README.md)")
    p.add_argument("--deadline-seconds", type=float, default=DEFAULT_DEADLINE_S, help="soft deadline per image")
    p.add_argument("--env-file", default=None, help="env file (default CLIPCART_ENV_FILE or <repo>/.env.local)")
    p.add_argument("--types", default=",".join(DEFAULT_TYPES),
                   help="job types to claim, comma separated (default generate,analyze_photos; "
                        "'analyze_photos' alone = CPU-only analyzer: no CUDA, no SDXL)")
    p.add_argument("--job-id", default=None, help="only claim this job id (testing)")
    p.add_argument("--user-email-like", default=None,
                   help="only claim jobs of users whose email matches this SQL LIKE pattern (testing)")
    p.add_argument("--schema", default="public", help=argparse.SUPPRESS)  # throwaway test schema only
    p.add_argument("--no-wait-tables", action="store_true", help="exit instead of waiting when tables are missing")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    from pathlib import Path

    from clipcart_local import db
    from clipcart_local.config import Settings, host_prefix
    from clipcart_local.storage import S3Storage

    stop = StopFlag()
    stop.install()
    try:
        settings = Settings.from_env(Path(args.env_file) if args.env_file else None)
    except SystemExit as exc:
        log.error("config_error", detail=str(exc))
        return EXIT_CONFIG

    types = parse_types(args.types)
    if types is None:
        log.error("config_error", detail=f"--types must be a subset of {list(JOB_TYPES)}")
        return EXIT_CONFIG
    gpu = "generate" in types
    if gpu:
        import torch

        if not torch.cuda.is_available():
            log.error("no_cuda", torch=torch.__version__)
            return EXIT_NO_GPU

    def new_repo() -> db.PgRepo:
        return db.PgRepo(db.connect(settings.database_url, None if args.schema == "public" else args.schema),
                         settings.worker_id, args.schema, only_job=args.job_id, types=types,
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

    engine, faces, load_ms = load_models(args.offload) if gpu else load_face_models()
    rt = Runtime(repo=repo, storage=S3Storage.from_settings(settings), engine=engine, faces=faces,
                 cold_start_ms=load_ms, deadline_s=args.deadline_seconds)
    log.info("worker_ready", workerId=settings.worker_id)
    try:
        code = run_loop(rt, stop, poll_s=args.poll_seconds, once=args.once, max_jobs=args.max_jobs, reconnect=new_repo)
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
