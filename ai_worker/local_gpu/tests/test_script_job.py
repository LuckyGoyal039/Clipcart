"""Story scripts (generate_story jobs of a kind "script" video, clipcart_local.script_job) with fakes: no DB, no
storage, no ffmpeg, no face or lip-sync models. Reuses test_story_job's fakes (scripted engine, scripted clip
checks, ffmpeg stand-ins); the pure rules (clipcart_core.video.script, joins, coherency) are the real ones."""

from __future__ import annotations

import functools
import json
from pathlib import Path
from typing import Any

import imgutil
import numpy as np
import pytest
from conftest import USER, FakeRepo, FakeStorage
from test_story_job import CHECKS, OUTCOMES, ScriptedEngine, StoryRepo, core, fake_ff, tmp_root  # noqa: F401
from test_talking_job import FakeTts
from test_video_job import VID, VJOB

from clipcart_core.lipsync.api import LipSyncError, LipSyncResult
from clipcart_core.talking.api import VoiceUnavailable
from clipcart_core.video import api as vapi
from clipcart_core.video import coherency, ffmpeg, script
from clipcart_local import policy, script_job, script_policy, story_job
from clipcart_local.db import LostLock
from clipcart_local.videos_db import FINISH_SCRIPT_SQL, FINISH_STORY_SQL
from clipcart_local.worker import Runtime

G = [f"11111111-1111-4111-8111-00000000000{i}" for i in range(1, 4)]  # keyframe generations (setups)
KIMG = [f"11111111-1111-4111-8111-0000000000b{i}" for i in range(1, 4)]
ANN_GEN, ANN_IMG = "11111111-1111-4111-8111-0000000000c1", "11111111-1111-4111-8111-0000000000c2"
BOB_CHAR, BOB_PHOTO = "11111111-1111-4111-8111-0000000000d1", "11111111-1111-4111-8111-0000000000d2"
ANN_KEY, BOB_KEY = f"u/{USER}/gen/{ANN_GEN}/0.webp", f"u/{USER}/c/{BOB_CHAR}/photos/bob.png"
SAID = ["SENTINEL hello there", "SENTINEL hi back", "SENTINEL they walk to the park"]
PARTS = f"u/{USER}/vid/{VID}/parts/"


def _settings(**over):
    s = {
        "v": 1, "aspect": "landscape", "style": "warm film", "places": ["a kitchen", "a park"],
        "narrator": {"voice": "en_narrator"},
        "cast": [
            {"name": "Ann", "description": "a woman in a red coat", "gender": "female", "voice": "en_us_female",
             "image": {"kind": "generation_image", "generationId": ANN_GEN, "imageId": ANN_IMG}},
            {"name": "Bob", "description": "a tall man", "gender": "male", "voice": "en_us_male",
             "image": {"kind": "character_photo", "characterId": BOB_CHAR, "photoId": BOB_PHOTO}},
        ],
        "setups": [
            {"generationId": G[0], "shot": "single", "place": 0, "cast": [0]},
            {"generationId": G[1], "shot": "wide", "place": 0, "cast": [0, 1]},
            {"generationId": G[2], "shot": "wide", "place": 1, "cast": [0, 1]},
        ],
        "plannedCut": None,
    }
    s.update(over)
    return {"script": s}


SCENES = [
    {"line": 1, "kind": "dialogue", "speaker": 0, "text": SAID[0], "direction": "", "place": 0, "shot": "single",
     "setup": 0, "cast": [0]},
    {"line": 2, "kind": "dialogue", "speaker": 1, "text": SAID[1], "direction": "", "place": 0, "shot": "wide",
     "setup": 1, "cast": [0, 1]},
    {"line": 3, "kind": "action", "speaker": None, "text": SAID[2], "direction": "", "place": 1, "shot": "wide",
     "setup": 2, "cast": [0, 1]},
]


# ------------------------------------------------------------------ fakes
class ScriptRepo(StoryRepo):
    def __init__(self, repo: FakeRepo) -> None:
        super().__init__(repo)
        self.keyframes = {g.lower(): {"status": "succeeded", "image_id": KIMG[i], "storage_key": f"kf/{i}.webp"}
                          for i, g in enumerate(G)}
        self.cast_keys = {ANN_IMG: ANN_KEY, BOB_PHOTO: BOB_KEY}
        self.polls = 0

    def load_script_keyframes(self, video):
        assert video["user_id"] == USER
        self.polls += 1
        return {k: dict(v) for k, v in self.keyframes.items()}

    def load_cast_image(self, video, ref):
        assert video["user_id"] == USER
        return self.cast_keys.get(ref.image_id or ref.photo_id)


