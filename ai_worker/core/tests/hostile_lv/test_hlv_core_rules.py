"""Hostile long story (core, pure): the join frame maths, the colour plan, seams, the score and the JSON under odd
inputs. No ffmpeg, no I/O. A test named `test_finding_*` encodes the behaviour the feature SHOULD have and fails
on the code it was written against (see the hostile report)."""

from __future__ import annotations

import itertools
import json
import math
import random

import numpy as np
import pytest

from clipcart_core.video import coherency, joins, story
from clipcart_core.video.coherency import IDENTITY, ColorStats, Gains, SceneResult
from clipcart_core.video.ltx_modal import LtxModalEngine
from clipcart_core.video.api import VideoRequest
from clipcart_core.video import prepare
from PIL import Image

FPS = 24
TRIM, D = joins.seam_frames(FPS)


def _dissolves(plans):
    return sum(1 for p in plans if p.head_d)


# ------------------------------------------------------------------ plan_clips: accounting under every join mix
@pytest.mark.parametrize("n", [2, 3, 4, 5])
@pytest.mark.parametrize("frames", [120, 121])
def test_every_join_mix_keeps_the_frame_books_balanced(n, frames):
    """For every join sequence: every body >= 1 frame, dissolves only next to bodies of a second or more, and the
    timeline = every kept frame minus one dissolve length per dissolve (12 in + 12 in -> 12 out)."""
    for tail in itertools.product(story.JOINS, repeat=n - 1):
        js = ["cut", *tail]
        plans = joins.plan_clips([frames] * n, js, FPS)
        assert all(p.body >= 1 for p in plans), js
        for k, p in enumerate(plans):
            if p.head_d:
                assert plans[k - 1].tail_d == D and p.join == "dissolve"
                assert plans[k - 1].body >= FPS and p.body >= FPS
            if js[k] == "continue":
                assert p.head_trim == 1 and plans[k - 1].tail_trim == 0 and p.join == "continue"
        kept = sum(p.kept for p in plans)
        assert joins.total_frames(plans) == kept - D * _dissolves(plans), js
        # pieces are exactly what normalise must write, in timeline order
        for p in plans:
            assert sum({"head": p.head_d, "body": p.body, "tail": p.tail_d}[x] for x in p.pieces()) == p.kept


@pytest.mark.parametrize("pattern", ["cut", "dissolve", "continue", "alt-cd", "alt-dc", "alt-cc"])
@pytest.mark.parametrize("frames", [120, 121])
def test_36_clips_never_pass_three_minutes_and_never_fall_under_the_planned_floor(pattern, frames):
    seq = {"cut": ["cut"], "dissolve": ["dissolve"], "continue": ["continue"], "alt-cd": ["cut", "dissolve"],
           "alt-dc": ["dissolve", "continue"], "alt-cc": ["continue", "cut"]}[pattern]
    js = ["cut"] + [seq[i % len(seq)] for i in range(35)]
    plans = joins.plan_clips([frames] * 36, js, FPS)
    total = joins.total_frames(plans)
    assert total <= story.MAX_DURATION_S * FPS, (pattern, total)
    # whatever the joins, a 36-scene story is at least 2 minutes long (all dissolves, KB clips: 3888 - 35*12)
    assert total >= 120 * FPS, (pattern, total)


def test_two_clips_the_minimum_story_is_longer_than_the_duration_floor():
    plans = joins.plan_clips([120, 120], ["cut", "dissolve"], FPS)
    assert joins.total_frames(plans) / FPS >= story.MIN_DURATION_S


@pytest.mark.parametrize("frames, js", [
    ([13, 13], ["cut", "cut"]),  # 1 frame of body each: the smallest legal clip
    ([14, 14, 14], ["cut", "dissolve", "dissolve"]),  # dissolves too long for these bodies: cuts
    ([8, 8], ["cut", "continue"]),  # a continue keeps the tail of clip 1 and drops 1 head frame of clip 2
])
def test_very_short_clips_degrade_instead_of_making_empty_pieces(frames, js):
    plans = joins.plan_clips(frames, js, FPS)
    assert all(p.body >= 1 for p in plans)
    assert all(p.join != "dissolve" or p.body >= FPS for p in plans)


