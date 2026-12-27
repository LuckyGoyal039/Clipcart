"""Hostile story scripts (generate_story jobs of a kind "script" video), worker side: engines that fail in every way,
a lock lost mid-run, resumes from bad parts, part names, the cut, the thread rules and the sweeper's parts. Built on
the fakes of test_script_job.py / test_story_job.py (no DB, no storage, no ffmpeg, no face or lip-sync models).

A test marked xfail(strict=True, reason="REAL BUG: ...") encodes the behaviour the feature SHOULD have and fails on
the code it was written against; it turns red (XPASS) once the bug is fixed, so the marker must then be removed."""

from __future__ import annotations

import copy
import json
import re
import threading
import uuid
import wave
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from test_script_job import (  # noqa: F401 - fixtures are used by name
    G,
    KIMG,
    PARTS,
    SCENES,
    FakeLip,
    ScriptEngine,
    _settings,
    add_script,
    core,
    doc,
    fake_ff,
    parts_in,
    rt,
    run,
    sff,
    tmp_root,
)
from test_sweeper import NOW, OLD, U1, YOUNG, FakeListStorage, FakeSweepRepo, uid
from test_talking_job import FakeTts
from test_video_job import VID, VJOB

from clipcart_core.lipsync.api import LipSyncError
from clipcart_core.talking.api import MIN_AUDIO_MS
from clipcart_core.talking.wav import write_pcm16
from clipcart_core.video import api as vapi
from clipcart_core.video import ffmpeg, script
from clipcart_local import script_job, script_policy
from clipcart_local import sweeper as S
from clipcart_local.db import LostLock
from clipcart_local.storage import StorageError

VIDEO_KEY = f"{PARTS[: -len('parts/')]}video.mp4"


# ------------------------------------------------------------------ helpers
class PerScene(ScriptEngine):
    """make_video decided per scene: rule(scene_no (1-based), call_no of that scene) -> None/"ok", an outcome name
    (test_story_job.OUTCOMES) or an exception to raise. The rule may block (it runs on the scene's thread)."""

    def __init__(self, rt: Any, rule: Any = None) -> None:
        super().__init__(events=rt.vrepo.events, made=rt.video_engine.frames_made)
        self.rule = rule or (lambda s, c: None)
        self.mu = threading.Lock()
        self.calls_by_scene: dict[int, int] = {}

    def make_video(self, image, prompt, settings, out_path, ctx):
        m = re.search(r"scene-(\d{3})", str(out_path))
        s = int(m.group(1)) if m else 0
        with self.mu:
            c = self.calls_by_scene[s] = self.calls_by_scene.get(s, 0) + 1
        item = self.rule(s, c)
        if isinstance(item, BaseException):
            raise item
        with self.mu:  # ScriptedEngine pops its outcome from one shared list
            self.script = [item or "ok"]
            return super().make_video(image, prompt, settings, out_path, ctx)


def scenes_n(n: int) -> list[dict[str, Any]]:
    """n dialogue lines in one place: Ann alone (setup 1, single), then Bob in the two-person wide (setup 2)."""
    out = []
    for i in range(n):
        ann = i % 2 == 0
        out.append({"line": i + 1, "kind": "dialogue", "speaker": 0 if ann else 1,
                    "text": f"SENTINEL line {i + 1} hello", "direction": "", "place": 0,
                    "shot": "single" if ann else "wide", "setup": 0 if ann else 1, "cast": [0] if ann else [0, 1]})
    return out


def lips(rt) -> list[str]:
    return [s["lipsync"] for s in doc(rt)["scenes"]]


def first_attempt_keeps_parts(rt, sff) -> None:
    """Attempt 1 renders every scene, stores the parts, then the join times out (retryable): the parts stay."""
    sff["ff"]["fail_final"] = vapi.VideoTimeout("ffmpeg_timeout", "The video took too long to join.")
    run(rt, add_script(rt))
    assert rt.repo.jobs[VJOB]["status"] == "waiting" and len(parts_in(rt.storage)) == 3
    sff["ff"]["fail_final"] = None
    rt.tts_engine = FakeTts()
    rt.lipsync_engine = FakeLip()


