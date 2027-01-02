"""Story scripts: generate_story jobs whose video is kind "script" ("New video from a story"). story_job.process_story
hands them here before its kind check. A story of up to 160 scenes (dialogue and action lines, up to 8 characters)
becomes one lip-synced mp4 of up to 12 minutes.

Phase 0 parse videos.scenes + settings.script (clipcart_core.video.script), check ffmpeg and the engines (video,
        voice, lip-sync; no lip-sync engine = lipsync "none"), make the Ken Burns fallback and the face models, load
        every cast portrait (scoped to the video's user) and its face embedding.
Phase 1 "preparing": the keyframes are made by the GPU pool (one generation per setup in the video's pack). The main
        thread polls them every PICTURE_POLL_S (touching the lock) and, between polls, speaks the scenes one TTS
        call each. A voice engine that is down fails the job (retryable) before any GPU clip is paid for; a line
        with nothing speakable becomes a silent scene; a very short line ("No.") is padded with silence up to
        MIN_AUDIO_MS so it is still spoken. Keyframes that fail or do not come within PICTURES_WAIT_S
        fall back (script.keyframe_fallback): a single shot -> the speaker's portrait, any other -> an earlier
        keyframe of the same place, else the first portrait; nothing at all -> a final failure.
Phase 2 the real cut: the scene lengths come from the measured speech; scenes past the model's longest video
        (plan.max_s: 12 minutes, 1 minute on ltx_13b and ltx_2_5) are dropped (the cut only moves earlier than the web's
        plannedCut) and the report says where.
Models  settings.script.model picks the video engine: ltx_13b -> rt.video_engines["ltx13_modal"] (LTX 13B on an L40S),
        ltx_2_5 -> rt.video_engines["ltx25_modal"] (LTX-2.5 on an H100, start frame only); not loaded = a retryable
        ENGINE_UNAVAILABLE; ltx_2b the configured engine.
Phase 3 the scenes, SCENE_PARALLEL at a time (a thread pool; submitted in order). Each scene: a stored part from an
        earlier attempt is downloaded and re-checked; else LTX segments of at most SEGMENT_FRAMES at 25 fps (a later
        segment starts on the previous one's last frame; only the last is conditioned on the keyframe as its end
        frame), joined, checked against the keyframe's face (a retry with a new seed, MAX_TRIES per scene and a
        script-wide retry budget), Ken Burns of the keyframe when the AI is out of tries, time or down; then the
        on-screen speaker's lips are synced to their line (a failure keeps the plain clip: lipsync "plain"), and
        the part is stored. Modal full (modal_limit) or a render that timed out while still queued waits and tries
        again (BACKOFF_S) instead of counting as the engine being down; past the last wait only that scene falls
        back to Ken Burns (M9). A stopped job uploads no more parts.
        Thread rules: the tasks never touch the DB or the lock. They write progress into a shared dict and return
        their result; the main thread waits WAIT_S at a time, touches the lock at least every TOUCH_EVERY_S, writes
        progress and the live coherency report, and logs. A LostLock (or any exit) sets the stop event: every
        remote call is cancelled (should_stop), queued scenes are dropped (cancel_futures) and the error is raised
        on the main thread. CPU checks run at most CPU_CHECKS at a time.
Phase 4 the join (story_job._join at 25 fps, max_s 720, max_bytes 200 MiB): a cut inside a place, a dissolve where it
        changes, colour matched per place; one 48 kHz voice track (script.timeline_audio, never through check_wav);
        validate, poster, upload, finish (FINISH_SCRIPT_SQL), delete the parts. A failure here keeps its own retry
        rule: a retry resumes from the parts. The parts are deleted on success and on a final failure (everything
        under the video's parts/ prefix, also parts a scene still running stored after the stop).

Logs carry ids, codes, counts, scores and timings; never a line of the story, a name, a description or a place.
"""

from __future__ import annotations

import dataclasses
import json
import tempfile
import threading
import time
import wave
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

import numpy as np

from clipcart_core.lipsync.api import LipSyncError
from clipcart_core.log import get_logger
from clipcart_core.talking.api import MIN_AUDIO_MS, TtsSettings, VoiceUnavailable
from clipcart_core.talking.script import prepare_script
from clipcart_core.talking.wav import check_wav
from clipcart_core.timing import Deadline
from clipcart_core.video import api as vapi
from clipcart_core.video import coherency, ffmpeg, frames, joins, prepare, script, story

from clipcart_local import policy, script_policy, story_job, story_policy, video_job
from clipcart_local.db import LostLock
from clipcart_local.policy import Failure
from clipcart_local.progress import ProgressWriter
from clipcart_local.storage import StorageError, StorageNotFound
from clipcart_local.videos_db import FINISH_SCRIPT_SQL

if TYPE_CHECKING:
    from clipcart_local.worker import JobResult, Runtime

log = get_logger(component="clipcart-local-worker")

__all__ = ["FINISH_SCRIPT_SQL", "process_script"]
FPS = script.SCRIPT_FPS
SEGMENT_SEED_STEP = 104_729  # segment j of an attempt: its seed + j * this
SILENT = frozenset({"NO_SPEECH", "SCRIPT_TOO_LONG", "VALIDATION_FAILED"})  # TTS outcomes that make a scene silent

_sleep = time.sleep  # tests replace it


@dataclass
class _Speech:
    samples: np.ndarray  # mono float32 -1..1
    rate: int
    ms: int


@dataclass
class _Out:
    """One finished scene (returned by a task to the main thread)."""

    clip: Any  # story_job._Clip
    status: str
    tries: int
    lipsync: str
    segments: int
    cast_scores: dict[int, float | None]
    key: str | None  # its stored part (None: the upload failed)


