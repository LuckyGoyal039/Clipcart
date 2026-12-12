"""generate_story jobs: 2-6 scenes (image + motion line + camera) -> one clip each through the configured video
engine -> one mp4 joined with short crossfades (ffmpeg xfade), with an optional voiceover over the whole story.

The engines only write the clips and the wav. This module does everything around them, once, for every engine:
load the scene images, re-check the voiceover, render the clips in order, join them, validate the result, make the
poster, upload the same three objects as a V2 video (video.mp4, poster.webp, poster-thumb.webp; the clips and the
wav are not stored) and record the result. If one scene fails, the whole story fails with that scene's error
("Scene 2 of 4: ...").

Built on V2's video_job helpers (_repo, _video_id, _fail, failure_of, _safe_progress, _posters, _delete_quietly,
video_tmp_root) and VideoRepo, so failure, retry, crash and cleanup handling are the generate_video rules. Each
finished scene refreshes the job's lock (repo.touch), so the stale-job rule never resets a long story that is still
making progress. Logs carry ids, codes, counts and timings, never a motion line or the script.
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
from clipcart_core.video import ffmpeg, prepare, story

from clipcart_local import policy, story_policy, video_job
from clipcart_local.db import LostLock
from clipcart_local.policy import Failure
from clipcart_local.progress import ProgressWriter
from clipcart_local.storage import StorageError, StorageNotFound
from clipcart_local.videos_db import FINISH_TALKING_SQL

if TYPE_CHECKING:
    from clipcart_local.worker import JobResult, Runtime

log = get_logger(component="clipcart-local-worker")

JOB_TYPE = "generate_story"
# A story's finish writes the V2 columns plus the final duration, the voiceover's length and voice engine (both
# null without a voiceover): the same columns as a talking video's finish.
FINISH_STORY_SQL = FINISH_TALKING_SQL


def scene_failure(err: vapi.VideoError, k: int, n: int) -> Failure:
    """One scene's engine error as the story's error: same code, reason and retry rule, the scene in the message."""
    return Failure(err.code, err.reason, f"Scene {k} of {n}: {err.message}"[:500], bool(err.retryable))


def _scene_missing(k: int, n: int) -> Failure:
    return Failure("SOURCE_MISSING", "scene_source_deleted",
                   f"Scene {k} of {n}: its image was deleted before the story started.", False)


def _scene_invalid(k: int, n: int, reason: str) -> Failure:
    return Failure("VALIDATION_FAILED", reason, f"Scene {k} of {n}: its image could not be used.", False)


def _scene_output_invalid(k: int, n: int) -> Failure:
    f = policy.video_output_invalid()
    return Failure(f.code, f.reason, f"Scene {k} of {n}: {f.message}"[:500], f.retryable)


def join_clips(clips: list[Path], durations: list[float], width: int, height: int, fps: int, out: Path,
               audio: Path | None, ctx: vapi.RunContext) -> int:
    """Run the ffmpeg join (story.join_args) and return the frame count. Needs ffmpeg with xfade and an H.264
    encoder (EngineUnavailable otherwise)."""
    tools = ffmpeg.find_tools()
    if "xfade" not in ffmpeg.list_filters(tools):
        raise vapi.EngineUnavailable("ffmpeg_missing_filter", "This ffmpeg build lacks: xfade.")
    encoder = ffmpeg.check_ffmpeg(tools)
    args, frames = story.join_args(clips, durations, width, height, fps, out, audio=audio, encoder=encoder)
    ffmpeg.run_ffmpeg(args, frames, ctx, tools=tools, cap_s=story_policy.STORY_JOIN_S)
    return frames


def process_story(rt: Runtime, job: dict[str, Any]) -> JobResult:
    """Run one claimed generate_story job to a final DB state. LostLock and KeyboardInterrupt propagate."""
    from clipcart_local.worker import JobResult

    repo = video_job._repo(rt)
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
    if video.get("kind") != "story":  # an animate or talking row on a story job: never render it as a story
        return fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
    engine = rt.video_engine
    script = str(video.get("prompt") or "")
    voiced = bool(script.strip())
    tts = rt.tts_engine
    if engine is None or (voiced and tts is None):
        return fail(rt, repo, job, vid, video_job.failure_of(vapi.EngineUnavailable("engine_not_loaded")), jlog)
    try:
        scenes = story.parse_scenes(repo.load_scenes(vid))
    except ValueError:
        return fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
    n = len(scenes)
    deadline = Deadline(story_policy.story_deadline_s(n, voiced))
    label = vapi.engine_label(engine)
    tts_label = vapi.engine_label(tts) if voiced else None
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

    # The job computes the overall bar itself (story_policy), so the writer passes it through.
    progress = ProgressWriter(write, min_interval=rt.progress_interval, clock=rt.clock, mapper=lambda _s, p: p)
    progress.update("preparing", story_policy.PREPARING)
    jlog.info("job_claimed", engine=label, scenes=n, voiceover=voiced, ttsEngine=tts_label)

    # 1. Can this engine make every scene? (cameras; a 4 s clip; the aspect.) Before any download.
    caps = vapi.capabilities_of(engine)
    seed = int(video["seed"])
    reqs = [vapi.VideoRequest(aspect=str(video["aspect"]) if i == 0 else "source", duration_s=story.CLIP_S,
                              seed=(seed + i) % (2**63), camera=s.camera) for i, s in enumerate(scenes)]
    for i, req in enumerate(reqs):
        bad = set(caps.unsupported(req, False)) - {"intensity"}
        if bad:
            jlog.warning("unsupported_setting", scene=i + 1, fields=sorted(bad))
            return fail(rt, repo, job, vid, policy.unsupported_setting_failure(), jlog)

    # 2. The scene images: each row must still exist and be this user's (keys from the live rows, never stored).
    keys = repo.load_scene_sources(video, [s.image_id for s in scenes])
    images = []
    for i, s in enumerate(scenes):
        key = keys.get(s.image_id.lower())
        if key is None:
            return fail(rt, repo, job, vid, _scene_missing(i + 1, n), jlog)
        try:
            data = rt.storage.get(key)
        except StorageNotFound:
            return fail(rt, repo, job, vid, _scene_missing(i + 1, n), jlog)
        except StorageError as exc:
            jlog.warning("source_download_failed", scene=i + 1, error=str(exc))
            return fail(rt, repo, job, vid, policy.video_storage_failure("source_download_failed"), jlog)
        try:
            images.append(prepare.load_source(data))
        except vapi.VideoError as err:
            return fail(rt, repo, job, vid, _scene_invalid(i + 1, n, err.reason), jlog)

    tmp_root = video_job.video_tmp_root()
    tmp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=tmp_root, prefix="s-", ignore_cleanup_errors=True) as td:
        tmp = Path(td)

        def ctx_for(stage_progress: Any, sub: Path, cap_s: float) -> vapi.RunContext:
            sub.mkdir(parents=True, exist_ok=True)
            return vapi.RunContext(
                on_progress=stage_progress,
                deadline=Deadline(max(1.0, min(cap_s, deadline.remaining()))),
                should_stop=lambda: False,  # queued videos only are cancellable; touch() below catches cancel/erase
                tmp_dir=sub,
            )

        def timed_out() -> JobResult:
            return fail(rt, repo, job, vid, video_job.failure_of(vapi.VideoTimeout()), jlog)

        # 3. The voiceover first: cheap, and a bad script fails before any GPU clip is paid for.
        audio = None
        tts_ms = 0
        if voiced:
            voice = str(video.get("voice") or "")
            video_job._safe_progress(progress, "speaking", jlog, story_policy.SPEAKING_START)
            ctx = ctx_for(lambda _s, f: video_job._safe_progress(progress, "speaking", jlog,
                                                                 story_policy.speaking_progress(f)),
                          tmp / "voice", story_policy.STORY_VOICE_S)
            t0 = time.perf_counter()
            try:
                text = prepare_script(script)
                if voice not in tvoices.VOICES:
                    raise VoiceUnavailable("voice_unknown")
                tts.speak(text, voice, TtsSettings(), tmp / "voice" / "speech.wav", ctx)
                audio = check_wav(tmp / "voice" / "speech.wav")
            except vapi.VideoStopped:
                raise LostLock(job["id"]) from None
            except vapi.VideoError as err:
                if isinstance(err, vapi.EngineFailed):
                    jlog.warning("tts_failed", reason=err.reason)
                return fail(rt, repo, job, vid, video_job.failure_of(err), jlog)
            tts_ms = int((time.perf_counter() - t0) * 1000)
            jlog.info("speech_ready", voice=voice, chars=len(text), audioMs=audio.duration_ms, ttsMs=tts_ms)
            repo.touch(job, vid)  # a heartbeat, and a cancel/erase/delete check, before the clips

        # 4. The clips, in order. Scene 1 sets the size; every other image is cropped to it first.
        clips: list[Path] = []
        durations: list[float] = []
        size: tuple[int, int] | None = None
        fps = 0
        t1 = time.perf_counter()
        for i, (scene, image, req) in enumerate(zip(scenes, images, reqs, strict=True)):
            k = i + 1
            if deadline.expired():
                return timed_out()
            if size is not None:
                try:
                    image = prepare.fit(image, size[0], size[1])
                except vapi.VideoError as err:
                    return fail(rt, repo, job, vid, _scene_invalid(k, n, err.reason), jlog)
            try:
                settings = engine.plan(image.width, image.height, req)
            except ValueError:
                return fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
            if size is None:
                size, fps = (settings.width, settings.height), settings.fps
            video_job._safe_progress(progress, "loading_model" if k == 1 else "rendering", jlog,
                                     story_policy.scene_progress(k, n, 0.0))

            def on_clip(stage: str, f: float, k: int = k) -> None:
                p = story_policy.scene_progress(k, n, f if stage == "rendering" else 0.0)
                video_job._safe_progress(progress, "rendering" if stage == "rendering" or k > 1 else "loading_model",
                                         jlog, p)

            ctx = ctx_for(on_clip, tmp / f"scene-{k}", rt.video_deadline_s)
            try:
                vf = engine.make_video(image, scene.motion, settings, ctx.tmp_dir / "clip.mp4", ctx)
            except vapi.VideoStopped:
                raise LostLock(job["id"]) from None
            except vapi.VideoError as err:
                if isinstance(err, vapi.EngineFailed):
                    jlog.warning("engine_failed", scene=k, reason=err.reason, detail=str(err.__cause__ or "")[-500:])
                return fail(rt, repo, job, vid, scene_failure(err, k, n), jlog)
            try:
                info = ffmpeg.probe(vf.path)
            except (vapi.VideoError, OSError):
                return fail(rt, repo, job, vid, _scene_output_invalid(k, n), jlog)
            problems = ffmpeg.output_problems(info, settings.width, settings.height, settings.fps,
                                              settings.frames / settings.fps, True, vapi.MAX_VIDEO_BYTES)
            if problems:
                jlog.warning("output_invalid", scene=k, problems=problems)
                return fail(rt, repo, job, vid, _scene_output_invalid(k, n), jlog)
            clips.append(vf.path)
            # The probed length (never longer than planned): the crossfade offsets must fall inside every clip.
            durations.append(min(float(info["duration_s"]), settings.frames / settings.fps))
            video_job._safe_progress(progress, "rendering", jlog, story_policy.scene_progress(k, n, 1.0))
            repo.touch(job, vid)  # heartbeat after every scene (a long story is never taken for a dead worker)
            jlog.info("scene_ready", scene=k, of=n)

        # 5. The join (+ the voiceover track, padded or cut to the video's length).
        assert size is not None
        width, height = size
        out = tmp / "story.mp4"
        total = story.joined_seconds(durations)
        if deadline.expired():
            return timed_out()
        ctx = ctx_for(lambda _s, f: video_job._safe_progress(progress, "rendering", jlog,
                                                             story_policy.joining_progress(f)),
                      tmp / "join", story_policy.STORY_JOIN_S)
        try:
            frames = join_clips(clips, durations, width, height, fps, out, audio.path if audio else None, ctx)
        except vapi.VideoStopped:
            raise LostLock(job["id"]) from None
        except vapi.VideoError as err:
            if isinstance(err, vapi.EngineFailed):
                jlog.warning("join_failed", reason=err.reason, detail=str(err.__cause__ or "")[-500:])
            return fail(rt, repo, job, vid, video_job.failure_of(err), jlog)
        except ValueError:
            return fail(rt, repo, job, vid, policy.video_output_invalid(), jlog)
        run_ms = tts_ms + int((time.perf_counter() - t1) * 1000)

        # 6. Validate the story (the V2 rules; with a voiceover also an aac mono 48 kHz track of the same length).
        try:
            info = ffmpeg.probe(out)
            faststart = ffmpeg.moov_before_mdat(out)
            ainfo = av.probe_audio(out) if audio is not None else None
        except (vapi.VideoError, OSError):
            return fail(rt, repo, job, vid, policy.video_output_invalid(), jlog)
        problems = ffmpeg.output_problems(info, width, height, fps, frames / fps, faststart, vapi.MAX_VIDEO_BYTES)
        if audio is not None:
            problems += av.audio_problems(ainfo, frames / fps)
        if problems:
            jlog.warning("output_invalid", problems=problems)
            return fail(rt, repo, job, vid, policy.video_output_invalid(), jlog)

        # 7. Poster (full size, q85) and its 256 px thumbnail.
        try:
            png = tmp / "poster.png"
            ffmpeg.extract_poster(out, png)
            poster, thumb = video_job._posters(png)
        except vapi.VideoError as err:
            return fail(rt, repo, job, vid, video_job.failure_of(err), jlog)
        mp4 = out.read_bytes()

        # 8. Upload, only while the job and the video are still ours (touch raises LostLock otherwise).
        video_job._safe_progress(progress, "uploading", jlog, story_policy.UPLOADING)
        progress.flush()
        repo.touch(job, vid)
        keys_out = {
            "video": policy.video_key(video["user_id"], video["character_id"], vid),
            "poster": policy.poster_key(video["user_id"], video["character_id"], vid),
            "thumb": policy.poster_thumb_key(video["user_id"], video["character_id"], vid),
        }
        uploaded: list[str] = []
        try:
            for key, body, ctype in ((keys_out["video"], mp4, "video/mp4"), (keys_out["poster"], poster, "image/webp"),
                                     (keys_out["thumb"], thumb, "image/webp")):
                rt.storage.put(key, body, ctype)
                uploaded.append(key)
        except StorageError as exc:
            jlog.warning("upload_failed", error=str(exc))
            video_job._delete_quietly(rt, uploaded, jlog)  # a retry uploads all three again; leave nothing half-done
            return fail(rt, repo, job, vid, policy.video_storage_failure("upload_failed"), jlog)

        duration_ms = round(frames * 1000 / fps)
        audio_ms = audio.duration_ms if audio is not None else None
        stats = {
            "jobResult": {"videoId": str(vid), "storageKey": keys_out["video"], "posterKey": keys_out["poster"],
                          "thumbKey": keys_out["thumb"], "engine": label, "ttsEngine": tts_label, "runMs": run_ms,
                          "bytes": len(mp4), "width": width, "height": height, "fps": fps, "frames": frames,
                          "scenes": n, "audioMs": audio_ms},
            "video": {"storage_key": keys_out["video"], "poster_key": keys_out["poster"], "thumb_key": keys_out["thumb"],
                      "width": width, "height": height, "fps": fps, "frames": frames, "duration_ms": duration_ms,
                      "size_bytes": len(mp4), "run_ms": run_ms, "engine": label, "gpu_type": rt.gpu_type,
                      "audio_duration_ms": audio_ms, "tts_engine": tts_label,
                      "duration_s": story_policy.duration_s(total)},
        }
        try:
            repo.finish_success(job, vid, stats, sql=FINISH_STORY_SQL)
        except LostLock:
            video_job._delete_quietly(rt, uploaded, jlog)  # canceled, erased or deleted meanwhile: leave nothing behind
            raise
    rt.stats["succeeded"] += 1
    jlog.info("job_succeeded", engine=label, ttsEngine=tts_label, scenes=n, runMs=run_ms, bytes=len(mp4),
              durationMs=duration_ms)
    return JobResult("succeeded")