class PartStorage(FakeStorage):
    """The inner storage: get with max_bytes and list_prefix, like S3Storage."""

    def __init__(self) -> None:
        super().__init__()
        self.puts: list[str] = []
        self.deleted: list[str] = []

    def get(self, key, max_bytes=None):
        data = super().get(key)
        assert max_bytes is None or len(data) <= max_bytes
        return data

    def put(self, key, data, content_type):
        super().put(key, data, content_type)
        self.puts.append(key)

    def delete(self, key):
        self.deleted.append(key)
        super().delete(key)

    def list_prefix(self, prefix, max_keys=20_000):
        found = [{"key": k, "size": len(v[0])} for k, v in sorted(self.objects.items()) if k.startswith(prefix)]
        return found[:max_keys]


class FakeLip:
    name = "fakelip"

    def __init__(self, items: list[Any] | None = None) -> None:
        self.items = list(items or [])
        self.calls: list[dict[str, Any]] = []

    def check(self):
        return None

    def sync(self, video_mp4, wav, *, speaker_embedding, fps, seed, should_stop, on_progress=None):
        self.calls.append({"fps": fps, "seed": seed, "emb": speaker_embedding is not None, "wav": len(wav)})
        if on_progress:
            on_progress(0.5)
        item = self.items.pop(0) if self.items else "ok"
        if isinstance(item, BaseException):
            raise item
        if item == "noface":
            return LipSyncResult(video_mp4, False, None)
        return LipSyncResult(b"\x00\x00\x00\x08ftyp" + b"L" * 6000, True, 0.9)


class ScriptEngine(ScriptedEngine):
    def __init__(self, items=None, made=None, **kw):
        super().__init__(items, **kw)
        self.frames_made = made if made is not None else {}

    def make_video(self, image, prompt, settings, out_path, ctx):
        vf = super().make_video(image, prompt, settings, out_path, ctx)
        self.frames_made[str(out_path)] = settings.frames
        return vf


@pytest.fixture
def sff(fake_ff, monkeypatch):
    """fake_ff for 25 fps clips: probe answers each file's own frame count; unknown clips (a resumed part, the
    lip-synced clip) have st['frames'] frames. The clip checks default to "ok"."""
    st: dict[str, Any] = {"made": {}, "frames": 129, "lip_frames": None, "cast": 0.8, "backoffs": []}
    run0 = ffmpeg.run_ffmpeg

    def run(args, total, ctx, *, tools=None, cap_s=0.0, **kw):
        run0(args, total, ctx, tools=tools, cap_s=cap_s)
        out = str(args[-1])
        st["made"][out] = total
        ins = [str(args[i + 1]) for i, a in enumerate(args) if a == "-i"]
        if ins and ins[-1] in CHECKS:
            CHECKS[out] = CHECKS[ins[-1]]

    def probe(p, tools=None):
        p = Path(p)
        if p.name == "story.mp4":
            n = fake_ff["frames"]
        elif p.name == "synced.mp4" and st["lip_frames"] is not None:
            n = st["lip_frames"]
        else:
            n = st["made"].get(str(p), st["frames"])
        return {"codec": "h264", "pix_fmt": "yuv420p", "width": 768, "height": 768, "duration_s": n / 25,
                "frames": n, "size": p.stat().st_size}

    kb = story_job.fallback_engine()
    kb_make = kb.make_video

    def kb_video(image, prompt, settings, out_path, ctx):
        vf = kb_make(image, prompt, settings, out_path, ctx)
        st["made"][str(out_path)] = settings.frames
        return vf

    kb.make_video = kb_video

    def motion(grey):
        frozen, black, flicker, _ = OUTCOMES[CHECKS.get(grey.path, "ok")]
        return type("M", (), {"frozen": frozen, "black": black, "flicker": flicker, "mean_diff": 3.0})()

    def backoff(waits):
        st["backoffs"].append(waits)
        return 0.01 if waits < len(script_policy.BACKOFF_S) else None

    monkeypatch.setattr(ffmpeg, "run_ffmpeg", run)
    monkeypatch.setattr(ffmpeg, "probe", probe)
    monkeypatch.setattr(story_job.av, "probe_audio", lambda p, tools=None: {
        "codec": "aac", "sample_rate": 48000, "channels": 1, "duration_s": fake_ff["frames"] / 25})
    monkeypatch.setattr(story_job, "fallback_engine", lambda: kb)
    monkeypatch.setattr(script_job, "join_tools", lambda: (None, "libx264"))
    monkeypatch.setattr(coherency, "motion_stats", motion)
    monkeypatch.setattr(coherency, "face_score", lambda fr, ref, faces: OUTCOMES[CHECKS.get(fr.path, "ok")][3])
    monkeypatch.setattr(coherency, "cast_face_scores", lambda fr, refs, faces: {m: st["cast"] for m in refs})
    monkeypatch.setattr(script_policy, "backoff_s", backoff)
    monkeypatch.setattr(script_job, "_sleep", lambda s: None)
    st["ff"] = fake_ff
    st["kb"] = fake_ff["kb"]
    return st