class _Shared:
    """What the parallel scenes share: the stop event, the AI-down event, the retry budget and the engine failure
    streak (both under one lock), the CPU check slots and the progress fractions (written by the tasks, read by the
    main thread)."""

    def __init__(self, n: int) -> None:
        self.stop = threading.Event()
        self.ai_down = threading.Event()
        self.lock = threading.Lock()
        self.retries = 0
        self.failures_in_a_row = 0
        self.cpu = threading.Semaphore(script_policy.CPU_CHECKS)
        self.fractions = [0.0] * n

    def take_retry(self, budget: int) -> bool:
        with self.lock:
            if self.retries >= budget:
                return False
            self.retries += 1
            return True

    def engine_result(self, err: vapi.VideoError | None, hung: bool) -> bool:
        """Count an engine failure (None = the engine made a clip); True when the AI engine is now down."""
        with self.lock:
            if err is None:
                self.failures_in_a_row = 0
                return self.ai_down.is_set()
            self.failures_in_a_row = self.failures_in_a_row + 1 if story_job.engine_failure(err) else 0
            if story_job.engine_down(err, hung=hung, in_a_row=self.failures_in_a_row):
                self.ai_down.set()
            return self.ai_down.is_set()


def pad_short_wav(path: Path) -> None:
    """A line shorter than MIN_AUDIO_MS ("No.") is still a line: silence is added after it up to the minimum, so
    check_wav does not drop it as "not speech". Anything unreadable is left for check_wav to refuse."""
    try:
        with wave.open(str(path), "rb") as w:
            params, data = w.getparams(), w.readframes(w.getnframes())
    except (wave.Error, EOFError, OSError):
        return
    size = params.sampwidth * params.nchannels
    have = len(data) // size if size else 0
    need = -(-MIN_AUDIO_MS * params.framerate // 1000)
    if 0 < have < need:
        with wave.open(str(path), "wb") as w:
            w.setparams(params)
            w.writeframes(data[: have * size] + bytes((need - have) * size))


def join_tools() -> tuple[ffmpeg.Tools, str]:
    """ffmpeg for the segments and the join: the tools and the H.264 encoder. EngineUnavailable without one of
    script.REQUIRED_FILTERS. Checked before anything is paid for."""
    tools = ffmpeg.find_tools()
    missing = sorted(script.REQUIRED_FILTERS - ffmpeg.list_filters(tools))
    if missing:
        raise vapi.EngineUnavailable("ffmpeg_missing_filter", f"This ffmpeg build lacks: {', '.join(missing)}.")
    return tools, ffmpeg.check_ffmpeg(tools)


def _cast_missing(i: int) -> Failure:
    return Failure("SOURCE_MISSING", "cast_source_deleted",
                   f"Character {i + 1}: their picture was deleted before the video started.", False)


def _cast_invalid(i: int, reason: str) -> Failure:
    return Failure("VALIDATION_FAILED", reason, f"Character {i + 1}: their picture could not be used.", False)


def no_pictures_failure() -> Failure:
    return Failure("INTERNAL", "keyframes_failed", "Could not make the scene pictures.", False)


def _crashed(k: int, n: int) -> Failure:
    return Failure("INTERNAL", "unexpected_local", f"Scene {k} of {n}: An unexpected error occurred.", False)


def process_script(rt: Runtime, job: dict[str, Any], repo: Any, video: dict[str, Any], jlog: Any) -> JobResult:
    """Run one claimed generate_story job of a kind "script" video to a final DB state. LostLock and
    KeyboardInterrupt propagate (after the scene threads were stopped)."""
    from clipcart_local.worker import JobResult

    vid = video_job._video_id(job)
    user = video["user_id"]
    char = video.get("character_id")
    store = getattr(rt.storage, "inner", rt.storage)  # parts bypass the reference cache (M14)
    parts_prefix = policy.video_parts_prefix(user, char, vid)
    parts: set[str] = set()  # every part key known to exist (listed or uploaded by this attempt)

    def delete_parts() -> None:
        lister = getattr(store, "list_prefix", None)
        if callable(lister):  # also the parts of scenes that were still running when the job stopped
            try:
                parts.update(o["key"] for o in lister(parts_prefix, 1000))
            except StorageError as exc:
                jlog.warning("parts_list_failed", error=str(exc))
        video_job._delete_quietly(rt, sorted(parts), jlog)

    def fail(f: Failure) -> JobResult:
        res = video_job._fail(rt, repo, job, vid, f, jlog)
        if res.status == "failed":  # final: nothing will resume from the parts
            delete_parts()
        return res

    engine, tts, lip = rt.video_engine, rt.tts_engine, getattr(rt, "lipsync_engine", None)
    if engine is None or tts is None:
        return fail(video_job.failure_of(vapi.EngineUnavailable("engine_not_loaded")))
    try:
        scenes, plan = script.parse_script(repo.load_scenes(vid), video.get("settings"))
    except ValueError:
        return fail(policy.video_payload_failure())
    want = script.MODEL_ENGINE.get(plan.model)  # the dropdown's model (ltx_13b -> its own engine), else the configured one
    if want is not None:
        alt = (getattr(rt, "video_engines", None) or {}).get(want)
        if alt is None:
            jlog.warning("model_unavailable", model=plan.model)
            return fail(video_job.failure_of(vapi.EngineUnavailable(f"{want}_not_loaded")))
        engine = alt
    n = len(scenes)
    deadline = Deadline(script_policy.script_deadline_s(n))
    label, tts_label = vapi.engine_label(engine), vapi.engine_label(tts)
    lip_name = str(getattr(lip, "name", "none")) if lip is not None else "none"
    is_kb = getattr(engine, "name", "") == "kenburns"  # the configured engine is Ken Burns: one try, no fallback
    seed = int(video["seed"])
    started = False

    def write(stage: str, p: int) -> None:
        nonlocal started
        if not started:  # the first write also sets status=running, started_at, queue_ms, engine
            repo.mark_started(vid, stage, p, label, rt.gpu_type)
            started = True
        else:
            repo.write_progress(vid, stage, p)
        if rt.alive is not None:
            rt.alive()

    progress = ProgressWriter(write, min_interval=rt.progress_interval, clock=rt.clock, mapper=lambda _s, p: p)
    progress.update("preparing", script_policy.PREPARING)
    pictures = [0, len(plan.setups)]
    voices = [0, sum(1 for s in scenes if script.voice_of(s, plan) is not None)]
    cut: dict[str, int] | None = (None if plan.planned_cut is None else
                                  {"line": plan.planned_cut[0], "lines": plan.planned_cut[1]})
    done: dict[int, Any] = {}  # scene index -> coherency.ScriptSceneResult
    cast_scores: dict[int, dict[int, float | None]] = {}

    def report(final: bool = False) -> dict[str, Any]:
        return coherency.script_coherency_json(
            [done[k] for k in sorted(done)], pictures=(pictures[0], pictures[1]), voices=(voices[0], voices[1]),
            identity=coherency.identity_by_cast([cast_scores[k] for k in sorted(cast_scores)]), cut=cut,
            final=final)

    def write_coherency() -> None:
        try:
            repo.write_coherency(vid, report())
        except Exception as exc:  # noqa: BLE001 - the live report is best effort; the finish writes the final one
            jlog.warning("coherency_write_failed", error=type(exc).__name__)

    def safe(p: int, stage: str = "preparing") -> None:
        video_job._safe_progress(progress, stage, jlog, p)

    write_coherency()  # a retry starts from an empty report
    jlog.info("job_claimed", kind="script", engine=label, ttsEngine=tts_label, lipsync=lip_name, scenes=n,
              setups=len(plan.setups), cast=len(plan.cast), narrator=plan.narrator_voice is not None)

    # 0. Can this engine make the scenes (the aspect, a plain camera)? ffmpeg, the fallback, the face models.
    caps = vapi.capabilities_of(engine)
    probe_req = vapi.VideoRequest(aspect=plan.aspect, duration_s=story.CLIP_S, seed=seed)
    if set(caps.unsupported(probe_req, False)) - {"intensity"}:
        return fail(policy.unsupported_setting_failure())
    try:
        tools, encoder = join_tools()
        fb_engine = engine if is_kb else story_job.fallback_engine()  # built before the pool (M8)
    except vapi.VideoError as err:
        return fail(video_job.failure_of(err))
    faces = rt.faces if rt.faces is not None else story_job.story_faces(jlog)

    # 0b. The cast portraits: live rows of this user only (ids from settings, keys from the rows).
    portraits: list[Any] = []
    portrait_embs: dict[int, Any] = {}
    for i, member in enumerate(plan.cast):
        key = repo.load_cast_image(video, member.image)
        if key is None:
            return fail(_cast_missing(i))
        try:
            portraits.append(prepare.load_source(rt.storage.get(key)))
        except StorageNotFound:
            return fail(_cast_missing(i))
        except StorageError as exc:
            jlog.warning("source_download_failed", member=i + 1, error=str(exc))
            return fail(policy.video_storage_failure("source_download_failed"))
        except vapi.VideoError as err:
            return fail(_cast_invalid(i, err.reason))
        portrait_embs[i] = None
        if faces is not None:
            try:
                portrait_embs[i] = coherency.reference_embedding(np.asarray(portraits[i].convert("RGB")), faces)
            except Exception as exc:  # noqa: BLE001 - no embedding: that member's face score is skipped
                jlog.warning("face_reference_failed", member=i + 1, error=type(exc).__name__)

    tmp_root = video_job.video_tmp_root()
    tmp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=tmp_root, prefix="sc-", ignore_cleanup_errors=True) as td:
        tmp = Path(td)

        # 1. Pictures (polled) and voices (spoken between the polls), both on this thread.
        keyframes: dict[int, Any] = {}  # setup index -> keyframe image
        keyframe_ids: dict[int, str] = {}
        pending = set(range(len(plan.setups)))
        to_speak = [k for k, s in enumerate(scenes) if script.voice_of(s, plan) is not None]
        speech: dict[int, _Speech] = {}
        t_pic = rt.clock()
        t0 = time.perf_counter()

        def poll_pictures() -> None:
            rows = repo.load_script_keyframes(video)
            for i in sorted(pending):
                row = rows.get(plan.setups[i].generation_id.lower())
                status = row["status"] if row else "missing"
                if status == "succeeded" and row.get("storage_key"):
                    try:
                        keyframes[i] = prepare.load_source(rt.storage.get(row["storage_key"]))
                        keyframe_ids[i] = str(row.get("image_id") or "")
                    except StorageNotFound:
                        jlog.warning("keyframe_missing", setup=i + 1)
                    except StorageError as exc:  # try again at the next poll
                        jlog.warning("keyframe_download_failed", setup=i + 1, error=str(exc))
                        continue
                    except vapi.VideoError as err:
                        jlog.warning("keyframe_invalid", setup=i + 1, reason=err.reason)
                elif status in ("queued", "running"):
                    continue
                else:
                    jlog.warning("keyframe_failed", setup=i + 1, status=status)
                pending.discard(i)
            pictures[0] = pictures[1] - len(pending)

        def speak(k: int) -> JobResult | None:
            """One scene's voice into speech[k] (nothing when it is silent). A JobResult = the job is over."""
            sc = scenes[k]
            voice = script.voice_of(sc, plan)
            sub = tmp / "voice" / f"{k:03d}"
            sub.mkdir(parents=True, exist_ok=True)
            ctx = vapi.RunContext(on_progress=lambda _s, _f: None,
                                  deadline=Deadline(max(1.0, min(script_policy.VOICE_CAP_S, deadline.remaining()))),
                                  should_stop=lambda: False, tmp_dir=sub)
            try:
                text = prepare_script(sc.text)
                tts.speak(text, str(voice), TtsSettings(), sub / "speech.wav", ctx)
                pad_short_wav(sub / "speech.wav")
                audio = check_wav(sub / "speech.wav")
                samples, rate = script.read_wav((sub / "speech.wav").read_bytes())
            except vapi.VideoStopped:
                raise LostLock(job["id"]) from None
            except VoiceUnavailable as err:
                return fail(video_job.failure_of(err))
            except vapi.VideoError as err:
                if err.code in SILENT:  # nothing speakable, too long, or not a valid line: a silent scene
                    jlog.info("scene_silent", scene=k + 1, reason=err.reason)
                    voices[0] += 1  # handled: the counter still reaches its total
                    return None
                if isinstance(err, vapi.EngineFailed):
                    jlog.warning("tts_failed", scene=k + 1, reason=err.reason)
                return fail(video_job.failure_of(err))  # the voice engine is down: retry before any GPU spend
            except ValueError:
                jlog.warning("tts_failed", scene=k + 1, reason="bad_audio")
                return fail(policy.video_output_invalid())
            speech[k] = _Speech(samples, rate, audio.duration_ms)
            voices[0] += 1
            return None

        while True:
            if pending:
                poll_pictures()
            repo.touch(job, vid)
            safe(script_policy.preparing_progress(pictures[0] + voices[0], pictures[1] + voices[1]))
            write_coherency()
            if pending and (rt.clock() - t_pic >= script_policy.PICTURES_WAIT_S or deadline.expired()):
                jlog.warning("keyframes_late", missing=len(pending))
                pending.clear()
                pictures[0] = pictures[1]
            if not pending and not to_speak:
                break
            next_poll = rt.clock() + script_policy.PICTURE_POLL_S
            last_touch = rt.clock()
            while to_speak and (not pending or rt.clock() < next_poll):
                res = speak(to_speak.pop(0))
                if res is not None:
                    return res
                if rt.clock() - last_touch >= script_policy.TOUCH_EVERY_S:
                    repo.touch(job, vid)
                    last_touch = rt.clock()
            if pending and not to_speak:
                _sleep(max(0.0, next_poll - rt.clock()))
        jlog.info("prepared", keyframes=len(keyframes), setups=len(plan.setups), voiced=len(speech),
                  prepareMs=int((time.perf_counter() - t0) * 1000))

        # 2. The real cut: lengths from the measured speech; never past the model's longest video (plan.max_s).
        lengths = [script.scene_frames(speech[k].ms if k in speech else 0, FPS) for k in range(n)]
        keep = script.real_cut(lengths, FPS, plan.max_s)
        if keep < n:
            lines = plan.planned_cut[1] if plan.planned_cut else scenes[-1].line
            cut = {"line": scenes[keep].line, "lines": max(lines, scenes[keep].line)}
            jlog.info("script_cut", kept=keep, of=n)
            scenes, lengths, n = scenes[:keep], lengths[:keep], keep

        # 3. Where each scene starts: its keyframe, else the fallback picture. Scene 1's start sets the size.
        starts: list[tuple[Any, str]] = []
        for k, sc in enumerate(scenes):
            if sc.setup in keyframes:
                starts.append((keyframes[sc.setup], f"k:{keyframe_ids.get(sc.setup, '')}"))
                continue
            fb = script.keyframe_fallback(sc, plan, keyframes)
            if fb is None:
                return fail(no_pictures_failure())
            kind, i = fb
            if kind == "setup":
                starts.append((keyframes[i], f"k:{keyframe_ids.get(i, '')}"))
            else:
                ref = plan.cast[i].image
                starts.append((portraits[i], f"p:{ref.image_id or ref.photo_id}"))
        try:
            first = engine.plan(starts[0][0].width, starts[0][0].height, vapi.VideoRequest(
                aspect=plan.aspect, duration_s=story.CLIP_S, seed=seed))
        except ValueError:
            return fail(policy.video_payload_failure())
        width, height = first.width, first.height
        fitted = []
        for k, (img, _) in enumerate(starts):
            try:
                fitted.append(prepare.fit(img, width, height))
            except vapi.VideoError as err:
                return fail(story_job._scene_invalid(k + 1, n, err.reason))

        existing: set[str] = set()
        lister = getattr(store, "list_prefix", None)
        if callable(lister):
            try:
                existing = {o["key"] for o in lister(parts_prefix, 1000)}
            except StorageError as exc:
                jlog.warning("parts_list_failed", error=str(exc))
        parts |= existing

        shared = _Shared(n)
        ctx_args = SimpleNamespace(tmp=tmp, deadline=deadline, shared=shared, tools=tools, encoder=encoder)

        def task(k: int) -> _Out:
            return _render_scene(rt, k, n, scenes[k], plan, fitted[k], starts[k][1], speech.get(k), lengths[k],
                                 (width, height), first, engine, fb_engine, is_kb, lip, faces, portrait_embs, seed,
                                 label, tts_label, lip_name, store, existing,
                                 lambda sha, outcome, k=k: policy.video_part_key(user, char, vid, k, sha, outcome),
                                 lambda sha, k=k: policy.video_part_stem(user, char, vid, k, sha), ctx_args, jlog)

        safe(script_policy.RENDER_START, "rendering")
        t1 = time.perf_counter()
        outs: dict[int, _Out] = {}
        failure: Failure | None = None
        pool = ThreadPoolExecutor(max_workers=script.SCENE_PARALLEL, thread_name_prefix="clipcart-scene")
        try:
            futures: dict[Future[_Out], int] = {pool.submit(task, k): k for k in range(n)}
            waiting = set(futures)
            last_touch = rt.clock()
            while waiting:
                finished, waiting = wait(waiting, timeout=script_policy.WAIT_S, return_when=FIRST_COMPLETED)
                for fut in sorted(finished, key=lambda f: futures[f]):
                    k = futures[fut]
                    exc = fut.exception()
                    if exc is None:
                        out = fut.result()
                        outs[k] = out
                        if out.key:
                            parts.add(out.key)
                        cast_scores[k] = out.cast_scores
                        done[k] = _scene_report(k, scenes[k], out)
                        jlog.info("scene_ready", scene=k + 1, of=n, status=out.status, tries=out.tries,
                                  lipsync=out.lipsync, segments=out.segments, face=out.clip.face)
                    elif failure is None and not shared.stop.is_set():
                        if isinstance(exc, vapi.VideoError) and not isinstance(exc, vapi.VideoStopped):
                            failure = story_job.scene_failure(exc, k + 1, n)
                        else:
                            jlog.error("scene_crashed", scene=k + 1, error=type(exc).__name__)
                            failure = _crashed(k + 1, n)
                if failure is not None:
                    break
                if finished or rt.clock() - last_touch >= script_policy.TOUCH_EVERY_S:
                    repo.touch(job, vid)
                    last_touch = rt.clock()
                if finished:
                    write_coherency()
                safe(script_policy.render_progress([1.0 if k in outs else shared.fractions[k] for k in range(n)]),
                     "rendering")
        except BaseException:
            shared.stop.set()
            raise
        finally:
            if failure is not None or len(outs) < n:
                shared.stop.set()
            pool.shutdown(wait=True, cancel_futures=True)
        if failure is not None:
            return fail(failure)
        jlog.info("scenes_ready", scenes=n, retries=shared.retries, aiDown=shared.ai_down.is_set(),
                  fallbacks=sum(1 for o in outs.values() if o.status == "fallback"),
                  synced=sum(1 for o in outs.values() if o.lipsync == "synced"),
                  renderMs=int((time.perf_counter() - t1) * 1000))

        # 4. The join: one voice track, then story_job._join at 25 fps with the script's limits.
        clips = [outs[k].clip for k in range(n)]
        planned = script.planned_joins(scenes)
        results = [done[k].result for k in range(n)]
        out = tmp / "story.mp4"
        try:
            plans = joins.plan_clips([c.frames for c in clips], planned, FPS)
            total = int(joins.total_frames(plans))
            track = script.timeline_audio(
                plans, [script.resample(speech[k].samples, speech[k].rate) if k in speech else None
                        for k in range(n)], FPS, total, script.speech_offset_s(FPS))
            wav = tmp / "voice" / "timeline.wav"
            wav.parent.mkdir(parents=True, exist_ok=True)
            wav.write_bytes(script.wav_bytes(track, story.AUDIO_RATE))

            def ctx_for(stage_progress: Any, sub: Path, cap_s: float) -> vapi.RunContext:
                sub.mkdir(parents=True, exist_ok=True)
                return vapi.RunContext(on_progress=stage_progress,
                                       deadline=Deadline(max(1.0, min(cap_s, deadline.remaining()))),
                                       should_stop=lambda: False, tmp_dir=sub)

            total, results = story_job._join(
                repo, job, vid, progress, jlog, tools, encoder, clips, results, [s.place for s in scenes], width,
                height, FPS, wav, out, tmp / "join", ctx_for, bar=script_policy, max_s=plan.max_s,
                max_bytes=script.SCRIPT_MAX_VIDEO_BYTES, plans=plans)
        except vapi.VideoStopped:
            raise LostLock(job["id"]) from None
        except LostLock:
            raise
        except vapi.VideoError as err:
            if isinstance(err, vapi.EngineFailed):
                jlog.warning("join_failed", reason=err.reason, detail=str(err.__cause__ or "")[-500:])
            return fail(video_job.failure_of(err))  # its own retry rule: a retry resumes from the parts
        except Exception as exc:  # noqa: BLE001 - a bug in the join must not loop on retries
            jlog.error("join_crashed", error=type(exc).__name__)
            return fail(policy.video_output_invalid())
        for k, r in enumerate(results):  # the seams as measured
            done[k] = dataclasses.replace(done[k], result=r)
        run_ms = int((time.perf_counter() - t0) * 1000)

        problems = story_job._problems(out, width, height, FPS, total, True, script.SCRIPT_MAX_VIDEO_BYTES)
        if problems is None or problems:
            jlog.warning("output_invalid", problems=problems)
            return fail(policy.video_output_invalid())
        try:
            png = tmp / "poster.png"
            ffmpeg.extract_poster(out, png)
            poster, thumb = video_job._posters(png)
        except vapi.VideoError as err:
            return fail(video_job.failure_of(err))
        mp4 = out.read_bytes()

        safe(script_policy.UPLOADING, "uploading")
        progress.flush()
        repo.touch(job, vid)
        keys_out = {"video": policy.video_key(user, char, vid), "poster": policy.poster_key(user, char, vid),
                    "thumb": policy.poster_thumb_key(user, char, vid)}
        uploaded: list[str] = []
        try:
            for key, body, ctype in ((keys_out["video"], mp4, "video/mp4"), (keys_out["poster"], poster, "image/webp"),
                                     (keys_out["thumb"], thumb, "image/webp")):
                rt.storage.put(key, body, ctype)
                uploaded.append(key)
        except StorageError as exc:
            jlog.warning("upload_failed", error=str(exc))
            video_job._delete_quietly(rt, uploaded, jlog)
            return fail(policy.video_storage_failure("upload_failed"))

        duration_ms = round(total * 1000 / FPS)
        doc = report(final=True)
        weak = int(doc["weak"])
        stats = {
            "jobResult": {"videoId": str(vid), "storageKey": keys_out["video"], "posterKey": keys_out["poster"],
                          "thumbKey": keys_out["thumb"], "engine": label, "ttsEngine": tts_label,
                          "lipsyncEngine": lip_name, "runMs": run_ms, "bytes": len(mp4), "width": width,
                          "height": height, "fps": FPS, "frames": total, "scenes": n, "audioMs": duration_ms,
                          "coherency": doc.get("score"), "weakScenes": weak, "retries": shared.retries,
                          "cut": cut is not None},
            "video": {"storage_key": keys_out["video"], "poster_key": keys_out["poster"],
                      "thumb_key": keys_out["thumb"],
                      "width": width, "height": height, "fps": FPS, "frames": total, "duration_ms": duration_ms,
                      "size_bytes": len(mp4), "run_ms": run_ms, "engine": label, "gpu_type": rt.gpu_type,
                      "audio_duration_ms": min(duration_ms, plan.max_s * 1000), "tts_engine": tts_label,
                      "duration_s": story_policy.duration_s(total / FPS, plan.max_s),
                      "coherency": json.dumps(doc)},
        }
        try:
            repo.finish_success(job, vid, stats, sql=FINISH_SCRIPT_SQL)
        except LostLock:
            video_job._delete_quietly(rt, uploaded, jlog)
            raise
    delete_parts()
    rt.stats["succeeded"] += 1
    jlog.info("job_succeeded", kind="script", engine=label, scenes=n, runMs=run_ms, bytes=len(mp4),
              durationMs=duration_ms, coherency=doc.get("score"), weakScenes=weak, retries=shared.retries)
    return JobResult("succeeded")


