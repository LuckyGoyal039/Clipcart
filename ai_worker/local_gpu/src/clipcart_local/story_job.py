"""generate_story jobs: 2-36 scenes (keyframe image + motion line + camera, grouped in sequences, a join before
each) -> one checked 5 s clip each -> one coherent mp4 of up to 3 minutes, with an optional voiceover.

Phase 0 parse the scenes and the look (style, outfit), check the engine and ffmpeg (blend, lutrgb), speak the
        voiceover first (cheap; a bad script fails before any GPU clip is paid for), load the keyframes, and a face
        reference per keyframe (InsightFace from the weights Volume; skipped, never failed, when the models are
        missing).
Phase 1 (GPU-bound) scene by scene: render with the video engine (a `continue` join starts on the previous clip's
        last frame and ends on this scene's keyframe), check the clip (frozen, black, flicker, face drift against
        its own keyframe), and on a bad verdict render again with a new seed (MAX_TRIES per scene, a story-wide
        retry budget, and only while the deadline still covers the rest). Out of tries, out of time, or the AI
        engine down (unreachable, timed out at its cap, or two engine failures in a row: engine_down; no further
        AI call for this story) -> the scene becomes a Ken Burns clip of its keyframe (status `fallback`). Every
        scene renders at scene 1's size. The lock is touched after EVERY attempt, and the live coherency report
        (videos.coherency) is rewritten after every scene.
Phase 2 (CPU only): colour gains per clip toward its sequence's first clip, trims, pieces, one small blend per
        dissolve, one final encode through the concat demuxer (+ the voiceover), validate, poster, upload, finish
        with the final coherency report (score). A failure here is final (never retried): a retry would pay for
        every clip again.

The engines only write the clips and the wav; the pure rules live in clipcart_core.video (story, coherency, joins,
frames) and story_policy. Built on V2's video_job helpers (_repo, _video_id, _fail, failure_of, _safe_progress,
_posters, _delete_quietly, video_tmp_root) and VideoRepo, so failure, retry, crash and cleanup handling are the
generate_video rules. Logs carry ids, codes, counts, scores and timings, never a motion line, a place, the look or
the script; ffmpeg argv holds only numbers and tmp paths.
"""

from __future__ import annotations

import dataclasses
import json
import shutil
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

import numpy as np

from clipcart_core.log import get_logger
from clipcart_core.talking import av
from clipcart_core.talking import voices as tvoices
from clipcart_core.talking.api import TtsSettings, VoiceUnavailable
from clipcart_core.talking.script import prepare_script
from clipcart_core.talking.wav import check_wav
from clipcart_core.timing import Deadline
from clipcart_core.video import api as vapi
from clipcart_core.video import coherency, ffmpeg, frames, joins, prepare, story

from clipcart_local import policy, story_policy, video_job
from clipcart_local.db import LostLock
from clipcart_local.policy import Failure
from clipcart_local.progress import ProgressWriter
from clipcart_local.storage import StorageError, StorageNotFound
from clipcart_local.videos_db import FINISH_STORY_SQL

if TYPE_CHECKING:
    from clipcart_local.worker import JobResult, Runtime

log = get_logger(component="clipcart-local-worker")

JOB_TYPE = "generate_story"
__all__ = ["FINISH_STORY_SQL", "JOB_TYPE", "process_story"]
PIECE_CAP_S = 60.0  # one ffmpeg call of phase 2 that cuts one clip or makes one dissolve (normally a few seconds)
SIZE_RETRY_FACTOR = 0.7  # the final encode is re-run once at this share of the bitrate when only the size fails
# EngineUnavailable reasons that mean the engine cannot be reached at all (calls.py, modal_backend.py; a
# VideoTimeout("remote_timeout") too): no further AI call for this story. Any other engine failure only counts as
# down after ENGINE_FAILURES_DOWN in a row.
UNREACHABLE = frozenset({"modal_missing", "modal_app_missing", "modal_auth", "modal_limit", "modal_unreachable",
                         "real_models_disabled"})