@functools.cache
def _pictures() -> dict[str, tuple[bytes, str]]:
    """The keyframes and the two portraits (encoded once per test run)."""
    kf = imgutil.encode(imgutil.face_like_rgb(900, 600), "WEBP")
    return {**{f"kf/{i}.webp": (kf, "image/webp") for i in range(3)},
            ANN_KEY: (imgutil.encode(imgutil.face_like_rgb(512, 512, seed=2), "WEBP"), "image/webp"),
            BOB_KEY: (imgutil.face_png(512, 512, seed=3), "image/png")}


@pytest.fixture
def rt(tmp_root, sff):
    repo = FakeRepo()
    storage = PartStorage()
    storage.objects.update(_pictures())
    vrepo = ScriptRepo(repo)
    r = Runtime(repo=repo, storage=storage, engine=None, faces=None, progress_interval=0.0,
                video_engine=ScriptEngine(events=vrepo.events, made=sff["made"]), video_repo=lambda _rt: vrepo)
    r.vrepo = vrepo  # type: ignore[attr-defined]
    r.tts_engine = FakeTts()
    r.lipsync_engine = FakeLip()
    return r


def engine(rt, items=None) -> ScriptEngine:
    rt.video_engine = ScriptEngine(items, events=rt.vrepo.events, made=rt.video_engine.frames_made)
    return rt.video_engine


def add_script(rt, *, settings=None, scenes=None, attempts=1, max_attempts=2):
    v = {"id": VID, "user_id": USER, "character_id": None, "source_kind": None, "source_storage_key": None,
         "prompt": "SENTINEL the whole story", "duration_s": 15, "motion": "auto", "aspect": "landscape", "seed": 7,
         "settings": settings or _settings(), "status": "queued", "stage": "queued", "progress": 0, "kind": "script",
         "voice": "en_narrator"}
    rt.repo.videos[VID] = v
    rt.vrepo.scenes[VID] = json.loads(json.dumps(scenes if scenes is not None else SCENES))
    j = {"id": VJOB, "type": "generate_story", "status": "running", "payload": {"videoId": VID},
         "attempts": attempts, "max_attempts": max_attempts, "request_id": "req-sc", "locked_by": rt.repo.worker_id}
    rt.repo.jobs[VJOB] = j
    return dict(j)


def run(rt, job):
    return story_job.process_story(rt, job)


def doc(rt) -> dict[str, Any]:
    c = rt.repo.videos[VID]["coherency"]
    return json.loads(c) if isinstance(c, str) else c


def parts_in(storage) -> list[str]:
    return sorted(k for k in storage.objects if k.startswith(PARTS))