def _scene_report(k: int, sc: script.ScriptScene, out: _Out) -> coherency.ScriptSceneResult:
    """The scene's line in the report: a cast face under FACE_WEAK turns an ok scene weak; face = the on-screen
    speaker's portrait score, else the lowest of the shot's."""
    scores = {m: s for m, s in out.cast_scores.items() if s is not None}
    speaker = script.on_screen_speaker(sc)
    face = scores.get(speaker) if speaker is not None and speaker in scores else min(scores.values(), default=None)
    status = out.status
    if status == "ok" and any(s < coherency.FACE_WEAK for s in scores.values()):
        status = "weak"
    c = out.clip
    result = coherency.SceneResult(status=status, tries=out.tries, face=c.face, flicker=float(c.motion.flicker),
                                   frozen=bool(c.motion.frozen), black=bool(c.motion.black),
                                   join="cut", seam=None)
    return coherency.ScriptSceneResult(index=k, result=result, lipsync=out.lipsync, segments=out.segments, face=face)


def _inspect(path: Path, w: int, h: int, count: int, ref: Any, faces: Any, sh: _Shared, sub: Path,
             deadline: Deadline, jlog: Any) -> Any:
    """Probe and check one scene clip (at most CPU_CHECKS at a time). None = not a valid clip."""
    try:
        info = ffmpeg.probe(path)
    except (vapi.VideoError, OSError):
        return None
    problems = ffmpeg.output_problems(info, w, h, FPS, count / FPS, True, script.SCRIPT_MAX_VIDEO_BYTES)
    if problems:
        jlog.warning("output_invalid", problems=problems)
        return None
    count = story_job._clip_count(info, count)
    sub.mkdir(parents=True, exist_ok=True)
    ctx = vapi.RunContext(on_progress=lambda _s, _f: None,
                          deadline=Deadline(max(1.0, min(script_policy.CHECK_S, deadline.remaining()))),
                          should_stop=sh.stop.is_set, tmp_dir=sub)
    indices = story_job._sample_indices(count, FPS)
    with sh.cpu:
        try:
            motion = coherency.motion_stats(frames.sample_grey(path, ctx))
            rgb = frames.sample_rgb(path, indices, ctx)
        except vapi.VideoStopped:
            raise
        except (vapi.VideoError, OSError, ValueError) as exc:
            jlog.warning("clip_check_failed", error=type(exc).__name__)
            return None
        face = None
        if faces is not None and ref is not None:
            try:
                face = coherency.face_score(rgb, ref, faces)
            except Exception as exc:  # noqa: BLE001 - a face model error skips the face check, never the clip
                jlog.warning("face_check_failed", error=type(exc).__name__)
    return story_job._Clip(path, count, dict(zip(indices, rgb, strict=True)), motion, face)


