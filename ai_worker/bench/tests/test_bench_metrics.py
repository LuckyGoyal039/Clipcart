"""Per-image measures and per-method numbers (pure numpy)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from clipcart_bench import metrics as mx
from clipcart_bench.metrics import ImageRow
from clipcart_core.geometry import map_kps_to_canvas
from clipcart_core.photo_set import PhotoIn, decide


def unit(v):
    a = np.asarray(v, dtype=np.float64)
    return (a / np.linalg.norm(a)).astype(np.float32)


def ident(seed):
    return unit(np.random.default_rng(seed).standard_normal(512))


def variant(base, seed, noise=0.5):
    return unit(base + noise * unit(np.random.default_rng(10_000 + seed).standard_normal(512)))


# ------------------------------------------------------------------ cosine and gallery
def test_cosine_is_scale_free_and_clamped():
    a, b = ident(1), ident(2)
    assert mx.cos(a, 3 * a) == pytest.approx(1.0)
    assert mx.cos(a, -a) == pytest.approx(-1.0)
    assert -1.0 <= mx.cos(a, b) <= 1.0
    with pytest.raises(ValueError):
        mx.cos(np.zeros(512), a)
    with pytest.raises(ValueError):
        mx.cos(a, np.full(512, np.nan))


def test_gallery_is_exactly_decides_arcface_ref():
    base = ident(7)
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    photos = [
        PhotoIn(id=f"p{i:02d}", created_at=t0 + timedelta(minutes=i), sha256=f"{i:064x}", embedding=variant(base, i),
                det_score=0.9, face_short_side=200.0, sharpness=100.0, face_pose={"yaw": 0.0, "pitch": 0.0, "roll": 0.0})
        for i in range(14)
    ]
    d = decide("S01", photos)
    hold = [p for p in photos if d.photos[p.id].role == "holdout"]
    assert len(hold) == 3
    g = mx.gallery([p.embedding for p in hold])
    np.testing.assert_allclose(g, d.arcface_ref, atol=1e-6)


def test_holdout_centroid_uses_holdouts_and_refuses_the_reference():
    base = ident(3)
    holds = {f"h{i}": variant(base, i) for i in range(3)}
    c = mx.holdout_centroid(holds, "ref")
    np.testing.assert_allclose(c, mx.gallery(list(holds.values())), atol=1e-7)
    with pytest.raises(mx.HoldoutLeak):
        mx.holdout_centroid({**holds, "ref": variant(base, 9)}, "ref")
    # the same render saved under another id is caught by its embedding
    with pytest.raises(mx.HoldoutLeak, match="near-copy"):
        mx.holdout_centroid(holds, "ref", reference_emb=holds["h1"])
    assert mx.holdout_centroid(holds, "ref", reference_emb=variant(base, 99)).shape == (512,)


# ------------------------------------------------------------------ identity pass
def test_identity_pass_no_face_is_a_fail_and_tau_is_inclusive():
    assert mx.identity_pass(True, 0.40, 0.40) is True
    assert mx.identity_pass(True, 0.3999, 0.40) is False
    assert mx.identity_pass(False, 0.99, 0.40) is False
    assert mx.identity_pass(True, None, 0.40) is False
    assert mx.identity_pass(True, float("nan"), 0.40) is False


# ------------------------------------------------------------------ pose copy
KPS = np.array([[300, 300], [460, 300], [380, 390], [320, 460], [440, 460]], dtype=np.float64)
POSE0 = {"yaw": 0.0, "pitch": 0.0, "roll": 0.0}


def test_pose_copy_exact_copy_shift_and_rotation():
    size = (768, 768)
    d, copied = mx.pose_copy(KPS, KPS, POSE0, POSE0, size)
    assert d == 0.0 and copied
    # a 5 % shift of the whole face is not a copy
    shifted = KPS + np.array([0.05 * 768, 0.0])
    d, copied = mx.pose_copy(shifted, KPS, POSE0, POSE0, size)
    assert d == pytest.approx(0.05) and not copied
    # same place but the head turned 15 degrees is not a copy
    d, copied = mx.pose_copy(KPS, KPS, {"yaw": 15.0, "pitch": 0.0, "roll": 0.0}, POSE0, size)
    assert not copied
    # inside both limits is a copy
    d, copied = mx.pose_copy(KPS + 10, KPS, {"yaw": 9.0, "pitch": -5.0, "roll": 3.0}, POSE0, size)
    assert copied and d <= mx.POSE_COPY_KPS


def test_pose_copy_compares_against_the_canvas_keypoints_instantid_received():
    # reference 512x384, canvas 768x768: the kps InstantID drew are contain-fitted, not raw
    ref_kps = KPS * 0.5
    canvas = map_kps_to_canvas(ref_kps, (512, 384), (768, 768))
    d_raw, _ = mx.pose_copy(canvas, ref_kps, POSE0, POSE0, (768, 768))
    d_canvas, copied = mx.pose_copy(canvas, canvas, POSE0, POSE0, (768, 768))
    assert d_canvas == 0.0 and copied
    assert d_raw > mx.POSE_COPY_KPS  # comparing raw kps would wrongly call a copy "not a copy"


# ------------------------------------------------------------------ diversity
def test_diversity_identical_is_0_orthogonal_is_1_single_is_none():
    e = np.eye(4)
    assert mx.diversity([e[0], e[0], e[0]]) == pytest.approx(0.0)
    assert mx.diversity([e[0], e[1], e[2]]) == pytest.approx(1.0)
    assert mx.diversity([e[0]]) is None


# ------------------------------------------------------------------ per-method numbers
def row(method="instantid", *, ok=True, face=True, arc=0.5, pas=None, copy=False, ref=None, other=None, **kw):
    tau = 0.3
    return ImageRow(
        subject=kw.get("subject", "S01"), pool="synthetic", prompt_id=kw.get("prompt", "closeup-1"), category="closeup",
        method=method, seed=kw.get("seed", 1001), status="succeeded" if ok else "failed",
        face_detected=ok and face, arcface=arc if (ok and face) else None,
        arcface_ref_score=ref if ok and face else None, sface=None, clip=kw.get("clip"),
        pose_copy=(copy if ok and face else None), identity_pass=(pas if pas is not None else bool(ok and face and arc >= tau)),
        other_scores=other or {}, run_ms=kw.get("ms", 1000),
    )


def test_pass_rate_counts_no_face_and_failures_in_the_denominator():
    m = mx.make_metrics(0.3)
    rows = [row(arc=0.6), row(face=False), row(ok=False), row(arc=0.1)]
    assert mx.ratio(rows, m["identityPassRate"]) == pytest.approx(1 / 4)
    assert mx.ratio(rows, m["arcfaceMean"]) == pytest.approx((0.6 + 0.1) / 2)  # detected faces only
    assert mx.ratio(rows, m["faceDetectRate"]) == pytest.approx(2 / 3)  # succeeded images
    assert mx.ratio(rows, m["failureRate"]) == pytest.approx(1 / 4)


def test_no_copy_pass_rate_drops_only_copied_images():
    m = mx.make_metrics(0.3)
    rows = [row(arc=0.6, copy=True), row(arc=0.6, copy=True), row(arc=0.1), row(face=False)]
    assert mx.ratio(rows, m["identityPassRate"]) == pytest.approx(0.5)
    assert mx.ratio(rows, m["identityPassRateNoCopy"]) == pytest.approx(0.0)
    assert mx.ratio(rows, m["poseCopyRate"]) == pytest.approx(2 / 3)


def test_floor_ref_gap_and_lift():
    m = mx.make_metrics(0.3)
    rows = [row(arc=0.6, ref=0.8, other={"S02": 0.1, "S03": 0.5}), row(arc=0.4, ref=0.5, other={"S02": 0.0, "S03": 0.2})]
    assert mx.ratio(rows, m["floor"]) == pytest.approx((0.3 + 0.1) / 2)
    assert mx.ratio(rows, m["floorFar"]) == pytest.approx(1 / 4)
    assert mx.ratio(rows, m["refGap"]) == pytest.approx(((0.8 - 0.6) + (0.5 - 0.4)) / 2)


def test_copies_reference_threshold_is_strictly_above_030():
    assert mx.copies_reference(0.71, 0.40) is True
    assert mx.copies_reference(0.70, 0.40) is False
    assert mx.copies_reference(None, 0.4) is False


def test_ceiling_and_transfer_far():
    assert mx.ceiling({"S01": 0.6, "S02": 0.8}) == pytest.approx(0.7)
    assert mx.ceiling({}) is None
    a, b = ident(1), ident(2)
    rate, n = mx.transfer_far({"S01": [a, a], "S02": [b]}, {"S01": a, "S02": b}, 0.5)
    assert n == 3 and rate == 0.0
    rate, n = mx.transfer_far({"S01": [a]}, {"S01": a, "S02": a}, 0.5)
    assert rate == 1.0 and n == 1


def test_seconds_per_image_excludes_failures():
    rows = [row(ms=1000), row(ms=2000), row(ms=3000), row(ok=False, ms=99_000)]
    s = mx.seconds_per_image(rows)
    assert s["median"] == 2.0 and s["p90"] == pytest.approx(2.8)
    assert mx.seconds_per_image([]) == {"median": None, "p90": None}


def test_group_diversity_is_none_with_one_seed():
    e = np.eye(8)
    one = [ImageRow("S01", "synthetic", "p", "c", "m", 1, "succeeded", clip_emb=e[0])]
    assert mx.group_diversity(one) is None
    two = one + [ImageRow("S01", "synthetic", "p", "c", "m", 2, "succeeded", clip_emb=e[1])]
    assert mx.group_diversity(two) == pytest.approx(1.0)
