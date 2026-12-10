"""generate_video jobs: one still image -> one mp4 through the configured video engine (plug-in).

The engine only writes the mp4. This module does everything around it, once, for every engine:
load the source, validate the output (ffprobe), make the poster and its thumbnail, upload, and
record the result. Logs carry ids, codes and timings, never the prompt.
"""

from __future__ import annotations

import io
import re
import shutil
import tempfile
import time
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any

from clipcart_core.log import get_logger
from clipcart_core.timing import Deadline
from clipcart_core.video import api as vapi
from clipcart_core.video import ffmpeg, prepare

from clipcart_local import policy
from clipcart_local.db import LostLock
from clipcart_local.policy import Failure
from clipcart_local.progress import ProgressWriter
from clipcart_local.service import clipcart_dir
from clipcart_local.storage import StorageError, StorageNotFound, make_thumbnail
from clipcart_local.videos_db import VideoRepo

if TYPE_CHECKING:
    from clipcart_local.worker import JobResult, Runtime

log = get_logger(component="clipcart-local-worker")

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
FINAL_STATUSES = ("canceled", "succeeded", "failed")
POSTER_QUALITY = 85
TMP_MAX_AGE_S = 24 * 3600


def video_tmp_root() -> Path:
    return clipcart_dir() / "video-tmp"


def purge_video_tmp(root: Path | None = None, max_age_s: float = TMP_MAX_AGE_S, now: float | None = None) -> int:
    """Delete video-tmp/* folders older than a day (left over from a crash mid-encode). Returns the count."""
    root = root or video_tmp_root()
    if not root.is_dir():
        return 0
    now = time.time() if now is None else now
    n = 0
    for child in root.iterdir():
        try:
            if now - child.stat().st_mtime < max_age_s:
                continue
            if child.is_dir():
                shutil.rmtree(child, ignore_errors=True)
            else:
                child.unlink(missing_ok=True)
            n += 1
        except OSError:
            continue
    return n


def _repo(rt: Runtime) -> Any:
    if rt.video_repo is not None:
        return rt.video_repo(rt)
    return VideoRepo(rt.repo.conn, rt.repo.worker_id)


def _video_id(job: dict[str, Any]) -> str | None:
    payload = job.get("payload") if isinstance(job.get("payload"), dict) else {}
    vid = payload.get("videoId")
    return vid if isinstance(vid, str) and _UUID.match(vid) else None


def failure_of(err: vapi.VideoError) -> Failure:
    return Failure(err.code, err.reason, str(err.message)[:500], bool(err.retryable))


def _fail(rt: Runtime, repo: Any, job: dict[str, Any], video_id: Any, failure: Failure, jlog: Any) -> JobResult:
    from clipcart_local.worker import JobResult

    decision = policy.decide_retry(failure, int(job.get("attempts") or 0), int(job.get("max_attempts") or 3))
    status = repo.finish_failure(job, video_id, failure, decision.delay)
    rt.stats["retried" if status == "waiting" else "failed"] += 1
    jlog.warning("job_failed", code=failure.code, reason=failure.reason, retryable=failure.retryable, jobStatus=status,
                 retryInS=int(decision.delay.total_seconds()) if decision.delay else None)
    return JobResult(status, failure)


def fail(rt: Runtime, job: dict[str, Any], failure: Failure, jlog: Any = None) -> JobResult:
    """run_loop's crash path (worker.fail_job): fail or retry the job AND its video."""
    jlog = jlog or log.bind(jobId=str(job["id"]), videoId=str(_video_id(job)))
    return _fail(rt, _repo(rt), job, _video_id(job), failure, jlog)


def _safe_progress(progress: ProgressWriter, stage: str, jlog: Any, p: int = 0) -> None:
    try:
        progress.update(stage, p)
    except Exception as exc:  # noqa: BLE001 - a progress write never fails a job
        jlog.warning("progress_write_failed", stage=stage, error=type(exc).__name__)