# ------------------------------------------------------------------ wiring, policy
def test_finish_sql_and_keys_without_a_character():
    assert FINISH_SCRIPT_SQL is FINISH_STORY_SQL and script_job.FINISH_SCRIPT_SQL is FINISH_SCRIPT_SQL
    assert policy.video_prefix(USER, None, VID) == f"u/{USER}/vid/{VID}/"
    assert policy.video_key(USER, None, VID) == f"u/{USER}/vid/{VID}/video.mp4"
    assert policy.video_parts_prefix(USER, None, VID) == PARTS
    sha = "0123456789abcdef"
    assert policy.video_part_key(USER, None, VID, 7, sha, "ws") == f"{PARTS}007-{sha}-ws.mp4"
    for bad_sha, bad_out in (("0123", "os"), ("0123456789ABCDEF", "os"), (sha, "xs"), (sha, "o")):
        with pytest.raises(ValueError):
            policy.video_part_key(USER, None, VID, 0, bad_sha, bad_out)


def test_script_policy_relations():
    n = script.SCRIPT_MAX_SCENES
    assert script_policy.script_deadline_s(n) <= script_policy.max_script_job_s()
    assert script_policy.script_deadline_s(1) < script_policy.script_deadline_s(n)
    assert script_policy.TOUCH_EVERY_S < 900 / 4 and script_policy.WAIT_S <= script_policy.TOUCH_EVERY_S
    assert script_policy.PICTURE_POLL_S < script_policy.TOUCH_EVERY_S
    assert script_policy.backoff_s(0) == 15 and script_policy.backoff_s(len(script_policy.BACKOFF_S)) is None
    prev = 0
    for k in range(n + 1):
        p = script_policy.render_progress([1.0] * k + [0.0] * (n - k))
        assert script_policy.RENDER_START <= p <= script_policy.RENDER_END and p >= prev
        prev = p
    assert script_policy.preparing_progress(0, 10) <= script_policy.preparing_progress(10, 10) <= \
        script_policy.RENDER_START


# ------------------------------------------------------------------ the happy path
def test_a_story_script_becomes_one_lip_synced_video(rt, sff):
    job = add_script(rt)
    res = run(rt, job)
    assert res.status == "succeeded"
    v = rt.repo.videos[VID]
    assert v["status"] == "succeeded" and v["fps"] == 25 and rt.vrepo.finish_sql is FINISH_SCRIPT_SQL
    assert v["storage_key"] == f"u/{USER}/vid/{VID}/video.mp4" and v["storage_key"] in rt.storage.objects
    assert v["audio_duration_ms"] <= script.SCRIPT_MAX_S * 1000 and v["tts_engine"]
    # one voice per spoken scene: the speaker's, the narrator for the action line
    assert [c[1] for c in rt.tts_engine.calls] == ["en_us_female", "en_us_male", "en_narrator"]
    eng = rt.video_engine
    assert len(eng.made) == 3 and all(s.frames == 129 and s.fps == 25 for s in eng.made)
    assert [s.camera for s in eng.made] == ["static", "static", "slow_push"]
    assert all(s.end_image is None for s in eng.made)  # one segment: no end frame
    assert not any("SENTINEL hello" in p or "SENTINEL hi" in p for p in eng.prompts)  # spoken words never drawn
    assert "SENTINEL they walk to the park" in eng.prompts[2]
    # lips: the two on-screen speakers, at 25 fps, with their portrait face
    assert [c["fps"] for c in rt.lipsync_engine.calls] == [25, 25] and all(c["emb"] for c in rt.lipsync_engine.calls)
    d = doc(rt)
    assert d["kind"] == "script" and d["cut"] is None and isinstance(d["score"], int)
    assert [s["lipsync"] for s in d["scenes"]] == ["synced", "synced", "none"]
    assert [s["segments"] for s in d["scenes"]] == [1, 1, 1] and all(s["ok"] for s in d["scenes"])
    assert d["pictures"] == {"done": 3, "total": 3} and d["voices"] == {"done": 3, "total": 3}
    # the parts were stored while rendering and deleted at the end
    assert len([k for k in rt.storage.puts if k.startswith(PARTS)]) == 3 and parts_in(rt.storage) == []
    assert rt.vrepo.coherency and rt.vrepo.coherency[0]["scenes"] == []  # the live report starts empty
    stages = [s for s, _ in rt.vrepo.writes]
    assert stages[0] == "preparing" and "rendering" in stages and "uploading" in stages


