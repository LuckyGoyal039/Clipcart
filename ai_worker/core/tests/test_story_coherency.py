"""Story coherency (clipcart_core.video.coherency): motion checks, colour transfer, Lab seams, face scores, the
verdict, the story score and the stored JSON. Synthetic numpy arrays and the fake face analyzer only."""

from __future__ import annotations

import json

import numpy as np
import pytest

import fakes
import imgutil
from clipcart_core.video import coherency as co


# ------------------------------------------------------------------ motion_stats
def _moving(t: int = 48, h: int = 36, w: int = 64) -> np.ndarray:
    """A smooth striped picture panning one pixel per frame: steady, ordinary motion (mean diff ~6 levels)."""
    x, y = np.arange(w + t), np.arange(h)
    wide = 120 + 60 * np.sin(x / 6.0)[None, :] + 20 * np.sin(y / 5.0)[:, None]
    return np.stack([wide[:, i:i + w] for i in range(t)]).round().astype(np.uint8)


def _noisy(t: int = 48, h: int = 36, w: int = 64, seed: int = 0) -> np.ndarray:
    """Random texture panning one pixel per frame (large frame-to-frame differences)."""
    wide = np.random.default_rng(seed).integers(40, 200, size=(h, w + t), dtype=np.uint8)
    return np.stack([wide[:, i:i + w] for i in range(t)])


def test_ordinary_motion_is_ok():
    m = co.motion_stats(_moving())
    assert not m.frozen and not m.black
    assert m.flicker == 0.0 and m.mean_diff > co.FROZEN_DIFF


def test_a_still_clip_with_codec_noise_is_frozen():
    rng = np.random.default_rng(1)
    base = rng.integers(40, 200, size=(36, 64)).astype(np.int16)
    grey = np.stack([np.clip(base + rng.integers(0, 2, size=base.shape), 0, 255) for _ in range(30)]).astype(np.uint8)
    m = co.motion_stats(grey)
    assert m.frozen and not m.black


def test_a_dark_clip_is_black():
    grey = _noisy() // 20  # values 2..9: under BLACK_LUMA, still moving
    m = co.motion_stats(grey.astype(np.uint8))
    assert m.black and not m.frozen


def test_black_needs_more_than_half_of_the_frames():
    grey = _moving(t=40)
    half = grey.copy()
    half[:20] = 0  # exactly half black
    assert not co.motion_stats(half).black
    half[:21] = 0
    assert co.motion_stats(half).black


def test_flicker_counts_spikes_above_the_clips_own_median():
    grey = _moving(t=41).astype(np.int16)
    for t in range(5, 41, 5):  # every 5th frame flashes bright
        grey[t] = np.clip(grey[t] + 80, 0, 255)
    m = co.motion_stats(grey.astype(np.uint8))
    assert not m.frozen
    # each flash makes two spikes (into it and out of it); 8 flashes, the last one only has the jump in
    assert m.flicker == pytest.approx(15 / 40)
    assert m.flicker > co.FLICKER_WEAK


def test_one_or_zero_frames_is_frozen():
    assert co.motion_stats(np.full((1, 8, 8), 128, np.uint8)).frozen
    zero = co.motion_stats(np.zeros((0, 8, 8), np.uint8))
    assert zero.frozen and zero.black


def test_motion_stats_refuses_a_non_grey_array():
    with pytest.raises(ValueError):
        co.motion_stats(np.zeros((4, 8, 8, 3), np.uint8))


# ------------------------------------------------------------------ colour stats and gains
def _frame(mean: tuple[float, float, float], std: float, seed: int = 0, size: int = 64) -> np.ndarray:
    rng = np.random.default_rng(seed)
    noise = rng.choice([-1.0, 1.0], size=(size, size, 1))  # +-1 exactly: std == `std` per channel
    return np.clip(np.asarray(mean) + std * noise, 0, 255).astype(np.uint8)