# ------------------------------------------------------------------ threads (M8)
def test_the_scene_threads_never_touch_the_database_or_the_lock(rt, sff):
    seen: list[tuple[str, str]] = []
    for name in ("touch", "write_progress", "mark_started", "write_coherency", "finish_success", "finish_failure",
                 "load_scenes", "load_script_keyframes", "load_cast_image", "load_video"):
        orig = getattr(rt.vrepo, name)

        def wrap(*a, _o=orig, _n=name, **k):
            seen.append((_n, threading.current_thread().name))
            return _o(*a, **k)

        setattr(rt.vrepo, name, wrap)
    rt.alive = lambda: seen.append(("alive", threading.current_thread().name))
    rt.video_engine = PerScene(rt, lambda s, c: "drift" if (s in (2, 5) and c == 1) else None)
    assert run(rt, add_script(rt, scenes=scenes_n(6))).status == "succeeded"
    assert {n for n, _ in seen} >= {"touch", "write_progress", "write_coherency", "finish_success"}
    assert [x for x in seen if x[1].startswith("clipcart-scene")] == []


def test_a_lock_lost_mid_run_stops_every_scene_thread_and_keeps_the_parts(rt, sff):
    def rule(s, c):
        if s == 2:
            rt.repo.jobs[VJOB]["locked_by"] = "someone-else"
        return None

    rt.video_engine = PerScene(rt, rule)
    with pytest.raises(LostLock):
        run(rt, add_script(rt, scenes=scenes_n(6)))
    assert [t.name for t in threading.enumerate() if t.name.startswith("clipcart-scene")] == []
    v = rt.repo.videos[VID]
    assert v["status"] == "running" and not v.get("error_code")  # the new owner decides, not this worker
    assert VIDEO_KEY not in rt.storage.objects
    assert not [k for k in rt.storage.deleted if k.startswith(PARTS)]  # kept: the next attempt resumes from them


def test_a_lost_lock_raised_inside_a_scene_thread_reaches_the_main_thread(rt, sff):
    def rule(s, c):
        if s == 1:
            rt.repo.jobs[VJOB]["locked_by"] = "someone-else"
            return LostLock(VJOB)
        return None

    rt.video_engine = PerScene(rt, rule)
    with pytest.raises(LostLock):
        run(rt, add_script(rt))
    assert rt.repo.videos[VID]["status"] == "running"
    assert [t.name for t in threading.enumerate() if t.name.startswith("clipcart-scene")] == []


# Was a real bug: scenes still running uploaded their parts after a final failure and delete_parts only knew the keys
# seen before; now a stopped scene uploads nothing and delete_parts lists the parts/ prefix.
def test_a_final_failure_leaves_no_part_behind(rt, sff, monkeypatch):
    noticed = threading.Event()
    real = script_job._crashed

    def crashed(k, n):
        noticed.set()
        return real(k, n)

    monkeypatch.setattr(script_job, "_crashed", crashed)

    def rule(s, c):
        if s == 1:
            return RuntimeError("engine bug")  # not a VideoError: scene 1 crashes, the job fails final
        noticed.wait(10)  # scenes 2 and 3 finish only after the main thread has seen the failure
        return None

    rt.video_engine = PerScene(rt, rule)
    run(rt, add_script(rt, attempts=2, max_attempts=2))
    assert rt.repo.videos[VID]["status"] == "failed"
    assert parts_in(rt.storage) == []