def _render_scene(rt: Any, k: int, n: int, sc: script.ScriptScene, plan: script.ScriptPlan, start: Any,
                  start_id: str, speech: _Speech | None, total: int, size: tuple[int, int], first: Any, engine: Any,
                  fb_engine: Any, is_kb: bool, lip: Any, faces: Any, portrait_embs: dict[int, Any], seed: int,
                  label: str, tts_label: str, lip_name: str, store: Any, existing: set[str], part_key: Any,
                  part_stem: Any, c: Any, jlog: Any) -> _Out:
    """One scene on a pool thread: resume its part, or render (AI segments with checks and retries, else Ken
    Burns), lip-sync the on-screen speaker and store the part. Never touches the DB or the lock. Raises VideoError
    for a scene that cannot be made at all (the job fails with it) and VideoStopped once the stop event is set."""
    sh: _Shared = c.shared
    w, h = size
    tmp: Path = c.tmp / f"scene-{k + 1:03d}"
    jlog = jlog.bind(scene=k + 1)
    segs = [total] if is_kb else script.segment_frames(speech.ms if speech else 0, FPS)
    speaker = script.on_screen_speaker(sc)
    voice = script.voice_of(sc, plan)
    spec = {"v": 1, "k": k, "kind": sc.kind, "speaker": sc.speaker, "shot": sc.shot, "cast": list(sc.cast),
            "text": sc.text, "direction": sc.direction, "place": plan.places[sc.place], "style": plan.style,
            "people": [plan.cast[i].description for i in sc.cast], "start": start_id, "seed": seed, "voice": voice,
            "speechMs": speech.ms if speech else 0, "frames": total, "size": [w, h], "engine": label,
            "tts": tts_label,
            "lipsync": f"{lip_name}@{getattr(lip, 'version', '')}" if lip is not None else lip_name}
    sha = script.part_hash(spec)
    stem = part_stem(sha)

    def frac(f: float) -> None:
        sh.fractions[k] = max(sh.fractions[k], min(1.0, f))

    def ctx(sub: Path, cap_s: float, on_progress: Any = None) -> vapi.RunContext:
        sub.mkdir(parents=True, exist_ok=True)
        return vapi.RunContext(on_progress=on_progress or (lambda _s, _f: None),
                               deadline=Deadline(max(1.0, min(cap_s, c.deadline.remaining()))),
                               should_stop=sh.stop.is_set, tmp_dir=sub)

    ref = None  # the keyframe's own face: the retry decision (M10)
    cast_refs = {m: portrait_embs.get(m) for m in sc.cast}
    if faces is not None:
        try:
            with sh.cpu:
                ref = coherency.reference_embedding(np.asarray(start.convert("RGB")), faces)
        except Exception as exc:  # noqa: BLE001 - no reference: this scene's face check is skipped
            jlog.warning("face_reference_failed", error=type(exc).__name__)

    def scores(clip: Any) -> dict[int, float | None]:
        if faces is None or not cast_refs:
            return {m: None for m in sc.cast}
        try:
            with sh.cpu:
                return coherency.cast_face_scores(list(clip.samples.values()), cast_refs, faces)
        except Exception as exc:  # noqa: BLE001 - the report only
            jlog.warning("cast_face_failed", error=type(exc).__name__)
            return {m: None for m in sc.cast}

    # a. A part from an earlier attempt (same spec = same name): download, re-check, done.
    for key in sorted(x for x in existing if x.startswith(stem)):
        outcome = key[len(stem):len(stem) + 2]
        status = next((s for s, ch in script.PART_STATUS.items() if ch == outcome[:1]), None)
        lipsync = next((s for s, ch in script.PART_LIPSYNC.items() if ch == outcome[1:]), None)
        if status is None or lipsync is None:
            continue
        try:
            data = store.get(key, max_bytes=script.SCRIPT_MAX_VIDEO_BYTES)
        except StorageError as exc:
            jlog.warning("part_download_failed", error=str(exc))
            continue
        path = tmp / "part.mp4"
        tmp.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        clip = _inspect(path, w, h, total, ref, faces, sh, tmp / "part-check", c.deadline, jlog)
        if clip is not None:
            jlog.info("scene_resumed")
            frac(1.0)
            return _Out(clip, status, 0, lipsync, len(segs), scores(clip), key)

    prompt = script.scene_prompt(sc, plan)
    end_frame = bool(vapi.capabilities_of(engine).end_frame)
    # A talking shot keeps the camera still (the lips are synced afterwards); any other shot pushes in slowly.
    camera = "static" if speaker is not None else "slow_push"
    base = vapi.VideoSettings(width=w, height=h, fps=FPS, frames=segs[0], duration_s=max(1, round(total / FPS)),
                              motion=first.motion, seed=seed,
                              camera=camera if camera in vapi.capabilities_of(engine).cameras else first.camera)
    got = [False]  # the current segment's render reported progress (False at a timeout = it never left the queue)

    def render(attempt: int, sub: Path) -> Path:
        """All segments of one AI attempt -> one clip: a later segment starts on the previous one's last frame;
        only the last (of two or more) ends on the scene's picture."""
        paths: list[Path] = []
        prev = start
        for j, f in enumerate(segs):
            last = j == len(segs) - 1
            s = dataclasses.replace(base, frames=f, seed=(story_policy.scene_seed(seed, k, attempt)
                                                          + SEGMENT_SEED_STEP * j) % (2**63),
                                    end_image=start if (last and j > 0 and end_frame) else None)
            got[0] = False

            def on_clip(stage: str, f_: float, j: int = j) -> None:
                if stage == "rendering":
                    got[0] = True
                frac(0.7 * (j + (f_ if stage == "rendering" else 0.0)) / len(segs))

            cap = (rt.video_deadline_s if is_kb else
                   script_policy.attempt_cap_s(c.deadline.remaining(), n - k - 1, n, rt.video_deadline_s))
            vf = engine.make_video(prev, prompt, s, sub / f"seg-{j}.mp4", ctx(sub / f"seg-{j}", cap, on_clip))
            paths.append(vf.path)
            if not last:
                prev = frames.last_frame(vf.path, f, ctx(sub / f"last-{j}", script_policy.CHECK_S))
        if len(paths) == 1:
            return paths[0]
        args, _ = script.segments_args(paths, segs, FPS, sub / "scene.mp4", c.encoder)
        ffmpeg.run_ffmpeg(args, total, ctx(sub / "join", story_job.PIECE_CAP_S), tools=c.tools,
                          cap_s=story_job.PIECE_CAP_S)
        return sub / "scene.mp4"

    tries = 0
    waits = 0
    again = False  # the same try once more after a backoff (no new try, no retry budget)
    clip = None
    status = "ok"
    while is_kb or not sh.ai_down.is_set():
        if sh.stop.is_set():
            raise vapi.VideoStopped()
        if again:
            again = False
        else:
            if is_kb:
                if tries >= 1:
                    break
            elif tries >= script_policy.MAX_TRIES or (
                    tries >= 1 and not sh.take_retry(script_policy.retry_budget(n))):
                break
            elif not script_policy.can_try_ai(c.deadline.remaining(), n - k - 1, n, rt.video_deadline_s):
                jlog.info("ai_skipped", tries=tries, remainingS=int(c.deadline.remaining()))
                break
            tries += 1
        sub = tmp / f"try-{tries}-{waits}"
        try:
            path = render(tries - 1, sub)
        except vapi.VideoStopped:
            raise
        except vapi.VideoError as err:
            if is_kb:
                raise
            full = isinstance(err, vapi.EngineUnavailable) and err.reason == "modal_limit"
            queued = isinstance(err, vapi.VideoTimeout) and not got[0]
            delay = script_policy.backoff_s(waits) if (full or queued) else None
            if delay is not None:  # Modal is full, or the call never left its queue: wait, then the same try
                waits += 1
                again = True
                jlog.info("scene_backoff", reason=err.reason, waitS=delay)
                if sh.stop.wait(delay):
                    raise vapi.VideoStopped() from None
                continue
            if full or queued:  # still no room after the last wait: this scene falls back, the AI is not down (M9)
                jlog.warning("scene_attempt_failed", attempt=tries, code=err.code, reason=err.reason, engineDown=False)
                break
            down = sh.engine_result(err, isinstance(err, vapi.VideoTimeout))
            jlog.warning("scene_attempt_failed", attempt=tries, code=err.code, reason=err.reason, engineDown=down)
            continue
        sh.engine_result(None, False)
        checked = _inspect(path, w, h, total, ref, faces, sh, sub / "check", c.deadline, jlog)
        if checked is None:
            if is_kb:
                raise vapi.EngineFailed("output_invalid", "The video engine made an invalid file.")
            continue
        verdict = story_job._verdict(checked, is_kb)
        if verdict != "retry" or is_kb:  # Ken Burns as the engine: one try, a bad verdict is kept as weak
            clip, status = checked, ("weak" if verdict == "retry" else verdict)
            break
        jlog.info("scene_retry", attempt=tries, frozen=bool(checked.motion.frozen), face=checked.face)

    if clip is None:  # out of tries, out of time or the AI is down: Ken Burns of the start picture
        fb_cam = camera if camera in vapi.capabilities_of(fb_engine).cameras else "auto"
        req = vapi.VideoRequest(aspect=plan.aspect, duration_s=story.CLIP_S,
                                seed=story_policy.scene_seed(seed, k, 0), camera=fb_cam)
        try:
            s = fb_engine.plan(start.width, start.height, req)
        except ValueError:
            raise vapi.EngineFailed("fallback_plan", "The scene could not be planned.") from None
        s = dataclasses.replace(s, width=w, height=h, fps=FPS, frames=total, end_image=None)
        sub = tmp / "fallback"
        vf = fb_engine.make_video(start, prompt, s, sub / "clip.mp4", ctx(sub, rt.video_deadline_s))
        clip = _inspect(vf.path, w, h, total, ref, faces, sh, sub / "check", c.deadline, jlog)
        if clip is None:
            raise vapi.EngineFailed("output_invalid", "The video engine made an invalid file.")
        status = "fallback"
    frac(0.7)

    # b. Lip-sync of the on-screen speaker (a failure keeps the plain clip).
    lipsync = "none"
    if speaker is not None and speech is not None and lip is not None and lip_name != "none":
        clip, lipsync = _lipsync(clip, k, sc, speech, lip, portrait_embs.get(speaker), seed, w, h, sh, tmp,
                                 frac, jlog)
    frac(0.95)

    # c. Store the part (a retry resumes from it). A failed upload only costs the resume. A stopped job stores none.
    if sh.stop.is_set():
        raise vapi.VideoStopped()
    key = part_key(sha, script.PART_STATUS[status] + script.PART_LIPSYNC[lipsync])
    try:
        store.put(key, clip.path.read_bytes(), "video/mp4")
    except (StorageError, OSError) as exc:
        jlog.warning("part_upload_failed", error=type(exc).__name__)
        key = None
    frac(1.0)
    return _Out(clip, status, tries, lipsync, len(segs), scores(clip), key)


