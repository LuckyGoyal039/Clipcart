"""generate_talking jobs: one still image + a script -> speech (TTS plug-in) -> one talking mp4 (talking plug-in).

The plug-ins only write the wav and the mp4. This module does everything around them, once, for every engine:
load the source, re-check the script, check the wav, validate the mp4 and its audio, make the poster, upload
the same three objects as a V2 video (video.mp4, poster.webp, poster-thumb.webp; the wav is not stored), and
record the result. Logs carry ids, codes, the voice slot, the script's code-point length and timings, never
the script.

Built on V2's video_job helpers (_video_id, _fail, failure_of, _safe_progress, _posters, video_tmp_root), so
failure, retry and crash handling are the generate_video rules. Not registered as a worker handler yet: that
needs the talking migration and the worker wiring (V4 phase B). Until then the Runtime has no tts_engine or
talking_engine fields, so they are read with getattr.
"""

from __future__ import annotations

import tempfile
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from clipcart_core.log import get_logger
from clipcart_core.talking import av
from clipcart_core.talking import voices as tvoices
from clipcart_core.talking.api import TtsSettings, VoiceUnavailable
from clipcart_core.talking.script import prepare_script
from clipcart_core.talking.wav import check_wav
from clipcart_core.timing import Deadline
from clipcart_core.video import api as vapi
from clipcart_core.video import ffmpeg, prepare

from clipcart_local import policy, talking_policy, video_job
from clipcart_local.db import LostLock
from clipcart_local.progress import ProgressWriter
from clipcart_local.storage import StorageError, StorageNotFound
from clipcart_local.talking_db import TalkingRepo

if TYPE_CHECKING:
    from clipcart_local.worker import JobResult, Runtime

log = get_logger(component="clipcart-local-worker")

JOB_TYPE = "generate_talking"


def _repo(rt: Runtime) -> Any:
    if rt.video_repo is not None:  # tests: one fake repo serves both kinds
        return rt.video_repo(rt)
    return TalkingRepo(rt.repo.conn, rt.repo.worker_id)