# ------------------------------------------------------------------ the video engine
# Was a real bug: past the backoff a modal_limit marked the whole video engine-down (every later scene Ken Burns);
# now only that scene falls back (plan M9).
def test_modal_full_past_the_backoff_does_not_turn_the_rest_into_ken_burns(rt, sff, monkeypatch):
    ev = threading.Event()
    real = script_job._Shared.engine_result

    def engine_result(self, err, hung):
        out = real(self, err, hung)
        if err is not None:
            ev.set()
        return out

    monkeypatch.setattr(script_job._Shared, "engine_result", engine_result)
    full = len(script_policy.BACKOFF_S) + 1  # one more than the waits

    def rule(s, c):
        if s == 1:
            if c <= full:
                return vapi.EngineUnavailable("modal_limit", "Modal is at max_containers.")
            ev.set()
            return None
        if s in (2, 3):
            ev.wait(10)  # the other two parallel scenes are still rendering while scene 1 waits for room
        return None

    rt.video_engine = PerScene(rt, rule)
    assert run(rt, add_script(rt, scenes=scenes_n(6))).status == "succeeded"
    assert [s["fallback"] for s in doc(rt)["scenes"]][3:] == [False, False, False]


def test_everything_down_still_makes_a_video(rt, sff):
    rt.video_engine = PerScene(rt, lambda s, c: vapi.EngineUnavailable("modal_unreachable", "down"))
    rt.lipsync_engine = FakeLip([LipSyncError("engine_unavailable")] * 10)
    assert run(rt, add_script(rt)).status == "succeeded"
    d = doc(rt)
    assert all(s["fallback"] for s in d["scenes"]) and lips(rt) == ["plain", "plain", "none"]
    assert VIDEO_KEY in rt.storage.objects and parts_in(rt.storage) == []


@pytest.mark.parametrize("fault", [vapi.EngineUnavailable("modal_unreachable", "down"),
                                   vapi.VideoTimeout("remote_timeout", "slow")], ids=["unreachable", "timeout"])
def test_a_voice_engine_that_is_down_is_a_retry_before_any_clip(rt, fault):
    rt.tts_engine = FakeTts(fault=fault)
    lip = rt.lipsync_engine
    res = run(rt, add_script(rt))
    assert res.status == "waiting" and rt.repo.jobs[VJOB]["status"] == "waiting"
    assert rt.repo.videos[VID]["status"] == "queued"
    assert rt.video_engine.made == [] and lip.calls == [] and parts_in(rt.storage) == []


# ------------------------------------------------------------------ lip-sync
@pytest.mark.parametrize("code", ["no_face", "validation_failed", "gpu_oom", "timeout", "engine_unavailable",
                                  "modal_limit", "bogus"])
def test_every_lip_sync_error_keeps_the_plain_clip(rt, sff, code):
    rt.lipsync_engine = FakeLip([LipSyncError(code)] * 40)
    assert run(rt, add_script(rt)).status == "succeeded"
    assert lips(rt) == ["plain", "plain", "none"]
    assert not any(s["fallback"] for s in doc(rt)["scenes"])  # the clip itself is fine


@pytest.mark.parametrize("bad", ["garbage", "size", "fps", "codec", "bytes", "frames"])
def test_a_bad_lip_synced_file_is_never_used(rt, sff, monkeypatch, bad):
    probe0 = ffmpeg.probe

    def probe(p, tools=None):
        info = probe0(p, tools)
        if Path(p).name != "synced.mp4":
            return info
        if bad == "garbage":
            raise vapi.EngineFailed("probe_failed", "The video could not be checked.")
        if bad == "size":
            info["width"] = 640
        elif bad == "fps":  # the same frames at 24 fps, and no frame count from the container
            info["frames"], info["duration_s"] = None, info["frames"] / 24
        elif bad == "codec":
            info["codec"] = "hevc"
        elif bad == "bytes":
            info["size"] = script.SCRIPT_MAX_VIDEO_BYTES + 1
        elif bad == "frames":
            info["frames"] += 1
        return info

    monkeypatch.setattr(ffmpeg, "probe", probe)
    assert run(rt, add_script(rt)).status == "succeeded"
    assert lips(rt) == ["plain", "plain", "none"]