@pytest.mark.parametrize("frames, js", [([12, 60], ["cut", "cut"]), ([60, 6], ["cut", "continue"])])
def test_a_clip_too_short_for_its_trims_is_refused_not_cut_to_nothing(frames, js):
    with pytest.raises(ValueError):
        joins.plan_clips(frames, js, FPS)


def test_a_short_clip_in_the_middle_of_a_dissolve_chain_degrades_both_of_its_seams_only():
    plans = joins.plan_clips([121, 121, 40, 121, 121], ["cut", "dissolve", "dissolve", "dissolve", "dissolve"], FPS)
    assert [p.join for p in plans] == ["cut", "dissolve", "cut", "cut", "dissolve"]
    assert joins.total_frames(plans) == sum(p.kept for p in plans) - 2 * D


@pytest.mark.parametrize("fps", [24, 25, 30])
def test_seam_frames_at_other_rates_stay_sane(fps):
    trim, d = joins.seam_frames(fps)
    assert 1 <= trim < d and d >= 2


# ------------------------------------------------------------------ colour plan
def _stats(mean, std):
    return ColorStats(mean=tuple(float(x) for x in mean), std=tuple(float(x) for x in std))


def test_a_black_anchor_never_makes_infinite_or_nan_gains():
    black = _stats((0.0, 0.0, 0.0), (0.0, 0.0, 0.0))
    bright = _stats((180, 170, 160), (40, 45, 50))
    gains = coherency.plan_gains([black, bright, black], [0, 0, 0], ["cut", "cut", "cut"])
    for g in gains:
        assert all(math.isfinite(x) for x in (*g.gain, *g.offset))
        assert all(coherency.GAIN_MIN <= x <= coherency.GAIN_MAX for x in g.gain)
        assert all(abs(x) <= coherency.OFFSET_MAX for x in g.offset)
    assert gains[0] == IDENTITY and gains[2].is_identity  # a flat (black) clip is left as it is


def test_plan_gains_refuses_nan_stats_instead_of_passing_nan_to_the_filter():
    nan = _stats((float("nan"), 1, 1), (1, 1, 1))
    with pytest.raises(ValueError):
        coherency.plan_gains([_stats((1, 1, 1), (9, 9, 9)), nan], [0, 0], ["cut", "cut"])


def test_any_planned_gain_formats_into_a_lut_expression():
    rng = random.Random(7)
    for _ in range(300):
        a = _stats([rng.uniform(0, 255) for _ in range(3)], [rng.uniform(0, 90) for _ in range(3)])
        b = _stats([rng.uniform(0, 255) for _ in range(3)], [rng.uniform(0, 90) for _ in range(3)])
        (g0, g1) = coherency.plan_gains([a, b], [0, 0], ["cut", "dissolve"])
        for i in range(3):
            expr = joins._lut(g1.gain[i], g1.offset[i])
            assert expr.startswith("val*") and "e" not in expr and "--" not in expr and "+-" not in expr, expr


def test_continue_reuses_gains_through_a_whole_continuous_take_and_cuts_restart_the_pull():
    a = _stats((100, 100, 100), (30, 30, 30))
    b = _stats((140, 120, 90), (50, 40, 20))
    c = _stats((60, 70, 80), (25, 25, 25))
    gains = coherency.plan_gains([a, b, c, c], [0, 0, 0, 0], ["cut", "cut", "continue", "continue"])
    assert gains[2] == gains[1] and gains[3] == gains[1]
    gains2 = coherency.plan_gains([a, b, c], [0, 1, 1], ["cut", "dissolve", "continue"])
    assert gains2[1] == IDENTITY and gains2[2] == IDENTITY  # a new sequence anchors; its continue follows it


# ------------------------------------------------------------------ seams and the score
def test_seam_delta_e_is_symmetric_zero_on_equal_frames_and_bounded():
    rng = np.random.default_rng(3)
    for _ in range(20):
        a = rng.integers(0, 256, (6, 8, 3), dtype=np.uint8)
        b = rng.integers(0, 256, (6, 8, 3), dtype=np.uint8)
        assert coherency.seam_delta_e(a, a) == 0.0
        d1, d2 = coherency.seam_delta_e(a, b), coherency.seam_delta_e(b, a)
        assert math.isclose(d1, d2, abs_tol=1e-9) and 0.0 <= d1 <= 200.0
    black = np.zeros((4, 4, 3), np.uint8)
    white = np.full((4, 4, 3), 255, np.uint8)
    assert 99.0 < coherency.seam_delta_e(black, white) < 101.0