def test_the_parts_are_named_the_same_on_every_run(rt):
    add_script(rt)
    assert run(rt, add_script(rt)).status == "succeeded"
    first = [k for k in rt.storage.puts if k.startswith(PARTS)]
    rt.storage.puts.clear()
    engine(rt)
    rt.tts_engine = FakeTts()
    assert run(rt, add_script(rt)).status == "succeeded"
    assert sorted(k for k in rt.storage.puts if k.startswith(PARTS)) == sorted(first)
    assert all(k.endswith("-os.mp4") or k.endswith("-on.mp4") for k in first)


# ------------------------------------------------------------------ resume after a failed join
def test_a_retry_resumes_from_the_parts(rt, sff):
    sff["ff"]["fail_final"] = vapi.VideoTimeout("ffmpeg_timeout", "The video took too long to join.")
    run(rt, add_script(rt))
    assert rt.repo.jobs[VJOB]["status"] == "waiting"  # a retryable join failure
    assert len(parts_in(rt.storage)) == 3  # kept for the retry
    sff["ff"]["fail_final"] = None
    eng = engine(rt)
    rt.lipsync_engine = FakeLip()
    res = run(rt, add_script(rt, attempts=2))
    assert res.status == "succeeded"
    assert eng.made == [] and rt.lipsync_engine.calls == []  # every scene came back from its part
    assert [s["lipsync"] for s in doc(rt)["scenes"]] == ["synced", "synced", "none"]
    assert parts_in(rt.storage) == []


def test_a_final_failure_deletes_the_parts(rt, sff):
    sff["ff"]["fail_final"] = vapi.EngineFailed("ffmpeg_failed", "The video could not be joined.")
    res = run(rt, add_script(rt, attempts=2, max_attempts=2))
    assert rt.repo.videos[VID]["status"] == "failed", res
    assert parts_in(rt.storage) == []


# ------------------------------------------------------------------ lip-sync outcomes
def test_no_face_or_a_lip_sync_error_keeps_the_plain_clip(rt):
    rt.lipsync_engine = FakeLip(["noface", LipSyncError("gpu_oom")])
    assert run(rt, add_script(rt)).status == "succeeded"
    assert [s["lipsync"] for s in doc(rt)["scenes"]] == ["plain", "plain", "none"]


def test_a_full_lip_sync_pool_waits_and_tries_again(rt, sff):
    rt.lipsync_engine = FakeLip([LipSyncError("modal_limit"), "ok", "ok"])
    assert run(rt, add_script(rt)).status == "succeeded"
    assert [s["lipsync"] for s in doc(rt)["scenes"]] == ["synced", "synced", "none"]
    assert len(rt.lipsync_engine.calls) == 3 and sff["backoffs"]


def test_a_lip_synced_clip_of_the_wrong_length_is_not_used(rt, sff):
    sff["lip_frames"] = 100
    assert run(rt, add_script(rt)).status == "succeeded"
    assert [s["lipsync"] for s in doc(rt)["scenes"]] == ["plain", "plain", "none"]


def test_no_lip_sync_engine_means_none(rt):
    rt.lipsync_engine = None
    assert run(rt, add_script(rt)).status == "succeeded"
    assert [s["lipsync"] for s in doc(rt)["scenes"]] == ["none"] * 3


# ------------------------------------------------------------------ the video engine
def test_an_unreachable_engine_turns_the_rest_into_ken_burns(rt, sff):
    eng = engine(rt, [vapi.EngineUnavailable("modal_unreachable", "down")] * 6)
    assert run(rt, add_script(rt)).status == "succeeded"
    d = doc(rt)
    assert all(s["fallback"] for s in d["scenes"]) and len(sff["kb"]) == 3
    assert len(eng.made) <= 3  # no more AI calls once it is down


def test_a_full_modal_waits_and_makes_the_same_try_again(rt, sff):
    eng = engine(rt, [vapi.EngineUnavailable("modal_limit", "full"), "ok", "ok", "ok"])
    assert run(rt, add_script(rt)).status == "succeeded"
    d = doc(rt)
    assert not any(s["fallback"] for s in d["scenes"]) and sff["kb"] == []
    assert len(eng.made) == 4 and sff["backoffs"] == [0]
    assert sorted(s["tries"] for s in d["scenes"]) == [1, 1, 1]  # the wait is not a new try