def test_color_stats_per_channel():
    s = co.color_stats([_frame((100, 120, 140), 20), _frame((100, 120, 140), 20, seed=1)])
    assert s.mean == pytest.approx((100, 120, 140), abs=1.0)
    assert s.std == pytest.approx((20, 20, 20), abs=0.5)
    with pytest.raises(ValueError):
        co.color_stats([])


def _stats(mean, std) -> co.ColorStats:
    return co.ColorStats(mean=tuple(mean), std=tuple(std))


def test_color_gains_follow_the_formula():
    src, target = _stats((100, 100, 100), (20, 20, 20)), _stats((140, 140, 140), (24, 24, 24))
    g = co.color_gains(src, target, 0.6)
    # mu_t = 100 + .6 * 40 = 124, sd_t = 20 + .6 * 4 = 22.4 -> gain 1.12, offset 124 - 112 = 12
    assert g.gain == pytest.approx((1.12,) * 3)
    assert g.offset == pytest.approx((12.0,) * 3)
    after = co.stats_after(src, g)
    assert after.mean == pytest.approx((124,) * 3) and after.std == pytest.approx((22.4,) * 3)


def test_color_gains_clamp_gain_then_offset():
    g = co.color_gains(_stats((100, 100, 100), (20, 20, 20)), _stats((140, 100, 50), (60, 5, 20)), 1.0)
    assert g.gain == pytest.approx((co.GAIN_MAX, co.GAIN_MIN, 1.0))
    # red: gain 1.25 -> offset 140 - 125 = 15; green: 0.8 -> 100 - 80 = 20; blue: offset -50 clamped to -30
    assert g.offset == pytest.approx((15.0, 20.0, -co.OFFSET_MAX))


def test_color_gains_strength_zero_and_flat_channels_are_identity():
    src, target = _stats((100, 100, 0), (20, 20, 0.2)), _stats((200, 50, 90), (40, 10, 30))
    assert co.color_gains(src, target, 0.0).is_identity
    g = co.color_gains(src, target, 1.0)
    assert (g.gain[2], g.offset[2]) == (1.0, 0.0)  # the flat blue channel is left alone
    with pytest.raises(ValueError):
        co.color_gains(_stats((float("nan"), 0, 0), (1, 1, 1)), target, 0.5)


def test_apply_gains_matches_lutrgb_truncation_and_clamp():
    rgb = np.array([[[255, 100, 3]]], np.uint8)
    out = co.apply_gains(rgb, co.Gains((1.25, 1.105, 1.0), (0.0, 0.0, -10.0)))
    assert out.tolist() == [[[255, 110, 0]]]  # white stays 255, 110.5 truncates to 110, 3 - 10 clamps to 0
    assert co.apply_gains(rgb, co.IDENTITY).tolist() == rgb.tolist()


def test_plan_gains_anchor_each_sequence_and_reuse_gains_across_continue():
    stats = [_stats((100, 100, 100), (20, 20, 20)), _stats((130, 120, 90), (25, 22, 18)),
             _stats((140, 125, 85), (26, 22, 17)), _stats((40, 40, 60), (10, 10, 12)),
             _stats((60, 50, 70), (12, 11, 13))]
    seqs = [0, 0, 0, 1, 1]
    joins = ["cut", "cut", "continue", "dissolve", "cut"]
    g = co.plan_gains(stats, seqs, joins)
    assert g[0] == co.IDENTITY and g[3] == co.IDENTITY  # each sequence's first clip is its anchor
    assert g[1] == co.color_gains(stats[1], stats[0], co.COLOR_IN_SEQ)
    assert g[2] == g[1]  # the continuous take keeps the same correction
    assert g[4] == co.color_gains(stats[4], stats[3], co.COLOR_IN_SEQ)  # toward ITS sequence, not scene 1


def test_plan_gains_refuses_mismatched_lists():
    with pytest.raises(ValueError):
        co.plan_gains([_stats((1, 1, 1), (1, 1, 1))], [0, 0], ["cut"])


