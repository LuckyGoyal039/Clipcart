"""Hostile long story (worker): generate_story jobs at full size (36 scenes) and under a hung or crashing AI engine,
a deadline that runs out, slow checks and joins, retries and the 50 MiB rule. Built on the fakes of
test_story_job.py (no DB, no storage, no ffmpeg, no face models) plus a fake clock for the time-based rules.

A test named `test_finding_*` encodes the behaviour the feature SHOULD have and fails on the code it was written
against (see the hostile report)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from test_story_job import (  # noqa: F401 - fixtures are used by name
    CHECKS,
    G,
    IMGS,
    LOOK,
    SCRIPT,
    VID,
    VJOB,
    ScriptedEngine,
    add_story,
    core,
    engine,
    fake_ff,
    final_doc,
    scene_docs,
    srt,
    tmp_root,
)

from clipcart_core.timing import Deadline
from clipcart_core.video import api as vapi
from clipcart_core.video import coherency, ffmpeg, frames, joins, story
from clipcart_core.video.ltx_modal import LtxModalEngine
from clipcart_local import story_job, story_policy

STALE_AFTER_S = 900  # cloud/constants.STALE_AFTER_S: a running job with no touch for this long is reset


def scenes_n(n: int, *, joins_: list[str] | None = None, seqs: list[int] | None = None,
             place: str = "") -> list[dict[str, Any]]:
    js = joins_ or ["cut"] * n
    sq = seqs or [0] * n
    return [{"generationId": G, "imageId": IMGS[i % len(IMGS)], "motion": f"SENTINEL motion {i + 1}",
             "camera": "auto", "seq": sq[i], "join": js[i], "place": place} for i in range(n)]


def strict(doc: dict[str, Any]) -> dict[str, Any]:
    return json.loads(json.dumps(doc, allow_nan=False))


def check_report(doc: dict[str, Any], n_done: int, *, final: bool) -> None:
    """The shape the 0020 CHECK, the web's StoryCoherency type and the UI read."""
    d = strict(doc)
    assert set(d) == {"v", "score", "identity", "weak", "scenes"} and d["v"] == 1
    assert len(d["scenes"]) == n_done
    assert (isinstance(d["score"], int) and 0 <= d["score"] <= 100) if final else d["score"] is None
    assert d["weak"] == sum(1 for s in d["scenes"] if s["status"] != "ok")
    for k, s in enumerate(d["scenes"]):
        assert s["status"] in ("ok", "weak", "fallback") and s["join"] in story.JOINS
        assert isinstance(s["tries"], int) and 0 <= s["tries"] <= story_policy.MAX_TRIES
        assert k > 0 or s["join"] == "cut"
        if final and k > 0:
            assert isinstance(s["seam"], float) and s["seam"] >= 0.0
        else:
            assert s["seam"] is None


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


@pytest.fixture
def clock(monkeypatch, srt):
    """A fake monotonic clock for the story's Deadline and every ctx deadline, plus a record of every touch time."""
    clk = Clock()
    monkeypatch.setattr(story_job, "Deadline", lambda seconds: Deadline(seconds, clock=clk))
    clk.touches = [clk.t]  # the claim
    real_touch = srt.vrepo.touch

    def touch(job, vid):
        clk.touches.append(clk.t)
        return real_touch(job, vid)

    srt.vrepo.touch = touch
    return clk


class HungEngine(ScriptedEngine):
    """An AI engine that never answers (no GPU capacity, a stuck cold start): every call waits until its ctx
    deadline, then run_remote cancels it and raises VideoTimeout() (reason soft_deadline, NOT remote_timeout)."""

    def __init__(self, clk: Clock, **kw) -> None:
        super().__init__(**kw)
        self.clk = clk
        self.waited: list[float] = []

    def make_video(self, image, prompt, settings, out_path, ctx):
        self.calls += 1
        self.events.append("render")
        self.made.append(settings)
        w = ctx.deadline.remaining()
        self.waited.append(w)
        self.clk.t += w
        raise vapi.VideoTimeout()