def _lipsync(clip: Any, k: int, sc: script.ScriptScene, speech: _Speech, lip: Any, emb: Any, seed: int, w: int,
             h: int, sh: _Shared, tmp: Path, frac: Any, jlog: Any) -> tuple[Any, str]:
    """The speaker's lips moved to their line: the wav is padded so the speech sits exactly where the timeline
    plays it. The result must keep the clip's size and frame count, else the plain clip stays ("plain")."""
    track = script.padded(speech.samples, speech.rate, script.speech_offset_s(FPS), clip.frames / FPS)
    wav = script.wav_bytes(track, speech.rate)
    waits = 0
    while True:
        try:
            res = lip.sync(clip.path.read_bytes(), wav, speaker_embedding=None if emb is None else
                           [float(x) for x in np.asarray(emb).reshape(-1)], fps=FPS,
                           seed=story_policy.scene_seed(seed, k, 0), should_stop=sh.stop.is_set,
                           on_progress=lambda f: frac(0.7 + 0.25 * max(0.0, min(1.0, f))))
        except LipSyncError as err:
            if err.code == "stopped" or sh.stop.is_set():
                raise vapi.VideoStopped() from None
            delay = script_policy.backoff_s(waits) if err.code == "modal_limit" else None
            if delay is not None:
                waits += 1
                if sh.stop.wait(delay):
                    raise vapi.VideoStopped() from None
                continue
            jlog.info("lipsync_skipped", code=err.code)
            return clip, "plain"
        break
    if not res.face_found:
        jlog.info("lipsync_skipped", code="no_face")
        return clip, "plain"
    path = tmp / "synced.mp4"
    path.write_bytes(bytes(res.video_mp4))
    try:
        info = ffmpeg.probe(path)
    except (vapi.VideoError, OSError):
        info = None
    probed = info.get("frames") if info else None
    if (info is None or ffmpeg.output_problems(info, w, h, FPS, clip.frames / FPS, True,
                                               script.SCRIPT_MAX_VIDEO_BYTES)
            or (isinstance(probed, int) and probed != clip.frames)):
        jlog.warning("lipsync_output_invalid")
        return clip, "plain"
    return dataclasses.replace(clip, path=path), "synced"