# ------------------------------------------------------------------ Lab and seams
@pytest.mark.parametrize("rgb, lab", [
    ((255, 255, 255), (100.0, 0.0, 0.0)), ((0, 0, 0), (0.0, 0.0, 0.0)), ((128, 128, 128), (53.585, 0.0, 0.0)),
    ((255, 0, 0), (53.241, 80.092, 67.203)),
])
def test_rgb_to_lab_known_values(rgb, lab):
    assert co.rgb_to_lab(np.array(rgb, np.uint8)) == pytest.approx(lab, abs=0.02)


def test_rgb_to_lab_keeps_the_shape():
    assert co.rgb_to_lab(np.zeros((4, 5, 3), np.uint8)).shape == (4, 5, 3)
    with pytest.raises(ValueError):
        co.rgb_to_lab(np.zeros((4, 5), np.uint8))


def test_seam_delta_e():
    a = imgutil.face_like_rgb(64, 48, seed=1)
    assert co.seam_delta_e(a, a) == pytest.approx(0.0)
    black, white = np.zeros((8, 8, 3), np.uint8), np.full((8, 8, 3), 255, np.uint8)
    assert co.seam_delta_e(black, white) == pytest.approx(100.0, abs=0.01)
    brighter = np.clip(a.astype(np.int16) + 12, 0, 255).astype(np.uint8)
    assert 2.0 < co.seam_delta_e(a, brighter) < 15.0


def test_colour_match_shrinks_the_seam():
    a = _frame((90, 100, 120), 30, seed=1)
    b = _frame((130, 115, 100), 30, seed=2)  # within the offset clamp: every channel moves 60 %
    before = co.seam_delta_e(a, b)
    g = co.color_gains(co.color_stats([b]), co.color_stats([a]), co.COLOR_IN_SEQ)
    assert co.seam_delta_e(a, co.apply_gains(b, g)) < before * 0.6


# ------------------------------------------------------------------ faces
def test_reference_embedding_and_face_score_with_the_fake_analyzer():
    faces = fakes.FakeFaceAnalyzer()
    key = imgutil.face_like_rgb(160, 96, seed=1)
    ref = co.reference_embedding(key, faces)
    assert ref is not None and float(np.linalg.norm(ref)) == pytest.approx(1.0, abs=1e-3)
    assert co.face_score([key, key], ref, faces) == pytest.approx(1.0, abs=1e-3)
    other = np.random.default_rng(7).integers(0, 256, size=(96, 160, 3), dtype=np.uint8)  # "someone else"
    s_other = co.face_score([other], ref, faces)
    assert s_other is not None and s_other < co.FACE_FAIL  # someone else fails
    # The median counts, not the lowest frame: one bad frame among good ones keeps the clip ...
    assert co.face_score([key, other, key], ref, faces) == pytest.approx(1.0, abs=1e-3)
    # ... but a face that is someone else in most frames still fails.
    s_most = co.face_score([other, key, other], ref, faces)
    assert s_most is not None and s_most < co.FACE_FAIL
    # Two frames: the middle of the two.
    assert co.face_score([key, other], ref, faces) == pytest.approx((1.0 + s_other) / 2, abs=1e-3)


def test_no_face_is_none_never_a_failure():
    faces = fakes.FakeFaceAnalyzer()
    flat = np.full((96, 160, 3), 128, np.uint8)
    assert co.reference_embedding(flat, faces) is None
    ref = co.reference_embedding(imgutil.face_like_rgb(160, 96, seed=1), faces)
    assert co.face_score([flat, flat], ref, faces) is None
    assert co.face_score([imgutil.face_like_rgb(160, 96, seed=1)], None, faces) is None
    # frames without a face are skipped, the others still count
    assert co.face_score([flat, imgutil.face_like_rgb(160, 96, seed=1)], ref, faces) == pytest.approx(1.0, abs=1e-3)


def _unit(seed: int) -> np.ndarray:
    v = np.random.default_rng(seed).standard_normal(512)
    return (v / np.linalg.norm(v)).astype(np.float32)