def test_a_line_with_nothing_to_say_is_silent_and_not_lip_synced(rt, monkeypatch):
    seen: dict[str, Any] = {}
    real = script.timeline_audio

    def spy(plans, placements, fps, total, offset, rate=48000):
        seen["placements"] = list(placements)
        return real(plans, placements, fps, total, offset, rate)

    monkeypatch.setattr(script, "timeline_audio", spy)
    scenes = copy.deepcopy(SCENES)
    scenes[1]["text"] = "!!! ... ???"
    assert run(rt, add_script(rt, scenes=scenes)).status == "succeeded"
    assert [c[1] for c in rt.tts_engine.calls] == ["en_us_female", "en_narrator"]
    assert lips(rt) == ["synced", "none", "none"]
    assert seen["placements"][1] is None and seen["placements"][0] is not None
    d = doc(rt)
    assert d["voices"] == {"done": 3, "total": 3}  # a silent line is handled, so the counter reaches its total


def test_a_very_short_line_is_padded_and_spoken_not_dropped(rt, monkeypatch):
    """ "No." can come back from the voice under MIN_AUDIO_MS: it is padded with silence and still spoken."""
    seen: dict[str, Any] = {}
    real = script.timeline_audio

    def spy(plans, placements, fps, total, offset, rate=48000):
        seen["placements"] = list(placements)
        return real(plans, placements, fps, total, offset, rate)

    monkeypatch.setattr(script, "timeline_audio", spy)
    t = np.arange(2205) / 22050  # 0.1 s of a loud tone
    rt.tts_engine = FakeTts(pcm=(np.sin(2 * np.pi * 220 * t) * 12000).astype("<i2").tobytes())
    assert run(rt, add_script(rt)).status == "succeeded"
    assert all(p is not None for p in seen["placements"])
    assert lips(rt) == ["synced", "synced", "none"]
    assert doc(rt)["voices"] == {"done": 3, "total": 3}


def test_pad_short_wav_reaches_the_minimum_and_leaves_longer_audio_alone(tmp_path):
    short, long_ = tmp_path / "s.wav", tmp_path / "l.wav"
    write_pcm16(short, b"\x10\x27" * 100, 22050)
    write_pcm16(long_, b"\x10\x27" * 22050, 22050)
    before = long_.read_bytes()
    script_job.pad_short_wav(short)
    script_job.pad_short_wav(long_)
    with wave.open(str(short), "rb") as w:
        assert w.getnframes() * 1000 // w.getframerate() >= MIN_AUDIO_MS
        assert w.readframes(100) == b"\x10\x27" * 100  # the speech first, the silence after
    assert long_.read_bytes() == before


# ------------------------------------------------------------------ resume from the parts
def test_a_garbage_part_is_rendered_again_not_trusted(rt, sff, monkeypatch):
    first_attempt_keeps_parts(rt, sff)
    bad = next(k for k in parts_in(rt.storage) if k.startswith(PARTS + "001-"))
    rt.storage.objects[bad] = (b"garbage, not an mp4" * 10, "video/mp4")
    probe0 = ffmpeg.probe

    def probe(p, tools=None):
        if not Path(p).read_bytes().startswith(b"\x00\x00\x00\x08ftyp"):
            raise vapi.EngineFailed("probe_failed", "The video could not be checked.")
        return probe0(p, tools)

    monkeypatch.setattr(ffmpeg, "probe", probe)
    eng = rt.video_engine = PerScene(rt)
    assert run(rt, add_script(rt, attempts=2)).status == "succeeded"
    assert eng.calls_by_scene == {2: 1} and len(rt.lipsync_engine.calls) == 1
    assert lips(rt) == ["synced", "synced", "none"] and parts_in(rt.storage) == []