def process_talking(rt: Runtime, job: dict[str, Any]) -> JobResult:
    """Run one claimed generate_talking job to a final DB state. LostLock and KeyboardInterrupt propagate."""
    from clipcart_local.worker import JobResult

    repo = _repo(rt)
    vid = video_job._video_id(job)
    jlog = log.bind(jobId=str(job["id"]), videoId=str(vid), requestId=job.get("request_id") or str(job["id"]),
                    attempt=int(job.get("attempts") or 0), jobType=JOB_TYPE)
    fail = video_job._fail
    if vid is None:
        return fail(rt, repo, job, None, policy.video_payload_failure(), jlog)
    video = repo.load_video(vid)
    if video is None:
        return fail(rt, repo, job, None, policy.missing_video_failure(), jlog)
    jlog = jlog.bind(userId=str(video["user_id"]))
    if video.get("status") in video_job.FINAL_STATUSES:
        repo.finish_skipped(job, f"video_{video['status']}")
        jlog.info("job_skipped", videoStatus=video["status"])
        return JobResult("skipped")
    if video.get("kind") != "talking":  # an animate row on a talking job: never speak a prompt
        return fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
    tts = getattr(rt, "tts_engine", None)
    talker = getattr(rt, "talking_engine", None)
    if tts is None or talker is None:
        return fail(rt, repo, job, vid, video_job.failure_of(vapi.EngineUnavailable("engine_not_loaded")), jlog)
    label, tts_label = vapi.engine_label(talker), vapi.engine_label(tts)
    started = False

    def write(stage: str, p: int) -> None:
        nonlocal started
        if not started:  # the first write also sets status=running, started_at, queue_ms, engine
            repo.mark_started(vid, stage, p, label, rt.gpu_type)
            started = True
        else:
            repo.write_progress(vid, stage, p)

    progress = ProgressWriter(write, min_interval=rt.progress_interval, clock=rt.clock,
                              mapper=talking_policy.talking_progress)
    progress.update("preparing")
    jlog.info("job_claimed", engine=label, ttsEngine=tts_label)

    # The source row was deleted (its FK set to null): never use it, even if its file is still there.
    if (video["source_kind"] == "generation_image" and video.get("source_image_id") is None) or (
            video["source_kind"] == "character_photo" and video.get("source_photo_id") is None):
        return fail(rt, repo, job, vid, policy.source_missing_failure(), jlog)
    try:
        data = rt.storage.get(video["source_storage_key"])
    except StorageNotFound:
        return fail(rt, repo, job, vid, policy.source_missing_failure(), jlog)
    except StorageError as exc:
        jlog.warning("source_download_failed", error=str(exc))
        return fail(rt, repo, job, vid, policy.video_storage_failure("source_download_failed"), jlog)
    try:
        image = prepare.load_source(data)
    except vapi.VideoError as err:
        return fail(rt, repo, job, vid, policy.source_invalid_failure(err.reason), jlog)

    tmp_root = video_job.video_tmp_root()
    tmp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=tmp_root, prefix="t-", ignore_cleanup_errors=True) as td:
        tmp = Path(td)
        ctx = vapi.RunContext(
            on_progress=lambda stage, f: video_job._safe_progress(progress, stage, jlog,
                                                                  int(max(0.0, min(1.0, f)) * 100)),
            deadline=Deadline(rt.video_deadline_s),
            should_stop=lambda: False,  # queued videos only are cancellable; touch() below catches cancel/erase
            tmp_dir=tmp,
        )

        # 1. Speech. Every engine's wav goes through check_wav.
        video_job._safe_progress(progress, "speaking", jlog)
        voice = str(video.get("voice") or "")
        t0 = time.perf_counter()
        try:
            text = prepare_script(str(video["prompt"]))
            if voice not in tvoices.VOICES:
                raise VoiceUnavailable("voice_unknown")
            tts.speak(text, voice, TtsSettings(), tmp / "speech.wav", ctx)
            audio = check_wav(tmp / "speech.wav")
        except vapi.VideoStopped:
            raise LostLock(job["id"]) from None
        except vapi.VideoError as err:
            if isinstance(err, vapi.EngineFailed):
                jlog.warning("tts_failed", reason=err.reason)
            return fail(rt, repo, job, vid, video_job.failure_of(err), jlog)
        tts_ms = int((time.perf_counter() - t0) * 1000)
        jlog.info("speech_ready", voice=voice, chars=len(text), audioMs=audio.duration_ms, ttsMs=tts_ms)

        # 2. The talking clip.
        try:
            settings = talker.plan(image.width, image.height, str(video["aspect"]), audio.duration_ms,
                                   int(video["seed"]))
        except ValueError:
            return fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
        video_job._safe_progress(progress, "loading_model", jlog)
        t1 = time.perf_counter()
        try:
            vf = talker.animate_talking(image, audio.path, settings, tmp / "video.mp4", ctx)
        except vapi.VideoStopped:
            raise LostLock(job["id"]) from None
        except vapi.VideoError as err:
            if isinstance(err, vapi.EngineFailed):
                jlog.warning("engine_failed", reason=err.reason, detail=str(err.__cause__ or "")[-500:])
            return fail(rt, repo, job, vid, video_job.failure_of(err), jlog)
        run_ms = tts_ms + int((time.perf_counter() - t1) * 1000)

        # 3. Validate (every engine): the V2 video rules plus an aac mono 48 kHz track of the same length.
        planned_s = settings.frames / settings.fps
        try:
            info = ffmpeg.probe(vf.path)
            faststart = ffmpeg.moov_before_mdat(vf.path)
            ainfo = av.probe_audio(vf.path)
        except (vapi.VideoError, OSError):
            return fail(rt, repo, job, vid, policy.video_output_invalid(), jlog)
        problems = ffmpeg.output_problems(info, settings.width, settings.height, settings.fps, planned_s, faststart,
                                          vapi.MAX_VIDEO_BYTES) + av.audio_problems(ainfo, planned_s)
        if problems:
            jlog.warning("output_invalid", problems=problems)
            return fail(rt, repo, job, vid, policy.video_output_invalid(), jlog)

        # 4. Poster (full size, q85) and its 256 px thumbnail.
        try:
            png = tmp / "poster.png"
            ffmpeg.extract_poster(vf.path, png)
            poster, thumb = video_job._posters(png)
        except vapi.VideoError as err:
            return fail(rt, repo, job, vid, video_job.failure_of(err), jlog)
        mp4 = vf.path.read_bytes()

        # 5. Upload, only while the job and the video are still ours (touch raises LostLock otherwise).
        video_job._safe_progress(progress, "uploading", jlog)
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
            return fail(rt, repo, job, vid, policy.video_storage_failure("upload_failed"), jlog)

        stats = {
            "jobResult": {"videoId": str(vid), "storageKey": keys["video"], "posterKey": keys["poster"],
                          "thumbKey": keys["thumb"], "engine": label, "ttsEngine": tts_label, "runMs": run_ms,
                          "bytes": len(mp4), "width": vf.width, "height": vf.height, "fps": vf.fps,
                          "frames": vf.frames, "audioMs": audio.duration_ms},
            "video": {"storage_key": keys["video"], "poster_key": keys["poster"], "thumb_key": keys["thumb"],
                      "width": vf.width, "height": vf.height, "fps": vf.fps, "frames": vf.frames,
                      "duration_ms": vf.duration_ms, "size_bytes": len(mp4), "run_ms": run_ms, "engine": label,
                      "gpu_type": rt.gpu_type, "audio_duration_ms": audio.duration_ms, "tts_engine": tts_label,
                      "duration_s": talking_policy.duration_s(audio.duration_ms)},
        }
        try:
            repo.finish_success(job, vid, stats)
        except LostLock:
            for key in uploaded:  # canceled, erased or deleted meanwhile: leave nothing behind (best effort)
                try:
                    rt.storage.delete(key)
                except Exception as exc:  # noqa: BLE001
                    jlog.warning("cleanup_delete_failed", error=type(exc).__name__)
            raise
    rt.stats["succeeded"] += 1
    jlog.info("job_succeeded", engine=label, ttsEngine=tts_label, runMs=run_ms, bytes=len(mp4),
              audioMs=audio.duration_ms)
    return JobResult("succeeded")