ENGINE_FAILURES_DOWN = 2
HUNG_SLACK_S = 1.0  # a VideoTimeout with no more than this left on its attempt's deadline used the whole cap

_FACES: dict[str, Any] = {}  # the lazy face analyzer of this process (None = models missing / failed: no face check)


@dataclass
class _Clip:
    """One accepted clip and what phase 2 needs from it (sampled RGB frames at every possible seam, the count)."""

    path: Path
    frames: int
    samples: dict[int, Any]  # frame index -> RGB HxWx3 uint8 (see _sample_indices)
    motion: Any  # coherency.MotionStats
    face: float | None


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


def final_failure(f: Failure) -> Failure:
    """A failure after phase 1 (join, validate, poster, upload) is final: a retry would render every clip again."""
    return Failure(f.code, f.reason, f.message.replace(" It will be retried.", ""), False)


def engine_down(err: vapi.VideoError, *, hung: bool = False, in_a_row: int = 1) -> bool:
    """The AI engine itself is down (not this one clip): the rest of the story goes to Ken Burns. True when it is
    unreachable (UNREACHABLE reasons), when an attempt timed out only at its cap (`hung`: a new seed cannot fix a
    timeout), or after ENGINE_FAILURES_DOWN engine failures in a row. One crashed container, an expired output or a
    remote exception (remote_crashed, output_expired, remote_raised, remote_cancelled) is a normal failed attempt."""
    if isinstance(err, vapi.VideoTimeout) and (hung or err.reason == "remote_timeout"):
        return True
    if isinstance(err, vapi.EngineUnavailable) and err.reason in UNREACHABLE:
        return True
    return engine_failure(err) and in_a_row >= ENGINE_FAILURES_DOWN


def engine_failure(err: vapi.VideoError) -> bool:
    """The engine (not the clip) failed: it was unavailable or timed out. ENGINE_FAILURES_DOWN in a row = down."""
    return isinstance(err, (vapi.EngineUnavailable, vapi.VideoTimeout))


def join_tools() -> tuple[ffmpeg.Tools, str]:
    """ffmpeg for phase 2: the tools, and the H.264 encoder. EngineUnavailable without the join's filters (xfade,
    lutrgb, ...: joins.REQUIRED_FILTERS). Checked before any clip is paid for."""
    tools = ffmpeg.find_tools()
    missing = sorted(joins.REQUIRED_FILTERS - ffmpeg.list_filters(tools))
    if missing:
        raise vapi.EngineUnavailable("ffmpeg_missing_filter", f"This ffmpeg build lacks: {', '.join(missing)}.")
    return tools, ffmpeg.check_ffmpeg(tools)


def fallback_engine() -> Any:
    """The Ken Burns engine a scene falls back to (CPU, ffmpeg zoompan). Raises EngineUnavailable."""
    from clipcart_core.video.kenburns import KenBurnsEngine

    eng = KenBurnsEngine()
    eng.check()
    return eng


def story_faces(jlog: Any) -> Any:
    """InsightFace (CPU) from the weights directory (CLIPCART_MODELS_DIR: the weights Volume on Modal), built once
    per process on first need. None when the model files are missing or fail to load: the face check is then
    skipped (face null), never failed."""
    if "faces" not in _FACES:
        faces = None
        try:
            from clipcart_core import weights
            from clipcart_core.face import InsightFaceAnalyzer, face_models_present

            models = weights.default_models_dir()
            if face_models_present(models):
                faces = InsightFaceAnalyzer(models)
        except Exception as exc:  # noqa: BLE001 - a missing face check never fails a story
            jlog.warning("face_models_unavailable", error=type(exc).__name__)
            faces = None
        _FACES["faces"] = faces
    return _FACES["faces"]