def _scene(status="ok", face=0.9, flicker=0.0, seam=None, join="cut", tries=1):
    return SceneResult(status=status, tries=tries, face=face, flicker=flicker, frozen=False, black=False, join=join,
                       seam=seam)


def test_story_score_is_an_int_in_0_100_for_any_scene_mix():
    rng = random.Random(11)
    for _ in range(500):
        n = rng.randint(1, 36)
        scenes = [_scene(status=rng.choice(coherency.STATUSES), face=rng.choice([None, rng.uniform(-1, 1)]),
                         flicker=rng.uniform(0, 1), seam=rng.choice([None, rng.uniform(0, 150)]),
                         join=rng.choice(story.JOINS)) for _ in range(n)]
        s = coherency.story_score(scenes)
        assert isinstance(s, int) and 0 <= s <= 100
        doc = coherency.coherency_json(scenes, rng.choice([None, rng.uniform(-1, 1)]), final=True)
        text = json.dumps(doc, allow_nan=False)  # what Postgres jsonb takes
        back = json.loads(text)
        assert set(back) == {"v", "score", "identity", "weak", "scenes"}
        assert back["weak"] == sum(1 for x in scenes if x.status != "ok")
        assert all(set(x) == {"status", "tries", "face", "flicker", "frozen", "black", "join", "seam"}
                   for x in back["scenes"])


def test_the_perfect_story_scores_100_and_the_empty_one_0():
    assert coherency.story_score([_scene(seam=0.0)] * 36) == 100
    assert coherency.story_score([]) == 0
    assert json.dumps(coherency.coherency_json([], None, final=False), allow_nan=False)


def test_finding_a_story_made_only_of_ken_burns_fallbacks_is_not_rated_fair_or_better():
    """When the AI engine is down for a whole story, every scene is a Ken Burns pan over its own keyframe: the face
    matches the keyframe (I = 1), a camera move over a still has no flicker (F = 1) and the seams are what the
    keyframes are. That is a slideshow, not a coherent video, but the score gives 40 + 10 + up to 20 points for it:
    up to 70, "Fair" on the video page (60-79). The score should not call a story with zero AI clips Fair."""
    scenes = [_scene(status="fallback", face=0.95, flicker=0.0, seam=None if k == 0 else 4.0) for k in range(36)]
    score = coherency.story_score(scenes)
    assert score < 60, f"an all-fallback story scores {score}"


# ------------------------------------------------------------------ the story size every scene renders at
@pytest.mark.parametrize("aspect", ["landscape", "portrait", "square", "source"])
def test_finding_every_scene_renders_at_the_size_of_scene_one(aspect):
    """story_job sizes the story from scene 1 (engine.plan with the video's aspect), fits every later keyframe to that
    size and plans it with the SAME aspect (and forces the size). With the real LTX plan that must give the same size
    back, or scenes 2..n render at another size (more GPU per clip) and are rescaled in the join. (It used to plan
    them with aspect "source": square gave 576x576 for scene 1, then output_size("source", 576, 576) -> 768x768.)"""
    ltx = LtxModalEngine(backend=object())
    key = Image.new("RGB", (1024, 1024), (90, 100, 110))
    first = ltx.plan(key.width, key.height, VideoRequest(aspect=aspect, duration_s=story.CLIP_S, seed=1,
                                                         camera="auto"))
    fitted = prepare.fit(key, first.width, first.height)
    later = ltx.plan(fitted.width, fitted.height, VideoRequest(aspect=aspect, duration_s=story.CLIP_S, seed=2,
                                                               camera="auto"))
    assert (later.width, later.height) == (first.width, first.height), aspect


# ------------------------------------------------------------------ the bitrate rule vs the 50 MiB limit
@pytest.mark.parametrize("seconds", [2.0, 10.0, 60.0, 120.0, 163.5, 179.6, 180.0])
def test_the_bitrate_keeps_a_three_minute_story_under_the_size_limit(seconds):
    from clipcart_core.video.api import MAX_VIDEO_BYTES

    kbps = joins.video_kbps(seconds)
    worst = (kbps + joins.AUDIO_KBPS) * 1000 / 8 * seconds  # maxrate-capped video + aac
    assert worst <= MAX_VIDEO_BYTES * 0.9