def process_video(rt: Runtime, job: dict[str, Any]) -> JobResult:
    """Run one claimed generate_video job to a final DB state. LostLock and KeyboardInterrupt propagate."""
    from clipcart_local.worker import JobResult

    repo = _repo(rt)
    vid = _video_id(job)
    jlog = log.bind(jobId=str(job["id"]), videoId=str(vid), requestId=job.get("request_id") or str(job["id"]),
                    attempt=int(job.get("attempts") or 0), jobType="generate_video")
    if vid is None:
        return _fail(rt, repo, job, None, policy.video_payload_failure(), jlog)
    video = repo.load_video(vid)
    if video is None:
        return _fail(rt, repo, job, None, policy.missing_video_failure(), jlog)
    jlog = jlog.bind(userId=str(video["user_id"]))
    if video.get("status") in FINAL_STATUSES:
        repo.finish_skipped(job, f"video_{video['status']}")
        jlog.info("job_skipped", videoStatus=video["status"])
        return JobResult("skipped")
    if video.get("kind", "animate") != "animate":  # a talking row on an animate job: never animate a script
        return _fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
    engine = rt.video_engine
    if engine is None:
        return _fail(rt, repo, job, vid, failure_of(vapi.EngineUnavailable("engine_not_loaded")), jlog)
    label = vapi.engine_label(engine)
    started = False

    def write(stage: str, p: int) -> None:
        nonlocal started
        if not started:  # the first write also sets status=running, started_at, queue_ms, engine
            repo.mark_started(vid, stage, p, label, rt.gpu_type)
            started = True
        else:
            repo.write_progress(vid, stage, p)
        if rt.alive is not None:  # a progress write that went through: the job (and the DB) are alive
            rt.alive()

    progress = ProgressWriter(write, min_interval=rt.progress_interval, clock=rt.clock, mapper=policy.video_progress)
    progress.update("preparing")

    # 3a. What the user asked for (V3 settings jsonb; {} on a V2 row). A tampered row is final.
    try:
        req, end_ref = vapi.parse_request(video)
    except ValueError:
        jlog.info("job_claimed", engine=label)
        return _fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
    # enums and ints only (never the prompt)
    jlog.info("job_claimed", engine=label, camera=req.camera, intensity=req.intensity, endFrame=end_ref is not None)

    # 3b. Can this engine make it? The web app checks the published capabilities too; this is the last word, and it
    # runs before any download. An engine without intensity renders the default strength.
    bad = vapi.capabilities_of(engine).unsupported(req, end_ref is not None)
    if set(bad) - {"intensity"}:
        jlog.warning("unsupported_setting", fields=bad)
        return _fail(rt, repo, job, vid, policy.unsupported_setting_failure(), jlog)
    if "intensity" in bad:
        jlog.info("intensity_ignored", intensity=req.intensity)
        req = replace(req, intensity=vapi.DEFAULT_INTENSITY)

    # 3c. The source row was deleted (its FK set to null): never animate it, even if its file is still there.
    if (video["source_kind"] == "generation_image" and video.get("source_image_id") is None) or (
            video["source_kind"] == "character_photo" and video.get("source_photo_id") is None):
        return _fail(rt, repo, job, vid, policy.source_missing_failure(), jlog)
    # 3d. The end frame: its row must still exist and belong to this video's user and character (a lookup, before
    # any download; the storage key comes from the live row, never from settings).
    end_key = None
    if end_ref is not None:
        end_key = repo.load_end_source(video, end_ref)
        if end_key is None:
            return _fail(rt, repo, job, vid, policy.end_source_missing_failure(), jlog)
    try:
        data = rt.storage.get(video["source_storage_key"])
    except StorageNotFound:
        return _fail(rt, repo, job, vid, policy.source_missing_failure(), jlog)
    except StorageError as exc:
        jlog.warning("source_download_failed", error=str(exc))
        return _fail(rt, repo, job, vid, policy.video_storage_failure("source_download_failed"), jlog)
    end_data = None
    if end_key is not None:
        try:
            end_data = rt.storage.get(end_key)
        except StorageNotFound:
            return _fail(rt, repo, job, vid, policy.end_source_missing_failure(), jlog)
        except StorageError as exc:
            jlog.warning("end_source_download_failed", error=str(exc))
            return _fail(rt, repo, job, vid, policy.video_storage_failure("end_source_download_failed"), jlog)
    try:
        image = prepare.load_source(data)
    except vapi.VideoError as err:
        return _fail(rt, repo, job, vid, policy.source_invalid_failure(err.reason), jlog)
    if end_data is not None:
        try:
            req = replace(req, end_image=prepare.load_source(end_data))
        except vapi.VideoError as err:
            return _fail(rt, repo, job, vid, policy.source_invalid_failure("end_" + err.reason), jlog)

    tmp_root = video_tmp_root()
    tmp_root.mkdir(parents=True, exist_ok=True)
    # ignore_cleanup_errors: on Windows a file still held by a dying ffmpeg must not turn a finished job into a crash.
    with tempfile.TemporaryDirectory(dir=tmp_root, prefix="v-", ignore_cleanup_errors=True) as td:
        tmp = Path(td)
        try:
            settings = engine.plan(image.width, image.height, req)
        except ValueError:
            return _fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
        ctx = vapi.RunContext(
            on_progress=lambda stage, f: _safe_progress(progress, stage, jlog, int(max(0.0, min(1.0, f)) * 100)),
            deadline=Deadline(rt.video_deadline_s),
            should_stop=lambda: False,  # V2 cancels queued videos only; touch() below catches cancel/erase
            tmp_dir=tmp,
        )
        _safe_progress(progress, "loading_model", jlog)
        t0 = time.perf_counter()
        try:
            vf = engine.make_video(image, str(video["prompt"]), settings, tmp / "video.mp4", ctx)
        except vapi.VideoStopped:
            raise LostLock(job["id"]) from None
        except vapi.VideoError as err:
            if isinstance(err, vapi.EngineFailed):
                jlog.warning("engine_failed", reason=err.reason, detail=str(err.__cause__ or "")[-500:])
            return _fail(rt, repo, job, vid, failure_of(err), jlog)
        run_ms = int((time.perf_counter() - t0) * 1000)

        # 7. Validate (every engine): h264, yuv420p, the planned size and duration, faststart, size cap.
        try:
            info = ffmpeg.probe(vf.path)
            faststart = ffmpeg.moov_before_mdat(vf.path)
        except (vapi.VideoError, OSError):
            return _fail(rt, repo, job, vid, policy.video_output_invalid(), jlog)
        problems = ffmpeg.output_problems(info, settings.width, settings.height, settings.fps,
                                          settings.frames / settings.fps, faststart, vapi.MAX_VIDEO_BYTES)
        if problems:
            jlog.warning("output_invalid", problems=problems)
            return _fail(rt, repo, job, vid, policy.video_output_invalid(), jlog)

        # 8. Poster (full size, q85) and its 256 px thumbnail.
        try:
            png = tmp / "poster.png"
            ffmpeg.extract_poster(vf.path, png)
            poster, thumb = _posters(png)
        except vapi.VideoError as err:
            return _fail(rt, repo, job, vid, failure_of(err), jlog)
        mp4 = vf.path.read_bytes()

        # 9. Upload, only while the job and the video are still ours (touch raises LostLock otherwise).
        _safe_progress(progress, "uploading", jlog)
        progress.flush()
        repo.touch(job, vid)
        keys = {
            "video": policy.video_key(video["user_id"], video["character_id"], vid),
            "poster": policy.poster_key(video["user_id"], video["character_id"], vid),
            "thumb": policy.poster_thumb_key(video["user_id"], video["character_id"], vid),
        }
        uploaded: list[str] = []
        try:
            for key, body, ctype in ((keys["video"], mp4, "video/mp4"), (keys["poster"], poster, "image/webp"),
                                     (keys["thumb"], thumb, "image/webp")):
                rt.storage.put(key, body, ctype)
                uploaded.append(key)
        except StorageError as exc:
            jlog.warning("upload_failed", error=str(exc))
            # Nothing half-uploaded stays behind: a retry uploads all three again, and a final failure or a cancel
            # while the retry waits would otherwise leave the mp4 under a row that never points at it.
            _delete_quietly(rt, uploaded, jlog)
            return _fail(rt, repo, job, vid, policy.video_storage_failure("upload_failed"), jlog)

        stats = {
            "jobResult": {"videoId": str(vid), "storageKey": keys["video"], "posterKey": keys["poster"],
                          "thumbKey": keys["thumb"], "engine": label, "runMs": run_ms, "bytes": len(mp4),
                          "width": vf.width, "height": vf.height, "fps": vf.fps, "frames": vf.frames},
            "video": {"storage_key": keys["video"], "poster_key": keys["poster"], "thumb_key": keys["thumb"],
                      "width": vf.width, "height": vf.height, "fps": vf.fps, "frames": vf.frames,
                      "duration_ms": vf.duration_ms, "size_bytes": len(mp4), "run_ms": run_ms, "engine": label,
                      "gpu_type": rt.gpu_type},
        }
        try:
            repo.finish_success(job, vid, stats)
        except LostLock:
            _delete_quietly(rt, uploaded, jlog)  # canceled, erased or deleted meanwhile: leave nothing behind
            raise
    rt.stats["succeeded"] += 1
    jlog.info("job_succeeded", engine=label, runMs=run_ms, bytes=len(mp4), width=vf.width, height=vf.height)
    return JobResult("succeeded")


def _delete_quietly(rt: Runtime, keys: list[str], jlog: Any) -> None:
    """Best-effort delete of this attempt's uploads; a failing delete never replaces the real outcome."""
    for key in keys:
        try:
            rt.storage.delete(key)
        except Exception as exc:  # noqa: BLE001
            jlog.warning("cleanup_delete_failed", error=type(exc).__name__)


def _posters(png: Path) -> tuple[bytes, bytes]:
    from PIL import Image

    with Image.open(png) as im:
        im.load()
        rgb = im.convert("RGB")
    buf = io.BytesIO()
    rgb.save(buf, format="WEBP", quality=POSTER_QUALITY, method=4)
    poster = buf.getvalue()
    thumb, _, _ = make_thumbnail(poster)
    return poster, thumb
