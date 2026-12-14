"""Hostile tester 1: per-image measures and per-method point estimates (FINAL-PLAN §3.1, §3.3, §3.4).

Every expected number is recomputed independently (plain python / numpy written here), never by
calling the function under test a second time.
"""

from __future__ import annotations

import math

import numpy as np
import pytest

from clipcart_bench import metrics as mx
from clipcart_bench.metrics import ImageRow


def u(v):
    a = np.asarray(v, dtype=np.float64)
    return a / np.linalg.norm(a)


def rnd(seed, d=512):
    return u(np.random.default_rng(seed).standard_normal(d))


# ------------------------------------------------------------------ cosine / normalisation edge cases
@pytest.mark.parametrize(
    "bad",
    [np.array([]), np.zeros(8), np.full(8, np.nan), np.array([1.0, np.inf, 0.0]), np.array([1e-13, 0.0, 0.0])],
    ids=["empty", "zero", "nan", "inf", "subnormal-norm"],
)
def test_unit_refuses_degenerate_vectors(bad):
    # §3.1: cosines are computed on normalised embeddings; a degenerate vector must never become a score
    with pytest.raises(ValueError):
        mx.unit(bad)
    with pytest.raises(ValueError):
        mx.cos(bad if bad.size else np.array([]), np.ones(max(1, bad.size)))


def test_cos_shape_mismatch_raises():
    with pytest.raises(ValueError):
        mx.cos(np.ones(512), np.ones(128))


def test_cos_is_scale_invariant_and_matches_independent_formula():
    a, b = rnd(1), rnd(2)
    expected = float(np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b)))
    assert mx.cos(a * 1e6, b * 1e-6) == pytest.approx(expected, abs=1e-12)
    # input shapes (1, 512) and (512,) describe the same vector
    assert mx.cos(a.reshape(1, -1), b) == pytest.approx(expected, abs=1e-12)


def test_cos_is_clamped_for_nearly_parallel_vectors():
    a = rnd(3)
    for k in range(50):
        b = a * (1 + k * 1e-16) + 1e-17
        c = mx.cos(a, b)
        assert -1.0 <= c <= 1.0 and not math.isnan(c)


def test_gallery_is_the_normalised_mean_of_unit_vectors():
    # §3.1: arcface_ref = the normalised mean of the holdouts; holdout magnitudes must not weight it
    hs = [rnd(10), 7.0 * rnd(11), 0.01 * rnd(12)]
    expected = u(np.mean([u(h) for h in hs], axis=0))
    g = mx.gallery(hs)
    np.testing.assert_allclose(g, expected, atol=1e-6)
    assert abs(float(np.linalg.norm(g.astype(np.float64))) - 1.0) < 1e-6


def test_gallery_of_empty_list_raises():
    with pytest.raises(ValueError):
        mx.gallery([])


def test_gallery_of_antipodal_holdouts_raises_instead_of_inventing_a_direction():
    a = rnd(4)
    with pytest.raises(ValueError):
        mx.gallery([a, -a])


# ------------------------------------------------------------------ holdout-average scoring
def test_holdout_centroid_is_the_holdout_mean_never_the_reference():
    ref = rnd(20)
    holds = {"h1": rnd(21), "h2": rnd(22), "h3": rnd(23)}
    c = mx.holdout_centroid(holds, "ref", reference_emb=ref)
    expected = u(np.mean(list(holds.values()), axis=0))
    np.testing.assert_allclose(c, expected, atol=1e-6)
    # the reference has no weight in the centroid at all
    assert abs(mx.cos(c, ref) - mx.cos(expected, ref)) < 1e-6


def test_holdout_centroid_near_copy_boundary():
    # §1.2 / §3.1: a reference that appears among the holdouts raises; dup_cos 0.97 (decide's DUP_COS)
    e0, e1 = np.eye(512)[0], np.eye(512)[1]
    just_above = 0.9705 * e0 + math.sqrt(1 - 0.9705**2) * e1
    just_below = 0.9695 * e0 + math.sqrt(1 - 0.9695**2) * e1
    holds = {"h1": just_above, "h2": np.eye(512)[2], "h3": np.eye(512)[3]}
    with pytest.raises(mx.HoldoutLeak):
        mx.holdout_centroid(holds, "ref", reference_emb=e0)
    holds["h1"] = just_below
    assert mx.holdout_centroid(holds, "ref", reference_emb=e0).shape == (512,)


def test_holdout_centroid_with_no_holdouts_raises():
    with pytest.raises(ValueError):
        mx.holdout_centroid({}, "ref")


# ------------------------------------------------------------------ identity pass at the threshold boundary
@pytest.mark.parametrize(
    ("face", "score", "tau", "expected"),
    [
        (True, 0.35, 0.35, True),  # exactly at tau passes (arcface >= tau)
        (True, math.nextafter(0.35, 0.0), 0.35, False),  # one ulp below fails
        (True, math.inf, 0.35, False),
        (True, -math.inf, 0.35, False),
        (True, math.nan, 0.35, False),
        (False, 1.0, 0.35, False),  # no face counts as a fail
        (False, None, 0.35, False),
        (True, None, 0.35, False),
    ],
)
def test_identity_pass_boundary(face, score, tau, expected):
    assert mx.identity_pass(face, score, tau) is expected