def test_an_oversized_part_is_rendered_again_and_parts_are_read_with_the_script_limit(rt, sff):
    first_attempt_keeps_parts(rt, sff)
    big = next(k for k in parts_in(rt.storage) if k.startswith(PARTS + "000-"))
    get0 = rt.storage.get
    reads: list[tuple[str, Any]] = []

    def get(key, max_bytes=None):
        if key.startswith(PARTS):
            reads.append((key, max_bytes))
            if key == big:  # what S3Storage.get raises for an object over max_bytes
                raise StorageError(f"object is {script.SCRIPT_MAX_VIDEO_BYTES + 1} bytes (> {max_bytes})")
        return get0(key, max_bytes)

    rt.storage.get = get
    eng = rt.video_engine = PerScene(rt)
    assert run(rt, add_script(rt, attempts=2)).status == "succeeded"
    assert eng.calls_by_scene == {1: 1}
    assert reads and all(m == script.SCRIPT_MAX_VIDEO_BYTES for _, m in reads)
    assert parts_in(rt.storage) == []


def test_a_part_of_the_wrong_length_is_rendered_again(rt, sff):
    first_attempt_keeps_parts(rt, sff)
    sff["frames"] = 100  # every stored part now probes 100 frames instead of 129
    sff["lip_frames"] = 129
    eng = rt.video_engine = PerScene(rt)
    assert run(rt, add_script(rt, attempts=2)).status == "succeeded"
    assert eng.calls_by_scene == {1: 1, 2: 1, 3: 1}


NEW_IMG = str(uuid.UUID(int=0xABC))


def _set_style(rt, st, sc):
    st["script"]["style"] = "cold noir"


def _bob_voice(rt, st, sc):
    st["script"]["cast"][1]["voice"] = "en_us_male_2"


def _narrator(rt, st, sc):
    st["script"]["narrator"] = {"voice": "en_gb_male"}


def _text(rt, st, sc):
    sc[1]["text"] = "SENTINEL hi back again"


def _bob_desc(rt, st, sc):
    st["script"]["cast"][1]["description"] = "a short man"


def _keyframe(rt, st, sc):
    rt.vrepo.keyframes[G[2].lower()]["image_id"] = NEW_IMG


def _engine_version(rt, st, sc):
    rt.video_engine.version = "2"


def _tts_version(rt, st, sc):
    rt.tts_engine.version = "2"


def _lip_version(rt, st, sc):
    rt.lipsync_engine.version = "latentsync-1.6"


@pytest.mark.parametrize(("change", "again"), [
    (None, set()),
    (_text, {2}),
    (_bob_voice, {2}),
    (_narrator, {3}),
    (_keyframe, {3}),
    (_bob_desc, {2, 3}),
    (_set_style, {1, 2, 3}),
    (_engine_version, {1, 2, 3}),
    (_tts_version, {1, 2, 3}),
    (_lip_version, {1, 2, 3}),
], ids=["unchanged", "text", "bob_voice", "narrator_voice", "keyframe", "bob_description", "style", "engine_version",
        "tts_version", "lipsync_version"])
def test_a_retry_resumes_exactly_the_scenes_whose_part_name_did_not_change(rt, sff, change, again):
    first_attempt_keeps_parts(rt, sff)
    old = set(parts_in(rt.storage))
    settings, scenes = _settings(), copy.deepcopy(SCENES)
    eng = rt.video_engine = PerScene(rt)
    if change is not None:
        change(rt, settings, scenes)
    assert run(rt, add_script(rt, settings=settings, scenes=scenes, attempts=2)).status == "succeeded"
    assert set(eng.calls_by_scene) == again
    assert parts_in(rt.storage) == []  # this attempt's parts and the stale ones of attempt 1 are all gone
    assert all(k in rt.storage.deleted for k in old)