def test_identity_is_the_mean_cosine_vs_the_first_keyframe_face():
    e = _unit(1)
    assert co.identity([e, e, None, e]) == pytest.approx(1.0, abs=1e-6)
    assert co.identity([None, e, e]) == pytest.approx(1.0, abs=1e-6)  # first keyframe WITH a face
    assert co.identity([e]) is None and co.identity([None, e]) is None and co.identity([]) is None
    other = _unit(2)
    assert co.identity([e, other]) == pytest.approx(float(np.dot(e, other)), abs=1e-5)


# ------------------------------------------------------------------ verdict
_OK = co.MotionStats(frozen=False, black=False, flicker=0.0, mean_diff=3.0)


@pytest.mark.parametrize("motion, face, want", [
    (_OK, 0.8, "ok"), (_OK, None, "ok"), (_OK, co.FACE_WEAK, "ok"),
    (_OK, 0.44, "weak"), (_OK, co.FACE_FAIL, "weak"), (_OK, 0.29, "retry"),
    (co.MotionStats(True, False, 0.0, 0.1), 0.9, "retry"), (co.MotionStats(False, True, 0.0, 3.0), None, "retry"),
    (co.MotionStats(False, False, 0.2, 3.0), 0.9, "weak"), (co.MotionStats(False, False, 0.1, 3.0), 0.9, "ok"),
])
def test_clip_verdict(motion, face, want):
    assert co.clip_verdict(motion, face) == want


# ------------------------------------------------------------------ score and JSON
def _res(status="ok", face=0.9, flicker=0.0, seam=None, join="cut", tries=1) -> co.SceneResult:
    return co.SceneResult(status=status, tries=tries, face=face, flicker=flicker, frozen=False, black=False,
                          join=join, seam=seam)


def test_story_score_bounds_and_weights():
    assert co.story_score([_res(), _res(seam=0.0), _res(face=None, seam=0.0)]) == 100
    worst = [_res("fallback", face=0.1, flicker=1.0), _res("fallback", face=0.2, flicker=1.0, seam=45.0)]
    assert co.story_score(worst) == 0
    assert co.story_score([]) == 0
    # I = mean(1, 0.5) = .75; P = mean(1, .5) = .75; S = 1 - 15/30 = .5; F = 1 - .1 = .9
    mixed = [_res(face=0.9), _res("weak", face=0.45, flicker=0.2, seam=15.0)]
    assert co.story_score(mixed) == round(100 * (0.4 * 0.75 + 0.3 * 0.75 + 0.2 * 0.5 + 0.1 * 0.9))


def test_coherency_json_shape_matches_the_contract():
    scenes = [_res(face=0.123456), _res("weak", face=None, flicker=0.04444, seam=6.43219, join="dissolve", tries=2),
              _res("fallback", face=0.7, seam=3.0, join="cut", tries=3)]
    doc = co.coherency_json(scenes, 0.7123456, final=True)
    assert set(doc) == {"v", "score", "identity", "weak", "scenes"}
    assert doc["v"] == 1 and isinstance(doc["score"], int) and 0 <= doc["score"] <= 100
    assert doc["identity"] == 0.712 and doc["weak"] == 2
    assert [set(s) for s in doc["scenes"]] == [{"status", "tries", "face", "flicker", "frozen", "black", "join",
                                                "seam"}] * 3
    assert doc["scenes"][0]["face"] == 0.123 and doc["scenes"][0]["seam"] is None
    assert doc["scenes"][1] == {"status": "weak", "tries": 2, "face": None, "flicker": 0.044, "frozen": False,
                                "black": False, "join": "dissolve", "seam": 6.432}
    json.dumps(doc)  # plain Python types only (no numpy scalars)


def test_partial_json_has_no_score():
    doc = co.coherency_json([_res()], None, final=False)
    assert doc["score"] is None and doc["identity"] is None and len(doc["scenes"]) == 1


def test_scene_result_refuses_an_unknown_status():
    with pytest.raises(ValueError):
        _res("great")