def slow_fallback(monkeypatch, clk: Clock, seconds: float) -> None:
    real = story_job.fallback_engine

    def make():
        eng = real()
        inner = eng.make_video

        def mv(image, prompt, settings, out_path, ctx):
            clk.t += seconds
            return inner(image, prompt, settings, out_path, ctx)

        eng.make_video = mv
        return eng

    monkeypatch.setattr(story_job, "fallback_engine", make)


# ------------------------------------------------------------------ 36 scenes: caps and the report
def test_36_scenes_that_all_come_out_frozen_spend_exactly_the_retry_budget_then_fall_back(srt, fake_ff):
    eng = engine(srt, ["frozen"] * 200)
    res = story_job.process_story(srt, add_story(srt, scenes=scenes_n(36)))
    assert res.status == "succeeded", res.failure
    budget = story_policy.retry_budget(36)
    assert budget == 9 and eng.calls == 36 + budget
    docs = scene_docs(srt)
    assert [d["status"] for d in docs] == ["fallback"] * 36
    assert [d["tries"] for d in docs] == [3, 3, 3, 3, 2] + [1] * 31
    assert len(fake_ff["kb"]) == 36 and srt.repo.jobs[VJOB]["result"]["retries"] == budget
    for i, d in enumerate(srt.vrepo.coherency):
        check_report(d, i, final=False)
    check_report(final_doc(srt), 36, final=True)


@pytest.mark.parametrize("down_at", [1, 2, 35, 36])
def test_an_engine_down_at_scene_k_makes_no_ai_call_after_it(srt, fake_ff, down_at):
    eng = engine(srt, ["ok"] * (down_at - 1) + [vapi.EngineUnavailable("modal_unreachable")] + ["ok"] * 40)
    res = story_job.process_story(srt, add_story(srt, scenes=scenes_n(36)))
    assert res.status == "succeeded", res.failure
    assert eng.calls == down_at
    docs = scene_docs(srt)
    assert [d["status"] for d in docs] == ["ok"] * (down_at - 1) + ["fallback"] * (37 - down_at)
    assert [d["tries"] for d in docs[down_at - 1:]] == [1] + [0] * (36 - down_at)
    check_report(final_doc(srt), 36, final=True)