def test_every_part_spec_is_plain_json_with_the_keyframe_seed_voice_and_versions(rt, monkeypatch):
    """The part name must be the same in another process: no value may fall back to json's default=str (a set or
    an object would hash differently per process)."""
    specs: list[dict[str, Any]] = []
    real = script.part_hash

    def spy(spec):
        specs.append(copy.deepcopy(spec))
        return real(spec)

    monkeypatch.setattr(script, "part_hash", spy)
    assert run(rt, add_script(rt)).status == "succeeded"
    assert len(specs) == 3
    for k, spec in enumerate(sorted(specs, key=lambda s: s["k"])):
        json.dumps(spec, sort_keys=True, ensure_ascii=True, allow_nan=False)  # no default=str needed
        assert {"seed", "voice", "text", "start", "engine", "tts", "lipsync"} <= set(spec)
        assert spec["start"] == f"k:{KIMG[k]}" and spec["seed"] == 7
        assert spec["engine"].endswith("@1") and "@" in spec["tts"] and "@" in spec["lipsync"]


# ------------------------------------------------------------------ pictures and the cut
def test_keyframes_that_never_come_fall_back_after_the_wait(rt):
    for g in G:
        rt.vrepo.keyframes[g.lower()]["status"] = "running"
    t = [0.0]

    def clock():
        t[0] += 50.0
        return t[0]

    rt.clock = clock
    assert run(rt, add_script(rt)).status == "succeeded"
    assert doc(rt)["pictures"] == {"done": 3, "total": 3}
    assert rt.vrepo.polls <= script_policy.PICTURES_WAIT_S / 50 + 2
    assert len(rt.video_engine.made) == 3


@pytest.mark.parametrize("forced", [False, True])
def test_the_cut_never_moves_later_than_the_planned_one(rt, monkeypatch, forced):
    if forced:  # the measured speech is longer than planned: only two scenes fit
        real = script.real_cut
        monkeypatch.setattr(script, "real_cut", lambda frames, fps=25, max_s=720: real(frames, fps, 10))
    settings = _settings(plannedCut={"line": 4, "lines": 9})
    assert run(rt, add_script(rt, settings=settings)).status == "succeeded"
    d = doc(rt)
    assert d["cut"] == ({"line": 3, "lines": 9} if forced else {"line": 4, "lines": 9})
    assert len(d["scenes"]) == (2 if forced else 3)
    assert rt.repo.jobs[VJOB]["result"]["cut"] is True
    v = rt.repo.videos[VID]
    assert v["duration_s"] <= script.SCRIPT_MAX_S and v["audio_duration_ms"] <= script.SCRIPT_MAX_S * 1000


# ------------------------------------------------------------------ the sweeper and a script's parts
PART = "parts/003-0123456789abcdef-fp.mp4"
GONE = "userGONE9999"


@pytest.mark.parametrize(("row", "user", "age", "mode", "deleted"), [
    ("running", U1, OLD, "cli", False),  # a long job is still rendering: its parts stay
    ("queued", U1, OLD, "cli", False),  # waiting for its retry: it resumes from them
    ("failed", U1, OLD, "cli", True),
    ("failed", U1, YOUNG, "cli", False),  # inside the 24 h grace
    ("deleted", U1, OLD, "cli", True),
    ("deleted", GONE, OLD, "timer", True),
    ("failed", GONE, OLD, "timer", True),
    ("with_character", U1, OLD, "cli", True),  # a row with a character never owns a characterless key
], ids=lambda x: x if isinstance(x, str) else None)
def test_the_sweeper_and_the_parts_of_a_script(row, user, age, mode, deleted):
    vid = uid(77)
    repo, st = FakeSweepRepo(), FakeListStorage()
    if row in ("running", "queued", "failed"):
        repo.videos = {(vid, None)}
    elif row == "with_character":
        repo.videos = {(vid, "11111111-1111-4111-8111-111111111111")}
    repo.active_videos = lambda ids: {i for i in ids if i == vid and row in ("running", "queued")}
    part = st.add(f"u/{user}/vid/{vid}/{PART}", age)
    video = st.add(f"u/{user}/vid/{vid}/video.mp4", age)
    S.sweep_orphans(repo, st, delete=True, mode=mode, now=NOW, force=True)
    assert (part in st.deleted) is deleted
    if row in ("running", "queued", "failed"):
        assert video not in st.deleted  # the row's own video is never swept with its parts