def _sample_indices(n_frames: int, fps: int) -> list[int]:
    """The frames to check (faces, colour) and to measure the seams on: every frame that can end up first or last
    on the timeline (after a continue's 1-frame head trim or a cut/dissolve's trim, before a cut/dissolve's trim or
    at the very end before a continue), plus the middle. The joins are only final in phase 2."""
    trim = joins.seam_frames(fps)[0]
    last = max(0, n_frames - 1)
    return sorted({min(1, last), min(trim, last), n_frames // 2, max(0, last - trim), last})


def _nearest(samples: dict[int, Any], index: int) -> Any:
    return samples[index] if index in samples else samples[min(samples, key=lambda i: abs(i - index))]


def _verdict(clip: _Clip, ken_burns: bool) -> str:
    """ok | weak | retry. A Ken Burns clip (a still keyframe, a static camera) may read as frozen: that is never
    a reason to retry or to mark it weak."""
    m = clip.motion
    if ken_burns and m.frozen:
        m = SimpleNamespace(frozen=False, black=m.black, flicker=m.flicker, mean_diff=getattr(m, "mean_diff", 0.0))
    return coherency.clip_verdict(m, clip.face)


def _clip_count(info: dict[str, Any], planned: int) -> int:
    """The clip's frame count: the engine's plan, cross-checked with ffprobe (never more than either)."""
    probed = info.get("frames")
    return min(int(probed), planned) if isinstance(probed, int) and probed > 0 else planned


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
    if video.get("kind") == "script":  # a story script (videos.kind "script") reuses the generate_story job type
        from clipcart_local import script_job

        return script_job.process_script(rt, job, repo, video, jlog)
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
    look = story.parse_look(video.get("settings"))
    n = len(scenes)
    deadline = Deadline(story_policy.story_deadline_s(n, voiced))
    label = vapi.engine_label(engine)
    tts_label = vapi.engine_label(tts) if voiced else None
    is_kb = getattr(engine, "name", "") == "kenburns"  # the configured engine is Ken Burns: one try, no fallback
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

    def write_coherency(doc: dict[str, Any]) -> None:
        try:
            repo.write_coherency(vid, doc)
        except Exception as exc:  # noqa: BLE001 - the live report is best effort; the finish writes the final one
            jlog.warning("coherency_write_failed", error=type(exc).__name__)

    # The job computes the overall bar itself (story_policy), so the writer passes it through.
    progress = ProgressWriter(write, min_interval=rt.progress_interval, clock=rt.clock, mapper=lambda _s, p: p)
    progress.update("preparing", story_policy.PREPARING)
    write_coherency(coherency.coherency_json([], None, final=False))  # a retry starts from an empty report
    jlog.info("job_claimed", engine=label, scenes=n, voiceover=voiced, ttsEngine=tts_label)

    # 1. Can this engine make every scene? (cameras; a 5 s clip; the aspect.) Before any download. An engine
    # without end frames still takes the story: its `continue` joins become cuts.
    caps = vapi.capabilities_of(engine)
    end_frame = bool(caps.end_frame)
    seed = int(video["seed"])
    aspect = str(video["aspect"])  # every scene is planned with it; scene 1's plan sets the size of all of them
    for i, s in enumerate(scenes):
        req = vapi.VideoRequest(aspect=aspect, duration_s=story.CLIP_S, seed=story_policy.scene_seed(seed, i, 0),
                                camera=s.camera)
        bad = set(caps.unsupported(req, False)) - {"intensity"}
        if bad:
            jlog.warning("unsupported_setting", scene=i + 1, fields=sorted(bad))
            return fail(rt, repo, job, vid, policy.unsupported_setting_failure(), jlog)
    try:
        tools, encoder = join_tools()
    except vapi.VideoError as err:
        return fail(rt, repo, job, vid, video_job.failure_of(err), jlog)
    planned = story.planned_joins(scenes)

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
    faces = rt.faces if rt.faces is not None else story_faces(jlog)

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

        def quiet(_stage: str, _f: float) -> None:
            return None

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

        def inspect(path: Path, s: vapi.VideoSettings, ref: Any, sub: Path) -> _Clip | None:
            """Probe and check one clip. None = not a valid clip (wrong codec, size, length; unreadable)."""
            try:
                info = ffmpeg.probe(path)
            except (vapi.VideoError, OSError):
                return None
            problems = ffmpeg.output_problems(info, s.width, s.height, s.fps, s.frames / s.fps, True,
                                              vapi.MAX_VIDEO_BYTES)
            if problems:
                jlog.warning("output_invalid", problems=problems)
                return None
            count = _clip_count(info, s.frames)
            cctx = ctx_for(quiet, sub / "check", story_policy.CHECK_S)
            indices = _sample_indices(count, s.fps)
            try:
                motion = coherency.motion_stats(frames.sample_grey(path, cctx))
                rgb = frames.sample_rgb(path, indices, cctx)
            except vapi.VideoStopped:
                raise LostLock(job["id"]) from None
            except (vapi.VideoError, OSError, ValueError) as exc:
                jlog.warning("clip_check_failed", error=type(exc).__name__)
                return None
            face = None
            if faces is not None and ref is not None:
                try:
                    face = coherency.face_score(rgb, ref, faces)
                except Exception as exc:  # noqa: BLE001 - a face model error skips the face check, never the clip
                    jlog.warning("face_check_failed", error=type(exc).__name__)
            return _Clip(path, count, dict(zip(indices, rgb, strict=True)), motion, face)

        # 4. Phase 1: the clips, in order. Scene 1 sets the size; every other image is cropped to it first.
        clips: list[_Clip] = []
        results: list[Any] = []  # coherency.SceneResult per scene
        refs: list[Any] = []  # face reference embedding per keyframe (None = no face / no check)
        size: tuple[int, int] | None = None
        fps = 0
        retries_used = 0
        ai_down = False
        failures_in_a_row = 0  # engine failures (EngineUnavailable, VideoTimeout) since the engine last made a clip
        fallback: list[Any] = []  # the lazily built Ken Burns engine
        t1 = time.perf_counter()
        for i, (scene, image) in enumerate(zip(scenes, images, strict=True)):
            k = i + 1
            if deadline.expired():
                return timed_out()
            if size is not None:
                try:
                    image = prepare.fit(image, size[0], size[1])
                except vapi.VideoError as err:
                    return fail(rt, repo, job, vid, _scene_invalid(k, n, err.reason), jlog)
            else:
                try:
                    first = engine.plan(image.width, image.height, vapi.VideoRequest(
                        aspect=aspect, duration_s=story.CLIP_S, seed=story_policy.scene_seed(seed, 0, 0),
                        camera=scene.camera))
                except ValueError:
                    return fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
                size, fps = (first.width, first.height), first.fps
            ref = None
            if faces is not None:
                try:
                    ref = coherency.reference_embedding(np.asarray(image.convert("RGB")), faces)
                except Exception as exc:  # noqa: BLE001 - no reference: this scene's face check is skipped
                    jlog.warning("face_reference_failed", scene=k, error=type(exc).__name__)
            refs.append(ref)
            prompt = story.scene_prompt(scene, look)
            prev_ok = bool(results) and results[-1].status != "fallback"
            join = story.effective_join(planned[i], end_frame=end_frame, prev_ok=prev_ok, this_fallback=False)
            start = image
            if join == "continue":
                try:
                    start = frames.last_frame(clips[-1].path, clips[-1].frames,
                                              ctx_for(quiet, tmp / f"scene-{k}" / "start", story_policy.CHECK_S))
                except vapi.VideoStopped:
                    raise LostLock(job["id"]) from None
                except (vapi.VideoError, OSError, ValueError) as exc:
                    jlog.warning("continue_start_failed", scene=k, error=type(exc).__name__)
                    join, start = "cut", image
            video_job._safe_progress(progress, "loading_model" if k == 1 else "rendering", jlog,
                                     story_policy.scene_progress(k, n, 0.0))

            tries = 0
            clip: _Clip | None = None
            status = "ok"
            while not ai_down:
                if is_kb:
                    if tries >= 1:
                        break
                elif tries >= story_policy.MAX_TRIES or (tries >= 1 and retries_used >= story_policy.retry_budget(n)):
                    break
                elif not story_policy.can_try_ai(deadline.remaining(), n - k, n, rt.video_deadline_s):
                    jlog.info("ai_skipped", scene=k, tries=tries, remainingS=int(deadline.remaining()))
                    break
                if tries >= 1:
                    retries_used += 1
                tries += 1
                req = vapi.VideoRequest(aspect=aspect, duration_s=story.CLIP_S,
                                        seed=story_policy.scene_seed(seed, i, tries - 1), camera=scene.camera,
                                        end_image=image if join == "continue" else None)
                try:
                    settings = engine.plan(start.width, start.height, req)
                except ValueError:
                    return fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
                if (settings.width, settings.height) != size:  # always the story's size (the engine fits the image)
                    settings = dataclasses.replace(settings, width=size[0], height=size[1])

                def on_clip(stage: str, f: float, k: int = k, attempt: int = tries) -> None:
                    frac = story_policy.render_fraction(attempt, f if stage == "rendering" else 0.0)
                    shown = "rendering" if stage == "rendering" or k > 1 else "loading_model"
                    video_job._safe_progress(progress, shown, jlog, story_policy.scene_progress(k, n, frac))

                cap = (rt.video_deadline_s if is_kb else
                       story_policy.attempt_cap_s(deadline.remaining(), n - k, n, rt.video_deadline_s))
                sub = tmp / f"scene-{k}" / f"try-{tries}"
                ctx = ctx_for(on_clip, sub, cap)
                try:
                    vf = engine.make_video(start, prompt, settings, sub / "clip.mp4", ctx)
                except vapi.VideoStopped:
                    raise LostLock(job["id"]) from None
                except vapi.VideoError as err:
                    if is_kb:
                        if isinstance(err, vapi.EngineFailed):
                            jlog.warning("engine_failed", scene=k, reason=err.reason,
                                         detail=str(err.__cause__ or "")[-500:])
                        return fail(rt, repo, job, vid, scene_failure(err, k, n), jlog)
                    failures_in_a_row = failures_in_a_row + 1 if engine_failure(err) else 0
                    hung = isinstance(err, vapi.VideoTimeout) and ctx.deadline.remaining() <= HUNG_SLACK_S
                    ai_down = engine_down(err, hung=hung, in_a_row=failures_in_a_row)
                    jlog.warning("scene_attempt_failed", scene=k, attempt=tries, code=err.code, reason=err.reason,
                                 hung=hung, engineDown=ai_down)
                    repo.touch(job, vid)  # after EVERY attempt: 3 capped renders are longer than the stale rule
                    continue
                failures_in_a_row = 0  # the engine answered with a clip
                checked = inspect(vf.path, settings, ref, sub)
                repo.touch(job, vid)
                if checked is None:
                    if is_kb:
                        return fail(rt, repo, job, vid, _scene_output_invalid(k, n), jlog)
                    continue
                verdict = _verdict(checked, is_kb)
                if verdict != "retry" or is_kb:  # Ken Burns as the engine: one try, a bad verdict is kept as weak
                    clip, status = checked, ("weak" if verdict == "retry" else verdict)
                    break
                jlog.info("scene_retry", scene=k, attempt=tries, frozen=bool(checked.motion.frozen),
                          black=bool(checked.motion.black), face=checked.face)
                shutil.rmtree(sub, ignore_errors=True)  # a rejected clip is never used

            if clip is None:  # 5. out of tries, out of time, or the AI engine is down: Ken Burns of the keyframe
                join = story.effective_join(planned[i], end_frame=end_frame, prev_ok=prev_ok, this_fallback=True)
                try:
                    if not fallback:
                        fallback.append(fallback_engine())
                    fb = fallback[0]
                    fb_caps = vapi.capabilities_of(fb)
                    req = vapi.VideoRequest(aspect=aspect, duration_s=story.CLIP_S,
                                            seed=story_policy.scene_seed(seed, i, 0),
                                            camera=scene.camera if scene.camera in fb_caps.cameras else "auto")
                    src = images[i]  # the full keyframe: Ken Burns supersamples it
                    try:
                        settings = fb.plan(src.width, src.height, req)
                    except ValueError:
                        return fail(rt, repo, job, vid, policy.video_payload_failure(), jlog)
                    if (settings.width, settings.height) != size:  # render at the story's size (fill-cropped)
                        settings = dataclasses.replace(settings, width=size[0], height=size[1])
                    sub = tmp / f"scene-{k}" / "fallback"
                    vf = fb.make_video(src, prompt, settings, sub / "clip.mp4",
                                       ctx_for(quiet, sub, rt.video_deadline_s))
                except vapi.VideoStopped:
                    raise LostLock(job["id"]) from None
                except vapi.VideoError as err:
                    if isinstance(err, vapi.EngineFailed):
                        jlog.warning("fallback_failed", scene=k, reason=err.reason,
                                     detail=str(err.__cause__ or "")[-500:])
                    return fail(rt, repo, job, vid, scene_failure(err, k, n), jlog)
                clip = inspect(vf.path, settings, ref, sub)
                repo.touch(job, vid)
                if clip is None:
                    return fail(rt, repo, job, vid, _scene_output_invalid(k, n), jlog)
                status = "fallback"

            clips.append(clip)
            results.append(coherency.SceneResult(
                status=status, tries=tries, face=clip.face, flicker=float(clip.motion.flicker),
                frozen=bool(clip.motion.frozen), black=bool(clip.motion.black), join=join, seam=None))
            write_coherency(coherency.coherency_json(results, coherency.identity(refs), final=False))
            video_job._safe_progress(progress, "rendering", jlog, story_policy.scene_progress(k, n, 1.0))
            jlog.info("scene_ready", scene=k, of=n, status=status, tries=tries, face=clip.face, join=join)
        assert size is not None
        width, height = size
        jlog.info("scenes_ready", scenes=n, retries=retries_used, aiDown=ai_down,
                  fallbacks=sum(1 for r in results if r.status == "fallback"),
                  renderMs=int((time.perf_counter() - t1) * 1000))

        # 6. Phase 2 (CPU only). Any failure from here on is final: a retry would render every clip again.
        def final(f: Failure) -> JobResult:
            return fail(rt, repo, job, vid, final_failure(f), jlog)

        out = tmp / "story.mp4"
        try:
            total, results = _join(repo, job, vid, progress, jlog, tools, encoder, clips, results,
                                   [s.seq for s in scenes], width, height, fps, audio.path if audio else None, out,
                                   tmp / "join", ctx_for)
        except vapi.VideoStopped:
            raise LostLock(job["id"]) from None
        except LostLock:
            raise
        except vapi.VideoError as err:
            if isinstance(err, vapi.EngineFailed):
                jlog.warning("join_failed", reason=err.reason, detail=str(err.__cause__ or "")[-500:])
            return final(video_job.failure_of(err))
        except Exception as exc:  # noqa: BLE001 - a bug in phase 2 must not re-render every clip on a retry
            jlog.error("join_crashed", error=type(exc).__name__)
            return final(policy.video_output_invalid())
        run_ms = tts_ms + int((time.perf_counter() - t1) * 1000)

        # 7. Validate the story (the V2 rules; with a voiceover also an aac mono 48 kHz track of the same length).
        problems = _problems(out, width, height, fps, total, audio is not None)
        if problems is None:
            return final(policy.video_output_invalid())
        if problems:
            jlog.warning("output_invalid", problems=problems)
            return final(policy.video_output_invalid())

        # 8. Poster (full size, q85) and its 256 px thumbnail.
        try:
            png = tmp / "poster.png"
            ffmpeg.extract_poster(out, png)
            poster, thumb = video_job._posters(png)
        except vapi.VideoError as err:
            return final(video_job.failure_of(err))
        mp4 = out.read_bytes()

        # 9. Upload, only while the job and the video are still ours (touch raises LostLock otherwise).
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
            video_job._delete_quietly(rt, uploaded, jlog)  # leave nothing half-done
            return final(policy.video_storage_failure("upload_failed"))

        duration_ms = round(total * 1000 / fps)
        audio_ms = min(audio.duration_ms, duration_ms) if audio is not None else None
        doc = coherency.coherency_json(results, coherency.identity(refs), final=True)
        weak = sum(1 for r in results if r.status != "ok")
        stats = {
            "jobResult": {"videoId": str(vid), "storageKey": keys_out["video"], "posterKey": keys_out["poster"],
                          "thumbKey": keys_out["thumb"], "engine": label, "ttsEngine": tts_label, "runMs": run_ms,
                          "bytes": len(mp4), "width": width, "height": height, "fps": fps, "frames": total,
                          "scenes": n, "audioMs": audio_ms, "coherency": doc.get("score"), "weakScenes": weak,
                          "retries": retries_used},
            "video": {"storage_key": keys_out["video"], "poster_key": keys_out["poster"], "thumb_key": keys_out["thumb"],
                      "width": width, "height": height, "fps": fps, "frames": total, "duration_ms": duration_ms,
                      "size_bytes": len(mp4), "run_ms": run_ms, "engine": label, "gpu_type": rt.gpu_type,
                      "audio_duration_ms": audio_ms, "tts_engine": tts_label,
                      "duration_s": story_policy.duration_s(total / fps), "coherency": json.dumps(doc)},
        }
        try:
            repo.finish_success(job, vid, stats, sql=FINISH_STORY_SQL)
        except LostLock:
            video_job._delete_quietly(rt, uploaded, jlog)  # canceled, erased or deleted meanwhile: leave nothing behind
            raise
    rt.stats["succeeded"] += 1
    jlog.info("job_succeeded", engine=label, ttsEngine=tts_label, scenes=n, runMs=run_ms, bytes=len(mp4),
              durationMs=duration_ms, coherency=doc.get("score"), weakScenes=weak, retries=retries_used)
    return JobResult("succeeded")


def _problems(out: Path, width: int, height: int, fps: int, frames_n: int, voiced: bool,
              max_bytes: int = vapi.MAX_VIDEO_BYTES) -> list[str] | None:
    """Why the joined story is not a valid output (empty = valid; None = it could not even be probed). `max_bytes`:
    the kind's size limit (a story's 50 MiB; a script passes SCRIPT_MAX_VIDEO_BYTES)."""
    try:
        info = ffmpeg.probe(out)
        faststart = ffmpeg.moov_before_mdat(out)
        ainfo = av.probe_audio(out) if voiced else None
    except (vapi.VideoError, OSError):
        return None
    problems = ffmpeg.output_problems(info, width, height, fps, frames_n / fps, faststart, max_bytes)
    if voiced:
        problems += av.audio_problems(ainfo, frames_n / fps)
    return problems


def _join(repo: Any, job: dict[str, Any], vid: Any, progress: ProgressWriter, jlog: Any,
          tools: ffmpeg.Tools, encoder: str, clips: list[_Clip], results: list[Any], seqs: list[int],
          width: int, height: int, fps: int, audio: Path | None, out: Path, jdir: Path,
          ctx_for: Any, *, bar: Any = story_policy, max_s: int = story.MAX_DURATION_S,
          max_bytes: int = vapi.MAX_VIDEO_BYTES, plans: list[Any] | None = None) -> tuple[int, list[Any]]:
    """Phase 2: colour gains (toward the first clip of each `seqs` value), trims and pieces per clip, one blend per
    dissolve, the final encode (re-run once at a lower bitrate when only the size rule fails). Returns the final
    frame count and the scene results with the joins as made and the seams measured. Touches the lock after every
    piece and before the final encode.

    Shared with story scripts (clipcart_local.script_job): `bar` is the progress/budget module (story_policy or
    script_policy: pieces_progress, final_progress, join_budget_s), `max_s` / `max_bytes` the kind's length and
    size limits, `plans` the clip plans when the caller already made them (the script lays its audio on them)."""
    n = len(clips)

    def piece_ctx(name: str) -> vapi.RunContext:
        return ctx_for(lambda _s, _f: None, jdir / name, PIECE_CAP_S)

    made = [r.join for r in results]
    if plans is None:
        plans = joins.plan_clips([c.frames for c in clips], made, fps)
    # plan_clips turns a dissolve next to a too-short body into a cut: ClipPlan.join is the seam as really made.
    final_joins = [p.join for p in plans]
    gains = coherency.plan_gains([coherency.color_stats(list(c.samples.values())) for c in clips],
                                 list(seqs), final_joins)
    seams: list[float | None] = [None]
    for i in range(1, n):  # the last frame kept of clip i-1 against the first frame kept of clip i, both corrected
        last = coherency.apply_gains(_nearest(clips[i - 1].samples, plans[i - 1].last_kept), gains[i - 1])
        first = coherency.apply_gains(_nearest(clips[i].samples, plans[i].first_kept), gains[i])
        seams.append(float(coherency.seam_delta_e(last, first)))
    results = [dataclasses.replace(r, join=final_joins[i], seam=seams[i]) for i, r in enumerate(results)]

    jdir.mkdir(parents=True, exist_ok=True)
    outs: list[dict[str, Path]] = []
    for i, (clip, plan) in enumerate(zip(clips, plans, strict=True)):
        outs.append(joins.piece_outs(jdir, i, plan))
        args = joins.normalise_args(clip.path, plan, width, height, fps, gains[i], outs[i], encoder)
        ffmpeg.run_ffmpeg(args, plan.kept, piece_ctx(f"c{i}"), tools=tools, cap_s=PIECE_CAP_S)
        repo.touch(job, vid)  # after every piece: phase 2 can take minutes
        video_job._safe_progress(progress, "rendering", jlog, bar.pieces_progress(i + 1, n))
    dissolves: dict[int, Path] = {}
    for i, plan in enumerate(plans):
        if plan.head_d:
            dissolves[i] = joins.dissolve_out(jdir, i)
            args = joins.dissolve_args(outs[i - 1]["tail"], outs[i]["head"], dissolves[i], width, height, fps,
                                       plan.head_d, encoder)
            ffmpeg.run_ffmpeg(args, plan.head_d, piece_ctx(f"x{i}"), tools=tools, cap_s=PIECE_CAP_S)
            repo.touch(job, vid)
    order = joins.concat_order(plans, outs, dissolves)
    list_file = jdir / "list.txt"
    # bytes: never CRLF on Windows; the frame counts become duration lines (no frame lost at a join)
    list_file.write_bytes(joins.concat_list(order, joins.concat_frames(plans), fps).encode("ascii"))
    total = int(joins.total_frames(plans))
    kbps = int(joins.video_kbps(total / fps, max_bytes))
    for attempt in range(2):
        repo.touch(job, vid)  # before the final encode (the longest single step of phase 2)
        ctx = ctx_for(lambda _s, f: video_job._safe_progress(progress, "rendering", jlog, bar.final_progress(f)),
                      jdir / f"final-{attempt}", bar.join_budget_s(n))
        args, total = joins.final_args(list_file, audio, out, total, fps, kbps, encoder, max_s=max_s)
        ffmpeg.run_ffmpeg(args, total, ctx, tools=tools, cap_s=bar.join_budget_s(n))
        if attempt == 0:
            problems = _problems(out, width, height, fps, total, audio is not None, max_bytes)
            if problems and all(p.startswith("bytes=") for p in problems) and out.stat().st_size > 0:
                jlog.warning("story_too_big", bytes=out.stat().st_size, kbps=kbps)
                kbps = max(1, int(kbps * SIZE_RETRY_FACTOR))
                continue
        break
    jlog.info("story_joined", frames=total, kbps=kbps, dissolves=final_joins.count("dissolve"),
              continues=final_joins.count("continue"))
    return total, results