def test_a_messy_36_scene_story_writes_valid_reports_and_db_values_all_the_way(srt, fake_ff):
    script = (["ok", "weak", "drift", "ok", "frozen", "frozen", "frozen", "noface", vapi.GpuOutOfMemory(), "ok",
               "black", "ok", vapi.EngineFailed("encode_failed"), "ok"] + ["ok", "weak", "drift", "ok"] * 10)
    engine(srt, script)
    js = ["cut"] + [("dissolve", "continue", "cut")[i % 3] for i in range(35)]
    seqs = [i // 4 for i in range(36)]
    js = [("dissolve" if k > 0 and seqs[k] != seqs[k - 1] and j == "continue" else j) for k, j in enumerate(js)]
    res = story_job.process_story(srt, add_story(srt, scenes=scenes_n(36, joins_=js, seqs=seqs),
                                                 video={"prompt": SCRIPT, "voice": "en_us_female",
                                                        "settings": {"v": 1, "look": LOOK}}))
    assert res.status == "succeeded", res.failure
    for i, d in enumerate(srt.vrepo.coherency):
        check_report(d, i, final=False)
    check_report(final_doc(srt), 36, final=True)
    v = srt.repo.videos[VID]
    assert 2 <= v["duration_s"] <= 180 and 0 < v["duration_ms"] <= 180_000
    assert v["audio_duration_ms"] is None or v["audio_duration_ms"] <= v["duration_ms"]
    assert v["frames"] == fake_ff["frames"] <= story.MAX_DURATION_S * 24


# ------------------------------------------------------------------ a crashing or hung AI engine
def test_finding_one_crashed_container_does_not_send_the_whole_rest_of_the_story_to_ken_burns(srt, fake_ff):
    """engine_down() trips on ANY EngineUnavailable. calls.run_remote maps a single crashed or OOM-killed container
    (modal RemoteError -> "remote_crashed"), an expired output or an exception raised remotely to EngineUnavailable
    too, so ONE bad call at scene 2 turns scenes 2..36 into Ken Burns pans with no further AI call. A one-off crash
    should cost that scene a retry, not the rest of the story (trip on reasons that mean "unreachable", or on two
    in a row)."""
    eng = engine(srt, ["ok", vapi.EngineUnavailable("remote_crashed")] + ["ok"] * 60)
    res = story_job.process_story(srt, add_story(srt, scenes=scenes_n(36)))
    assert res.status == "succeeded", res.failure
    fallbacks = sum(1 for d in scene_docs(srt) if d["status"] == "fallback")
    assert eng.calls > 2 and fallbacks <= 1, (eng.calls, fallbacks)


@pytest.mark.parametrize("n", [12, 36])
def test_finding_a_hung_engine_is_not_waited_on_again_and_again(srt, fake_ff, clock, monkeypatch, n):
    """An engine that never answers (Modal has no GPU free, a cold start that hangs) times out at the attempt cap
    with VideoTimeout("soft_deadline"), which engine_down() does not count. Every such scene is then retried with a
    new seed (a new seed cannot fix a timeout) until the deadline guard stops it. The story should stop calling a
    hung engine after the first full-cap timeout (or two), not burn most of its deadline first."""
    slow_fallback(monkeypatch, clock, 5.0)
    eng = HungEngine(clock, events=srt.vrepo.events)
    srt.video_engine = eng
    res = story_job.process_story(srt, add_story(srt, scenes=scenes_n(n)))
    assert res.status == "succeeded", res.failure
    wasted = sum(eng.waited)
    assert eng.calls <= 2 and wasted <= 2 * srt.video_deadline_s, (eng.calls, round(wasted))


@pytest.mark.parametrize("n", [2, 12, 36])
def test_finding_phase_2_still_gets_its_whole_join_budget_after_a_hung_engine(srt, fake_ff, clock, monkeypatch, n):
    """story_policy: "before every AI attempt the job keeps back a Ken Burns budget for every scene still to come
    plus the join". attempt_cap_s keeps back KB_SCENE_S for the scenes AFTER this one only: when the attempt times
    out at its cap, the Ken Burns clip of THIS scene (and its checks, CHECK_S) come out of the join's budget."""
    slow_fallback(monkeypatch, clock, story_policy.KB_SCENE_S)  # a fallback that takes exactly its budget
    srt.video_engine = HungEngine(clock, events=srt.vrepo.events)
    seen: list[float] = []
    real_run = ffmpeg.run_ffmpeg

    def run(args, total, ctx, **kw):
        if any(str(a).endswith("story.mp4") for a in args):
            seen.append(ctx.deadline.remaining())
        return real_run(args, total, ctx, **kw)

    monkeypatch.setattr(ffmpeg, "run_ffmpeg", run)
    res = story_job.process_story(srt, add_story(srt, scenes=scenes_n(n)))
    assert res.status == "succeeded", res.failure
    assert seen and seen[0] >= story_policy.join_budget_s(n), (round(seen[0]), story_policy.join_budget_s(n))


# ------------------------------------------------------------------ the 900 s stale rule
def test_the_lock_is_never_left_untouched_for_the_stale_window_even_when_every_step_is_slow(srt, fake_ff, clock,
                                                                                            monkeypatch, core):
    """Slow steps: a 2500-char voice near its 450 s cap, every AI attempt answering just inside its cap, 15 s checks,
    a 5 s continue start frame, every phase-2 piece and the final encode just inside their caps. The gap between two
    touches (claim included) must stay under STALE_AFTER_S or the sweep resets a healthy story mid-join."""
    tts = srt.tts_engine
    real_speak = tts.speak

    def speak(text, voice, settings, out_path, ctx):
        clock.t += story_policy.STORY_VOICE_S - 5
        return real_speak(text, voice, settings, out_path, ctx)

    tts.speak = speak

    class SlowOk(ScriptedEngine):
        def make_video(self, image, prompt, settings, out_path, ctx):
            clock.t += max(0.0, ctx.deadline.remaining() - 1)  # answers just inside its cap
            return super().make_video(image, prompt, settings, out_path, ctx)

    srt.video_engine = SlowOk(["frozen", "ok"] * 40, events=srt.vrepo.events)
    real_grey, real_last = frames.sample_grey, frames.last_frame

    def grey(clip, ctx, width=160):
        clock.t += 15.0
        return real_grey(clip, ctx, width=width)

    def last(clip, n_frames, ctx):
        clock.t += 5.0
        return real_last(clip, n_frames, ctx)

    monkeypatch.setattr(frames, "sample_grey", grey)
    monkeypatch.setattr(frames, "last_frame", last)
    real_run = ffmpeg.run_ffmpeg

    def run(args, total, ctx, *, cap_s=0.0, **kw):
        clock.t += max(0.0, min(ctx.deadline.remaining(), cap_s or 1e9) - 1)
        return real_run(args, total, ctx, cap_s=cap_s, **kw)

    monkeypatch.setattr(ffmpeg, "run_ffmpeg", run)
    n = 8
    js = ["cut", "continue", "dissolve", "continue", "cut", "dissolve", "continue", "cut"]
    res = story_job.process_story(srt, add_story(srt, scenes=scenes_n(n, joins_=js),
                                                 video={"prompt": SCRIPT, "voice": "en_us_male"}))
    t_end = clock.t
    assert res.status == "succeeded", res.failure
    assert [r for r in fake_ff["runs"] if r[0] == "final"]
    gaps = [b - a for a, b in zip(clock.touches, clock.touches[1:] + [t_end], strict=True)]
    print("story status", res.status, "max touch gap", round(max(gaps)), "touches", len(gaps))
    assert max(gaps) < STALE_AFTER_S, [round(g) for g in gaps]


# ------------------------------------------------------------------ continue seams under failure
def test_a_continue_whose_start_frame_cannot_be_read_becomes_a_cut_from_the_keyframe(srt, fake_ff, core,
                                                                                    monkeypatch):
    def broken(clip, n_frames, ctx):
        raise vapi.EngineFailed("sample_failed")

    monkeypatch.setattr(frames, "last_frame", broken)
    eng = engine(srt)
    res = story_job.process_story(srt, add_story(srt, n=3, extra=[{}, {"join": "continue"}, {"join": "continue"}]))
    assert res.status == "succeeded", res.failure
    assert all(s.end_image is None for s in eng.made)
    assert [d["join"] for d in scene_docs(srt)] == ["cut", "cut", "cut"]
    assert core["plans"][-1][1] == ["cut", "cut", "cut"]


def test_a_continue_after_a_weak_clip_is_kept_and_after_a_fallback_is_a_cut(srt, fake_ff, core):
    eng = engine(srt, ["weak", "ok", "drift", "drift", "drift", "ok"])
    res = story_job.process_story(srt, add_story(srt, n=4, extra=[{}, {"join": "continue"}, {"join": "continue"},
                                                                  {"join": "continue"}]))
    assert res.status == "succeeded", res.failure
    docs = scene_docs(srt)
    assert [(d["status"], d["join"]) for d in docs] == [("weak", "cut"), ("ok", "continue"), ("fallback", "cut"),
                                                         ("ok", "cut")]
    # the previous clip keeps its tail only where a continue really follows it
    plan = joins.plan_clips(*core["plans"][-1], 24)
    assert [p.tail_trim for p in plan] == [0, 6, 6, 6]
    assert eng.made[-1].end_image is None


def test_continue_gains_follow_the_previous_clip_so_a_take_never_jumps(srt, fake_ff, core, monkeypatch):
    seen: list[list[coherency.Gains]] = []
    real = coherency.plan_gains

    def spy(stats, seqs, js):
        out = real(stats, seqs, js)
        seen.append(out)
        return out

    monkeypatch.setattr(coherency, "plan_gains", spy)
    engine(srt)
    res = story_job.process_story(srt, add_story(srt, n=4, extra=[{}, {}, {"join": "continue"},
                                                                  {"join": "continue"}]))
    assert res.status == "succeeded", res.failure
    g = seen[-1]
    assert g[0] == coherency.IDENTITY and g[2] == g[1] and g[3] == g[1]


# ------------------------------------------------------------------ retries, crashes and the final rules
def test_the_last_allowed_attempt_of_a_story_fails_for_good(srt, fake_ff):
    srt.storage.fail_get = True  # a retryable phase-1 failure
    res = story_job.process_story(srt, add_story(srt, job={"attempts": 2, "max_attempts": 2}))
    assert res.status == "failed"
    assert srt.repo.jobs[VJOB]["status"] == "failed" and srt.repo.videos[VID]["status"] == "failed"


def test_a_bug_in_the_join_is_final_and_leaves_nothing_uploaded(srt, fake_ff, monkeypatch):
    def boom(*a, **k):
        raise ZeroDivisionError("bug")

    monkeypatch.setattr(joins, "concat_list", boom)
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "failed" and not res.failure.retryable
    assert "retried" not in res.failure.message
    assert not [k for k in srt.storage.objects if "/vid/" in k]


def test_a_story_still_too_big_after_the_second_encode_fails_for_good_without_uploading(srt, fake_ff):
    fake_ff["big"] = 5
    res = story_job.process_story(srt, add_story(srt, n=2))
    assert res.status == "failed" and not res.failure.retryable
    assert len([r for r in fake_ff["runs"] if r[0] == "final"]) == 2
    assert not [k for k in srt.storage.objects if "/vid/" in k]


def test_the_second_encode_uses_a_lower_bitrate_than_the_first(srt, fake_ff):
    fake_ff["big"] = 1
    res = story_job.process_story(srt, add_story(srt, n=2, video={"prompt": SCRIPT, "voice": "en_us_male"}))
    assert res.status == "succeeded", res.failure
    finals = [r[2] for r in fake_ff["runs"] if r[0] == "final"]
    rates = [int(a[a.index("-maxrate") + 1].rstrip("k")) for a in finals]
    assert len(rates) == 2 and rates[1] < rates[0]


# ------------------------------------------------------------------ user text never leaks
def test_36_scenes_with_fallbacks_never_put_user_text_in_argv_logs_or_the_report(srt, fake_ff, capsys):
    engine(srt, ["ok", "drift", "drift", "drift", vapi.EngineFailed("encode_failed"), "ok",
                 vapi.EngineUnavailable("modal_unreachable")])
    js = ["cut"] + ["continue", "dissolve", "cut"] * 11 + ["continue", "cut"]
    res = story_job.process_story(srt, add_story(srt, scenes=scenes_n(36, joins_=js, place="SENTINEL café ☕"),
                                                 video={"prompt": SCRIPT, "voice": "en_us_female",
                                                        "settings": {"v": 1, "look": LOOK}}))
    assert res.status == "succeeded", res.failure
    out = capsys.readouterr()
    assert "SENTINEL" not in out.out + out.err
    assert not any("SENTINEL" in a for r in fake_ff["runs"] for a in r[2])
    assert "SENTINEL" not in json.dumps(srt.vrepo.coherency) + srt.repo.videos[VID]["coherency"]
    assert "SENTINEL" not in json.dumps(srt.repo.jobs[VJOB]["result"])


# ------------------------------------------------------------------ every scene at the story's size
class LtxSized(ScriptedEngine):
    """The scripted engine with the real LTX plan (sizes), so the worker's size logic meets the real rule."""

    _ltx = LtxModalEngine(backend=object())

    def plan(self, src_w, src_h, req):
        s = self._ltx.plan(src_w, src_h, req)
        return vapi.VideoSettings(**{**s.__dict__, "frames": 120})


@pytest.mark.parametrize("aspect", ["landscape", "square"])
def test_finding_every_ai_scene_renders_at_the_story_size(srt, fake_ff, monkeypatch, aspect):
    real_probe = ffmpeg.probe
    sizes: dict[str, tuple[int, int]] = {}

    class Eng(LtxSized):
        def make_video(self, image, prompt, settings, out_path, ctx):
            sizes[str(out_path)] = (settings.width, settings.height)
            return super().make_video(image, prompt, settings, out_path, ctx)

    def probe(p, tools=None):
        info = real_probe(p, tools)
        if str(p) in sizes:
            info = {**info, "width": sizes[str(p)][0], "height": sizes[str(p)][1]}
        return info

    monkeypatch.setattr(ffmpeg, "probe", probe)
    eng = Eng(events=srt.vrepo.events)
    srt.video_engine = eng
    res = story_job.process_story(srt, add_story(srt, n=3, video={"aspect": aspect}))
    made = [(s.width, s.height) for s in eng.made]
    assert len(set(made)) == 1, made
    assert res.status in ("succeeded", "failed")