# ------------------------------------------------------------------ pose copy
KPS = np.array([[300, 300], [460, 300], [380, 390], [320, 460], [440, 460]], dtype=np.float64)
P0 = {"yaw": 0.0, "pitch": 0.0, "roll": 0.0}


def test_kps_distance_is_mean_euclid_over_min_side():
    # §3.1: kps_dist = mean_i ||out_i - ref_i|| / min(W, H)
    rng = np.random.default_rng(5)
    out = KPS + rng.normal(0, 7, KPS.shape)
    expected = np.mean([math.hypot(*(out[i] - KPS[i])) for i in range(5)]) / 600.0
    assert mx.kps_distance(out, KPS, (1024, 600)) == pytest.approx(expected, rel=1e-12)
    assert mx.kps_distance(out, KPS, (600, 1024)) == pytest.approx(expected, rel=1e-12)


def test_pose_copy_boundaries_are_inclusive():
    # §3.1: copy means kps_dist <= 0.03 AND max(|dyaw|,|dpitch|,|droll|) <= 10 deg
    size = (1000, 800)  # min side 800 -> 0.03 * 800 = 24 px
    at = KPS + np.array([24.0, 0.0])
    d, copied = mx.pose_copy(at, KPS, {"yaw": 10.0, "pitch": -10.0, "roll": 10.0}, P0, size)
    assert d == pytest.approx(0.03) and copied is True
    d, copied = mx.pose_copy(KPS + np.array([24.01, 0.0]), KPS, P0, P0, size)
    assert copied is False
    _, copied = mx.pose_copy(KPS, KPS, {"yaw": 10.001, "pitch": 0.0, "roll": 0.0}, P0, size)
    assert copied is False


def test_pose_copy_uses_roll_as_well_as_yaw_and_pitch():
    # §3.1 lists |delta roll| in the copy rule
    _, copied = mx.pose_copy(KPS, KPS, {"yaw": 0.0, "pitch": 0.0, "roll": 25.0}, P0, (768, 768))
    assert copied is False


def test_pose_copy_angle_deltas_are_relative_not_absolute():
    # a profile reference (yaw 40) and a profile output (yaw 45) in the same place IS a copy
    _, copied = mx.pose_copy(KPS, KPS, {"yaw": 45.0, "pitch": 5.0, "roll": -3.0},
                             {"yaw": 40.0, "pitch": 0.0, "roll": 0.0}, (768, 768))
    assert copied is True


def test_pose_copy_keypoint_shape_mismatch_raises():
    with pytest.raises(ValueError):
        mx.pose_copy(KPS[:4], KPS, P0, P0, (768, 768))


# ------------------------------------------------------------------ diversity
def test_diversity_matches_independent_mean_pairwise_cosine():
    vs = [rnd(30, 64), rnd(31, 64), rnd(32, 64), 3.0 * rnd(33, 64)]
    pairs = [(i, j) for i in range(4) for j in range(4) if i < j]
    mean_cos = np.mean([np.dot(u(vs[i]), u(vs[j])) for i, j in pairs])
    assert mx.diversity(vs) == pytest.approx(1.0 - mean_cos, abs=1e-12)


def test_diversity_two_vectors_at_60_degrees_is_half():
    a = np.array([1.0, 0.0])
    b = np.array([0.5, math.sqrt(3) / 2])
    assert mx.diversity([a, b]) == pytest.approx(0.5, abs=1e-12)


def test_diversity_refuses_a_nan_embedding():
    with pytest.raises(ValueError):
        mx.diversity([np.ones(4), np.full(4, np.nan)])


def _r(subject, prompt, seed, emb, ok=True, method="instantid"):
    return ImageRow(subject, "synthetic", prompt, "closeup", method, seed, "succeeded" if ok else "failed",
                    clip_emb=emb)


def test_group_diversity_is_mean_over_subject_prompt_groups_and_skips_single_seed_groups():
    # §3.4: diversity across seeds per (subject, prompt, method); null with 1 seed
    e = np.eye(6)
    c60 = np.array([0.5, math.sqrt(3) / 2, 0, 0, 0, 0])
    rows = [
        _r("S01", "p1", 1, e[0]), _r("S01", "p1", 2, e[1]),  # diversity 1.0
        _r("S01", "p2", 1, e[0]), _r("S01", "p2", 2, c60),  # diversity 0.5
        _r("S02", "p1", 1, e[2]),  # single seed: no value
        _r("S02", "p2", 1, e[3]), _r("S02", "p2", 2, e[4], ok=False),  # failed seed: single -> no value
    ]
    assert mx.group_diversity(rows) == pytest.approx((1.0 + 0.5) / 2)
    assert mx.group_diversity([rows[4]]) is None