def test_a_drifting_face_gets_a_new_seed(rt):
    eng = engine(rt, ["drift", "ok", "ok", "ok"])
    assert run(rt, add_script(rt)).status == "succeeded"
    assert len(eng.made) == 4 and sorted(s["tries"] for s in doc(rt)["scenes"]) == [1, 1, 2]
    seeds = [s.seed for s in eng.made]
    assert len(set(seeds)) == 4


def test_a_weak_cast_face_marks_the_scene_weak(rt, sff):
    sff["cast"] = 0.40
    assert run(rt, add_script(rt)).status == "succeeded"
    d = doc(rt)
    assert all(s["status"] == "weak" for s in d["scenes"]) and d["weak"] == 3


def test_long_scenes_are_rendered_in_segments(rt, sff):
    long = " ".join(["word"] * 60)
    scenes = [dict(SCENES[0], text=long)]
    rt.tts_engine = FakeTts()
    assert run(rt, add_script(rt, scenes=scenes)).status == "succeeded"
    eng = rt.video_engine
    segs = [s.frames for s in eng.made]
    assert len(segs) >= 2 and all(f <= script.SEGMENT_FRAMES and f % 8 == 1 for f in segs)
    assert eng.made[-1].end_image is not None and all(s.end_image is None for s in eng.made[:-1])
    assert doc(rt)["scenes"][0]["segments"] == len(segs)


# ------------------------------------------------------------------ pictures
def test_a_failed_keyframe_falls_back_to_the_speakers_portrait(rt):
    rt.vrepo.keyframes[G[0].lower()]["status"] = "failed"
    assert run(rt, add_script(rt)).status == "succeeded"
    assert doc(rt)["pictures"] == {"done": 3, "total": 3}
    assert rt.video_engine.starts[0].size == (768, 768)


def test_keyframes_still_running_are_polled_until_they_are_ready(rt, monkeypatch):
    rt.vrepo.keyframes[G[2].lower()]["status"] = "running"

    def sleep(_s):
        rt.vrepo.keyframes[G[2].lower()]["status"] = "succeeded"

    monkeypatch.setattr(script_job, "_sleep", sleep)
    assert run(rt, add_script(rt)).status == "succeeded"
    assert rt.vrepo.polls >= 2


def test_no_picture_at_all_fails_final(rt):
    settings = _settings(cast=[], setups=[{"generationId": G[0], "shot": "wide", "place": 0, "cast": []}])
    scenes = [{"line": 1, "kind": "action", "speaker": None, "text": "Rain falls.", "direction": "", "place": 0,
               "shot": "wide", "setup": 0, "cast": []}]
    rt.vrepo.keyframes[G[0].lower()]["status"] = "failed"
    run(rt, add_script(rt, settings=settings, scenes=scenes))
    v = rt.repo.videos[VID]
    assert v["status"] == "failed" and rt.video_engine.made == []


def test_a_deleted_cast_picture_fails_before_any_render(rt):
    del rt.vrepo.cast_keys[BOB_PHOTO]
    run(rt, add_script(rt))
    v = rt.repo.videos[VID]
    assert v["status"] == "failed" and v["error_code"] == "SOURCE_MISSING" and rt.video_engine.made == []


def test_bad_settings_fail_final(rt):
    run(rt, add_script(rt, settings={"script": {"v": 9}}))
    assert rt.repo.videos[VID]["status"] == "failed" and rt.tts_engine.calls == []


# ------------------------------------------------------------------ voices, the cut
def test_a_voice_engine_that_is_down_fails_before_any_gpu_clip(rt):
    rt.tts_engine = FakeTts(fault=VoiceUnavailable("tts_unavailable"))
    run(rt, add_script(rt))
    assert rt.repo.videos[VID]["status"] in ("queued", "failed") and rt.video_engine.made == []


def test_scenes_past_the_limit_are_cut(rt, monkeypatch):
    real = script.real_cut
    monkeypatch.setattr(script, "real_cut", lambda frames, fps=25, max_s=720: real(frames, fps, 10))
    assert run(rt, add_script(rt)).status == "succeeded"
    d = doc(rt)
    assert len(d["scenes"]) == 2 and d["cut"] == {"line": 3, "lines": 3}
    assert len(rt.video_engine.made) == 2 and rt.repo.jobs[VJOB]["result"]["cut"] is True


# ------------------------------------------------------------------ video models (the form's dropdown)
def test_ltx_13b_renders_on_its_own_engine_and_cuts_at_one_minute(rt, sff, monkeypatch):
    big = ScriptEngine(events=rt.vrepo.events, made=rt.video_engine.frames_made)
    rt.video_engines = {"ltx13_modal": big}
    seen: list[int] = []
    real = script.real_cut

    def cut(frames, fps=25, max_s=720):
        seen.append(max_s)
        return real(frames, fps, max_s)

    monkeypatch.setattr(script, "real_cut", cut)
    assert run(rt, add_script(rt, settings=_settings(model="ltx_13b"))).status == "succeeded"
    assert len(big.made) == 3 and rt.video_engine.made == []  # every scene on the 13B engine, none on the 2B
    assert seen == [script.SCRIPT_13B_MAX_S] == [60]


def test_ltx_2_5_renders_on_its_own_engine_one_minute_and_never_gets_an_end_frame(rt, sff, monkeypatch):
    import dataclasses

    big = ScriptEngine(events=rt.vrepo.events, made=rt.video_engine.frames_made)
    caps = vapi.capabilities_of(rt.video_engine)
    big.capabilities = dataclasses.replace(caps, end_frame=False)  # as LtxModal25Engine declares
    rt.video_engines = {"ltx13_modal": ScriptEngine(events=rt.vrepo.events, made=rt.video_engine.frames_made),
                        "ltx25_modal": big}
    seen: list[int] = []
    real = script.real_cut

    def cut(frames, fps=25, max_s=720):
        seen.append(max_s)
        return real(frames, fps, max_s)

    monkeypatch.setattr(script, "real_cut", cut)
    rt.tts_engine = FakeTts()
    scenes = [dict(SCENES[0], text=" ".join(["word"] * 60))]  # a long scene: two or more segments
    assert run(rt, add_script(rt, scenes=scenes, settings=_settings(model="ltx_2_5"))).status == "succeeded"
    assert len(big.made) >= 2 and rt.video_engine.made == [] and rt.video_engines["ltx13_modal"].made == []
    assert all(s.end_image is None for s in big.made)  # start frame only, even on the last segment
    assert seen == [script.SCRIPT_25_MAX_S] == [60]


def test_ltx_13b_without_its_engine_fails_retryable_before_any_render(rt):
    rt.video_engines = {}
    run(rt, add_script(rt, settings=_settings(model="ltx_13b")))
    assert rt.repo.videos[VID]["status"] == "queued" and rt.video_engine.made == [] and rt.tts_engine.calls == []


def test_ltx_2b_and_rows_without_a_model_use_the_configured_engine(rt):
    rt.video_engines = {"ltx13_modal": ScriptEngine(events=rt.vrepo.events, made=rt.video_engine.frames_made)}
    assert run(rt, add_script(rt, settings=_settings(model="ltx_2b"))).status == "succeeded"
    assert len(rt.video_engine.made) == 3 and rt.video_engines["ltx13_modal"].made == []


# ------------------------------------------------------------------ threads
def test_a_lost_lock_stops_every_scene(rt):
    class Stealing(ScriptEngine):
        def make_video(self, image, prompt, settings, out_path, ctx):
            rt.repo.jobs[VJOB]["locked_by"] = "someone-else"
            return super().make_video(image, prompt, settings, out_path, ctx)

    rt.video_engine = Stealing(events=rt.vrepo.events, made=rt.video_engine.frames_made)
    with pytest.raises(LostLock):
        run(rt, add_script(rt))
    assert len(rt.video_engine.made) <= script.SCENE_PARALLEL
    assert f"u/{USER}/vid/{VID}/video.mp4" not in rt.storage.objects


def test_timeline_audio_lands_in_the_final_track(rt, sff, monkeypatch):
    seen: dict[str, Any] = {}
    real = script.timeline_audio

    def spy(plans, placements, fps, total, offset, rate=48000):
        seen["n"] = sum(p is not None for p in placements)
        seen["track"] = real(plans, placements, fps, total, offset, rate)
        return seen["track"]

    monkeypatch.setattr(script, "timeline_audio", spy)
    assert run(rt, add_script(rt)).status == "succeeded"
    assert seen["n"] == 3 and float(np.abs(seen["track"]).max()) > 0