# ------------------------------------------------------------------ per-method ratios
def row(method="instantid", *, ok=True, face=True, arc=0.5, copy=False, ref=None, other=None, sface_pass=False,
        tau=0.3, subject="S01", prompt="closeup-1", seed=1001, ms=1000):
    return ImageRow(
        subject=subject, pool="synthetic", prompt_id=prompt, category="closeup", method=method, seed=seed,
        status="succeeded" if ok else "failed", face_detected=ok and face,
        arcface=arc if ok and face else None, arcface_ref_score=ref if ok and face else None,
        pose_copy=(copy if ok and face else None),
        identity_pass=mx.identity_pass(ok and face, arc if ok and face else None, tau),
        sface_pass=sface_pass, other_scores=other or {}, run_ms=ms,
    )


def test_pass_rate_at_threshold_boundary_with_all_images_in_denominator():
    tau = 0.3
    m = mx.make_metrics(tau)
    rows = [row(arc=0.3), row(arc=math.nextafter(0.3, 0)), row(face=False), row(ok=False), row(arc=0.9)]
    # passes: 0.3 (at tau) and 0.9 -> 2 of 5 (no-face and failed generations stay in the denominator)
    assert mx.ratio(rows, m["identityPassRate"]) == pytest.approx(2 / 5)


def test_sface_pass_rate_has_all_images_in_denominator():
    m = mx.make_metrics(0.3)
    rows = [row(sface_pass=True), row(face=False), row(ok=False), row()]
    assert mx.ratio(rows, m["sfacePassRate"]) == pytest.approx(1 / 4)


def test_pose_copy_rate_and_no_copy_pass_rate_recomputed():
    m = mx.make_metrics(0.3)
    rows = [row(arc=0.8, copy=True), row(arc=0.8, copy=False), row(arc=0.1, copy=False), row(arc=0.8, copy=True),
            row(face=False), row(ok=False)]
    # pose copy over images with a detected face: 2 of 4
    assert mx.ratio(rows, m["poseCopyRate"]) == pytest.approx(2 / 4)
    # no-copy pass rate: over non-copied images (4: two faces, no-face, failed), passes = 1
    assert mx.ratio(rows, m["identityPassRateNoCopy"]) == pytest.approx(1 / 4)


def test_ref_gap_floor_and_floor_far_recomputed():
    tau = 0.3
    m = mx.make_metrics(tau)
    rows = [
        row(arc=0.6, ref=0.9, other={"S02": 0.3, "S03": 0.1}),  # 0.3 == tau counts as a false match
        row(arc=0.2, ref=0.25, other={"S02": 0.29999, "S03": 0.5}),
        row(face=False, other={"S02": 0.99}),  # no face: not in floor
        row(ok=False),
    ]
    assert mx.ratio(rows, m["refGap"]) == pytest.approx(((0.9 - 0.6) + (0.25 - 0.2)) / 2)
    assert mx.ratio(rows, m["floor"]) == pytest.approx((np.mean([0.3, 0.1]) + np.mean([0.29999, 0.5])) / 2)
    assert mx.ratio(rows, m["floorFar"]) == pytest.approx(2 / 4)


@pytest.mark.parametrize(
    ("rate", "base", "expected"),
    [(0.5, 0.2, False), (0.9, 0.6, False), (0.8, 0.5, False), (0.3, 0.0, False), (0.31, 0.0, True),
     (0.5001, 0.2, True), (1.0, 0.7, False), (1.0, 0.6999, True)],
)
def test_copies_reference_margin_is_strictly_more_than_030_despite_float_noise(rate, base, expected):
    # §3.3: "exceeds prompt_only's by MORE than 0.30" (0.5 - 0.2 == 0.30000000000000004 in floats)
    assert mx.copies_reference(rate, base) is expected


def test_seconds_per_image_matches_numpy_quantiles():
    ms = [1200, 900, 15000, 4400, 3100, 2700, 800, 5100, 2222]
    rows = [row(ms=x) for x in ms] + [row(ok=False, ms=999_999)]
    a = np.asarray(ms) / 1000.0
    s = mx.seconds_per_image(rows)
    assert s["median"] == round(float(np.median(a)), 2)
    assert s["p90"] == round(float(np.quantile(a, 0.9)), 2)


def test_transfer_far_counts_other_subjects_only_and_is_inclusive_at_tau():
    e = np.eye(3)
    a = e[0]
    b = 0.6 * e[0] + 0.8 * e[1]  # cos(a, b) = 0.6
    probes = {"S01": [a, a], "S02": [b]}
    refs = {"S01": a, "S02": b, "S03": e[2]}
    rate, n = mx.transfer_far(probes, refs, 0.6)
    # pairs: S01 probes vs S02,S03 (2x2=4), S02 probe vs S01,S03 (2) = 6; hits: cos 0.6 >= 0.6 three times
    assert n == 6 and rate == pytest.approx(3 / 6)
    assert mx.transfer_far({}, refs, 0.6) == (None, 0)


def test_ceiling_is_plain_mean_over_subjects():
    assert mx.ceiling({"S01": 0.61, "S02": 0.72, "S03": 0.5}) == pytest.approx((0.61 + 0.72 + 0.5) / 3)
