"""Edge cases from the hostile test round (track A, tester 3), kept as regression tests.

Hostile tester 3: pure core (photo_analysis + photo_set). Fakes only, no DB, no network.

Every test cites the plan (try1-planB.md) section it checks.
"""

from __future__ import annotations

import hashlib
import io
import math
import random
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest
from PIL import Image

import fakes
import imgutil
from clipcart_core import photo_analysis as pa
from clipcart_core import photo_set as ps
from clipcart_core.errors import JobError
from clipcart_core.face import Face
from clipcart_core.job import MIN_REF_FACE_SIDE, prepare_reference
from clipcart_core.photo_set import PhotoIn, decide, holdout_target

CHAR = "22222222-2222-4222-8222-222222222222"
T0 = datetime(2026, 12, 1, tzinfo=timezone.utc)


# ------------------------------------------------------------------------- helpers
def unit(v) -> np.ndarray:
    a = np.asarray(v, dtype=np.float64)
    return (a / np.linalg.norm(a)).astype(np.float32)


def rnd(seed: int) -> np.ndarray:
    return unit(np.random.default_rng(seed).standard_normal(512))


def with_cos(base: np.ndarray, c: float, seed: int) -> np.ndarray:
    """A unit vector whose cosine to `base` is exactly c (up to float32 rounding)."""
    b = np.asarray(base, dtype=np.float64)
    r = np.random.default_rng(seed).standard_normal(512)
    r -= (r @ b) * b
    r /= np.linalg.norm(r)
    return (c * b + math.sqrt(max(0.0, 1 - c * c)) * r).astype(np.float32)


def variant(base: np.ndarray, seed: int, noise: float = 0.5) -> np.ndarray:
    r = rnd(50_000 + seed)
    return unit(base.astype(np.float64) + noise * r)


def pid(i: int) -> str:
    return f"00000000-0000-4000-8000-{i:012d}"


def photo(i, emb=None, *, reject=None, role="unassigned", sha=None, minutes=None, pose=None, det=0.85, side=200.0,
          sharp=100.0, id_=None) -> PhotoIn:
    return PhotoIn(id=id_ or pid(i), created_at=T0 + timedelta(minutes=i if minutes is None else minutes),
                   sha256=sha if sha is not None else f"{i:064x}", embedding=emb, quality_reject=reject, role=role,
                   det_score=det, face_short_side=side, sharpness=sharp,
                   face_pose=pose if pose is not None else {"yaw": 0.0, "pitch": 0.0, "roll": 0.0})


def face_at(x1, y1, side, det=0.9, w=None) -> Face:
    w = side if w is None else w
    rel = np.array([[0.3, 0.4], [0.7, 0.4], [0.5, 0.62], [0.35, 0.8], [0.65, 0.8]], dtype=np.float32)
    bbox = np.array([x1, y1, x1 + w, y1 + side], dtype=np.float32)
    kps = np.stack([x1 + rel[:, 0] * w, y1 + rel[:, 1] * side], axis=1).astype(np.float32)
    return Face(bbox=bbox, kps=kps, det_score=float(det))


def scripted(*faces) -> fakes.FakeFaceAnalyzer:
    return fakes.FakeFaceAnalyzer(script=lambda rgb, i: list(faces))


def textured(w=512, h=512, seed=0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w]
    board = (((yy // 4) + (xx // 4)) % 2).astype(np.float64)
    base = 60 + 120 * board + rng.normal(0, 6, size=(h, w))
    rgb = np.stack([base, base * 0.9 + 10, base * 0.8 + 20], axis=2)
    return np.ascontiguousarray(np.clip(rgb, 0, 255).astype(np.uint8))


def png(rgb) -> bytes:
    return imgutil.encode(rgb, "PNG")


def fp(d) -> tuple:
    ref = None if d.arcface_ref is None else tuple(np.round(d.arcface_ref, 6))
    return (tuple(sorted(d.photos.items())), d.reference_photo_id, ref)


# =========================================================================== photo_set
def test_final_quality_formula_single_photo_matches_plan_weights():
    """Plan §1.4: quality = 0.30 frontal + 0.25 sharp + 0.20 size + 0.10 det + 0.15 consistency, each term clamped,
    frontal 1-(|yaw|+.5|pitch|+.5|roll|)/60, sharp s/(4 BLUR_MIN), size (side-64)/192, det (det-0.5)/0.4.
    One photo: centroid = itself, consistency cos 1 -> term 1. Every other term set to exactly 0.5."""
    p = photo(1, rnd(1), pose={"yaw": 30.0, "pitch": 0.0, "roll": 0.0}, sharp=2 * pa.BLUR_MIN, side=160.0, det=0.7)
    d = decide(CHAR, [p])
    want = 0.30 * 0.5 + 0.25 * 0.5 + 0.20 * 0.5 + 0.10 * 0.5 + 0.15 * 1.0
    assert d.photos[p.id].quality == pytest.approx(want, abs=1e-4)


def test_photo_between_t_centroid_and_t_pair_is_accepted_with_small_consistency_term():
    """Plan §1.3: no matching pairs -> the oldest photo wins (core = {oldest}); any photo with cos(centroid) >= 0.28
    is accepted although it is not a neighbour (cos < 0.30). Plan §1.4: its consistency term is (cos-0.28)/(0.8-0.28)."""
    a = rnd(10)
    old = photo(1, a)
    mid = photo(2, with_cos(a, 0.29, 3), pose={"yaw": 0.0, "pitch": 0.0, "roll": 0.0}, sharp=4 * pa.BLUR_MIN,
                side=256.0, det=0.9)
    d = decide(CHAR, [old, mid])
    o = d.photos[mid.id]
    assert o.status == "accepted"
    assert o.consistency == pytest.approx(0.29, abs=2e-4)
    want = 0.30 + 0.25 + 0.20 + 0.10 + 0.15 * (0.29 - 0.28) / (0.8 - 0.28)
    assert o.quality == pytest.approx(want, abs=2e-4)


def test_photo_just_below_t_centroid_is_different_person():
    """Plan §1.3: below T_CENTROID (0.28) and not in the core -> rejected different_person, role unassigned."""
    a = rnd(11)
    d = decide(CHAR, [photo(1, a), photo(2, with_cos(a, 0.27, 4))])
    assert (d.photos[pid(2)].status, d.photos[pid(2)].reject_reason, d.photos[pid(2)].role) == \
        ("rejected", "different_person", "unassigned")
    assert d.photos[pid(1)].status == "accepted"


@pytest.mark.parametrize(("c", "neighbour"), [(0.3005, True), (0.2995, False)])
def test_t_pair_boundary_decides_the_anchor(c, neighbour):
    """Plan §1.3: neighbours are pairs with cos >= T_PAIR = 0.30. Photo 1 is near 2 and 3 (0.9),
    photo 4 is near photo 1 only at cos c. If c >= 0.30, 1 has the most neighbours (3) and is the anchor,
    so 4 is in the core and accepted even though cos(4, centroid) is low."""
    a = rnd(20)
    p2, p3 = with_cos(a, 0.9, 21), with_cos(a, 0.9, 22)
    p4 = with_cos(a, c, 23)
    # p4 must stay far from 2 and 3 for the test to mean something
    assert float(unit(p4) @ unit(p2)) < 0.30 and float(unit(p4) @ unit(p3)) < 0.30
    d = decide(CHAR, [photo(2, p2), photo(1, a), photo(3, p3), photo(4, p4)])
    cons = d.photos[pid(4)].consistency
    core = [a, p2, p3] + ([p4] if neighbour else [])
    cen = np.mean([unit(x).astype(np.float64) for x in core], axis=0)
    cen /= np.linalg.norm(cen)
    # the centroid is the normalized mean of the core (anchor + neighbours): 4 is in it iff cos(1,4) >= T_PAIR
    assert cons == pytest.approx(float(unit(p4).astype(np.float64) @ cen), abs=2e-4)
    if neighbour:
        assert d.photos[pid(4)].status == "accepted"


def test_duplicate_by_sha_keeps_the_older_even_when_the_newer_is_better():
    """Plan §1.2: same sha256 -> duplicate, 'the older photo stays' (not the better one)."""
    a = rnd(30)
    old = photo(1, a, sha="ab" * 32, det=0.55, side=70.0, sharp=pa.BLUR_MIN)
    new = photo(2, with_cos(a, 0.5, 31), sha="ab" * 32, det=0.95, side=400.0, sharp=500.0)
    d = decide(CHAR, [new, old])
    assert d.photos[old.id].status == "accepted"
    assert (d.photos[new.id].status, d.photos[new.id].reject_reason) == ("rejected", "duplicate")


@pytest.mark.parametrize(("c", "dup"), [(0.9705, True), (0.9695, False)])
def test_duplicate_cosine_boundary(c, dup):
    """Plan §1.2: embedding cosine >= 0.97 to an older candidate -> duplicate."""
    a = rnd(40)
    d = decide(CHAR, [photo(1, a), photo(2, with_cos(a, c, 41))])
    assert (d.photos[pid(2)].reject_reason == "duplicate") is dup
    assert d.photos[pid(1)].status == "accepted"


def test_duplicate_with_equal_created_at_keeps_the_smaller_id_in_any_order():
    """Plan §1 'pure and order-independent' + §1.2 'the older photo stays' with ties broken by (created_at, id)."""
    a = rnd(50)
    x = photo(1, a, sha="cd" * 32, minutes=5, id_="00000000-0000-4000-8000-00000000000b")
    y = photo(2, a.copy(), sha="cd" * 32, minutes=5, id_="00000000-0000-4000-8000-00000000000a")
    for order in ([x, y], [y, x]):
        d = decide(CHAR, order)
        assert d.photos[y.id].status == "accepted" and d.photos[x.id].reject_reason == "duplicate"


def test_holdouts_fill_by_sha256_of_characterid_colon_photoid():
    """Plan A6: new holdouts are filled by sha256(characterId + ':' + photoId) ascending (computed independently)."""
    base = rnd(60)
    photos_ = [photo(i, variant(base, i, 0.3)) for i in range(1, 13)]  # 12 accepted -> target 3
    d = decide(CHAR, photos_)
    assert len(d.accepted) == 12
    want = sorted((p.id for p in photos_), key=lambda x: hashlib.sha256(f"{CHAR}:{x}".encode()).hexdigest())[:3]
    assert sorted(i for i, o in d.photos.items() if o.role == "holdout") == sorted(want)


@pytest.mark.parametrize("n", [0, 1, 3, 4, 7, 8, 11, 12, 19, 20, 21, 24, 40])
def test_holdout_target_formula(n):
    """Plan A6: target = min(5, n_accepted // 4)."""
    assert holdout_target(n) == min(5, n // 4)


def test_shrinking_target_keeps_existing_holdouts_in_hash_order():
    """Plan A6: 'Existing holdouts are kept, in hash order, up to the target.' 8 accepted with 2 stored holdouts
    (chosen as the 2 LARGEST hashes, so not what a fresh fill would pick); one train photo removed -> 7 accepted,
    target 1: the kept holdout is the stored holdout with the smaller hash."""
    base = rnd(70)
    photos_ = [photo(i, variant(base, i, 0.3)) for i in range(1, 9)]
    by_hash = sorted(photos_, key=lambda p: hashlib.sha256(f"{CHAR}:{p.id}".encode()).hexdigest())
    h_small, h_big = by_hash[-2], by_hash[-1]
    stored = [PhotoIn(**{**p.__dict__, "role": "holdout" if p in (h_small, h_big) else "train"}) for p in photos_]
    d8 = decide(CHAR, stored)
    assert {i for i, o in d8.photos.items() if o.role == "holdout"} == {h_small.id, h_big.id}
    drop = next(p for p in stored if p.role == "train")
    d7 = decide(CHAR, [p for p in stored if p is not drop])
    assert {i for i, o in d7.photos.items() if o.role == "holdout"} == {h_small.id}
    assert d7.photos[h_big.id].role == "train"


def test_arcface_ref_is_normalized_mean_of_holdouts_only():
    """Plan §1.6: arcface_ref = normalize(mean of holdout embeddings) when there are holdouts."""
    base = rnd(80)
    photos_ = [photo(i, variant(base, i, 0.4)) for i in range(1, 9)]
    d = decide(CHAR, photos_)
    hold = [p for p in photos_ if d.photos[p.id].role == "holdout"]
    assert len(hold) == 2
    m = np.mean([unit(p.embedding).astype(np.float64) for p in hold], axis=0)
    want = m / np.linalg.norm(m)
    assert np.allclose(d.arcface_ref.astype(np.float64), want, atol=1e-5)
    assert float(np.linalg.norm(d.arcface_ref.astype(np.float64))) == pytest.approx(1.0, abs=1e-6)


def test_arcface_ref_without_holdouts_is_mean_of_all_accepted_not_of_rejected():
    """Plan §1.6: no holdouts -> normalized mean of ALL ACCEPTED embeddings (a different_person must not leak in)."""
    a = rnd(90)
    acc = [photo(1, a), photo(2, with_cos(a, 0.8, 91)), photo(3, with_cos(a, 0.8, 92))]
    other = photo(4, rnd(93))
    d = decide(CHAR, acc + [other])
    assert d.photos[other.id].reject_reason == "different_person"
    m = np.mean([unit(p.embedding).astype(np.float64) for p in acc], axis=0)
    assert np.allclose(d.arcface_ref.astype(np.float64), m / np.linalg.norm(m), atol=1e-5)


def test_reference_tie_on_quality_and_time_breaks_by_id():
    """Plan A7: ORDER BY quality DESC NULLS LAST, created_at, id. Same facts and same created_at -> smallest id."""
    ids = ["00000000-0000-4000-8000-0000000000ff", "00000000-0000-4000-8000-00000000000f",
           "00000000-0000-4000-8000-0000000000f0"]
    # symmetric simplex: every pair has cos 0.9, so every photo has the same consistency and the same quality
    q, _ = np.linalg.qr(np.random.default_rng(100).standard_normal((512, 4)))
    a, rs = q[:, 0], q[:, 1:]
    embs = [(math.sqrt(0.9) * a + math.sqrt(0.1) * rs[:, k]).astype(np.float32) for k in range(3)]
    ps_ = [photo(i, embs[i], minutes=3, id_=x) for i, x in enumerate(ids)]
    d = decide(CHAR, ps_)
    qs = {d.photos[x].quality for x in ids}
    assert len(qs) == 1, f"expected a quality tie, got {qs}"
    assert d.reference_photo_id == min(ids)
    # same rule with distinct created_at: the oldest wins even with the largest id
    ps2 = [photo(i, embs[i], minutes=10 - i, id_=x) for i, x in enumerate(ids)]
    assert decide(CHAR, ps2).reference_photo_id == ids[2]


def test_rejected_photo_with_higher_quality_is_never_the_reference():
    """Plan A7: only status accepted AND role <> holdout photos can be the reference."""
    a = rnd(110)
    good = photo(1, a, det=0.55, side=70.0, sharp=pa.BLUR_MIN)
    near = photo(2, with_cos(a, 0.8, 111), det=0.56, side=70.0, sharp=pa.BLUR_MIN)
    stranger = photo(3, rnd(112), det=0.99, side=500.0, sharp=999.0)
    d = decide(CHAR, [good, near, stranger])
    assert d.photos[stranger.id].reject_reason == "different_person"
    assert d.photos[stranger.id].quality is not None and d.photos[stranger.id].quality > d.photos[good.id].quality
    assert d.reference_photo_id in (good.id, near.id)


def test_all_quality_rejects_gives_no_ref_and_counts_by_reason():
    """Plan §1.6: arcface_ref NULL when 0 accepted; §3.5 result {accepted, rejected, byReason, holdout, referencePhotoId}."""
    ps_ = [photo(1, reject="no_face"), photo(2, reject="no_face"), photo(3, reject="too_blurry"),
           photo(4, reject="unreadable")]
    d = decide(CHAR, ps_)
    assert d.arcface_ref is None and d.reference_photo_id is None
    s = d.summary()
    assert s == {"accepted": 0, "rejected": 4, "byReason": {"no_face": 2, "too_blurry": 1, "unreadable": 1},
                 "holdout": 0, "referencePhotoId": None}
    assert all(o.role == "unassigned" for o in d.photos.values())


def test_decide_is_a_fixed_point_when_roles_are_fed_back():
    """Plan A4/A6: finalize-only re-runs (delete / re-analyze with no new facts) re-decide from stored facts; with the
    stored roles fed back the verdict must not change (no reshuffle on every finalize). 150 random sets."""
    rng = random.Random(3)
    for _ in range(150):
        people = [rnd(rng.randrange(10**6)) for _ in range(rng.choice([1, 2, 3]))]
        ps_ = []
        for i in range(rng.randrange(1, 22)):
            if rng.random() < 0.1:
                ps_.append(photo(i, reject="no_face"))
                continue
            who = people[0] if rng.random() < 0.7 else rng.choice(people)
            ps_.append(photo(i, variant(who, rng.randrange(10**6), rng.uniform(0.2, 1.0)), minutes=rng.randrange(4),
                             det=rng.uniform(0.5, 0.95), side=rng.uniform(64, 300), sharp=rng.uniform(30, 300)))
        d1 = decide(CHAR, ps_)
        fed = [PhotoIn(**{**p.__dict__, "role": d1.photos[p.id].role}) for p in ps_]
        d2 = decide(CHAR, fed)
        assert fp(d2) == fp(d1)


def test_adding_one_photo_keeps_a_holdout_that_stays_accepted():
    """Plan §1 invariants: 'Adding a photo never demotes an existing holdout unless the target shrinks.'
    Set: 4 photos of A (tight cluster) + 4 photos of B. A wins the anchor tie-break (higher mean cosine), so
    4 A accepted, target 1, one A photo is the holdout. Adding ONE more B photo (target stays 1 since 5//4 = 1)."""
    a, b = rnd(120), rnd(121)
    ps_ = [photo(i, variant(a, i, 0.3)) for i in range(1, 5)] + [photo(i, variant(b, i, 0.6)) for i in range(5, 9)]
    d1 = decide(CHAR, ps_)
    assert sorted(d1.accepted) == [pid(i) for i in range(1, 5)]
    hold1 = [i for i, o in d1.photos.items() if o.role == "holdout"]
    assert len(hold1) == 1
    stored = [PhotoIn(**{**p.__dict__, "role": d1.photos[p.id].role}) for p in ps_]
    d2 = decide(CHAR, stored + [photo(9, variant(b, 9, 0.6))])
    t1, t2 = holdout_target(len(d1.accepted)), holdout_target(len(d2.accepted))
    assert t2 >= t1  # the target did not shrink
    # The fifth B photo moves the majority anchor to B, so every A photo (the holdout too) becomes
    # different_person. The invariant only covers photos that stay accepted (A6 stickiness).
    after = d2.photos[hold1[0]]
    if after.status == "accepted":
        assert after.role == "holdout", f"holdout {hold1[0]} demoted after adding one photo (target {t1}->{t2})"
    else:
        assert after.reject_reason == "different_person"


def test_order_independence_with_holdout_roles_and_ties():
    """Plan §1: 'The output does not depend on input order' (with stored roles, sha dups and equal timestamps)."""
    a = rnd(130)
    ps_ = [photo(i, variant(a, i, 0.4), minutes=i // 3, role="holdout" if i in (2, 7, 9) else "train")
           for i in range(12)]
    ps_.append(photo(12, ps_[0].embedding.copy(), sha=ps_[0].sha256, minutes=0))
    ps_.append(photo(13, reject="multiple_faces", minutes=0))
    want = fp(decide(CHAR, ps_))
    rng = random.Random(5)
    for _ in range(30):
        s = ps_[:]
        rng.shuffle(s)
        assert fp(decide(CHAR, s)) == want


def test_unknown_stored_quality_reject_is_mapped_into_the_enum():
    """Plan A8: reject reasons are one of the 7 snake_case values (DB CHECK). A stale/unknown stored qualityReject
    (e.g. an old UPPER value) must never come out of decide verbatim."""
    d = decide(CHAR, [photo(1, reject="NO_FACE"), photo(2, reject="weird")])
    for o in d.photos.values():
        assert o.reject_reason in pa.REJECT_REASONS


# =========================================================================== photo_analysis
def test_second_face_at_exactly_quarter_area_is_multiple_faces():
    """Plan §1.3: multiple_faces = 2+ faces with area >= 0.25 x the largest face's area."""
    f = pa.analyze_photo(png(textured()), scripted(face_at(50, 50, 200), face_at(300, 300, 100)))
    assert f.quality_reject == "multiple_faces" and f.face_count == 2


def test_second_face_just_under_quarter_area_is_ignored_and_face_count_is_raw():
    """Plan §1.3: small background faces are ignored; face_count stores the raw count."""
    f = pa.analyze_photo(png(textured()),
                         scripted(face_at(50, 50, 200), face_at(300, 300, 99), face_at(400, 20, 40), face_at(10, 400, 30)))
    assert f.quality_reject is None and f.face_count == 4 and f.embedding is not None


@pytest.mark.parametrize(("side", "reason"), [(MIN_REF_FACE_SIDE, None), (MIN_REF_FACE_SIDE - 0.5, "face_too_small")])
def test_face_size_boundary_matches_prepare_reference(side, reason):
    """Plan §1.4 + A5: face_too_small iff short side < MIN_REF_FACE_SIDE (64, imported from job.py); an accepted
    photo must pass prepare_reference with the same analyzer."""
    faces = scripted(face_at(150, 150, side, w=side + 40))
    f = pa.analyze_photo(png(textured()), faces)
    assert f.quality_reject == reason
    if reason is None:
        prepare_reference(png(textured()), faces)  # must not raise
    else:
        with pytest.raises(JobError):
            prepare_reference(png(textured()), faces)


def test_a5_property_accepted_implies_prepare_reference_ok_on_random_faces():
    """Plan A5 invariant on 300 random scripted detections (det scores, sizes, extra faces)."""
    rng = random.Random(11)
    data = png(textured(640, 640, seed=1))
    for _ in range(300):
        faces = []
        for _k in range(rng.choice([1, 1, 1, 2, 3])):
            side = rng.uniform(20, 300)
            faces.append(face_at(rng.uniform(0, 300), rng.uniform(0, 300), side, det=rng.uniform(0.3, 0.99)))
        an = scripted(*faces)
        f = pa.analyze_photo(data, an)
        if f.quality_reject is None:
            prepare_reference(data, an)


def test_sha256_is_of_the_original_bytes_and_bbox_in_original_pixels_after_exif_rotation():
    """Plan §1 stored facts: sha256 of the original bytes; face_bbox in original-image pixels (working px / scale);
    width/height after the EXIF transpose (rotated phone photo larger than the 1536 working size)."""
    portrait = textured(2000, 3000, seed=3)  # what the user sees: 2000 wide x 3000 tall
    stored = Image.fromarray(portrait).transpose(Image.Transpose.ROTATE_90)  # camera wrote 3000x2000
    exif = Image.Exif()
    exif[0x0112] = 6
    buf = io.BytesIO()
    stored.save(buf, format="JPEG", quality=85, exif=exif.tobytes())
    data = buf.getvalue()

    def upright(rgb, i):
        h, w = rgb.shape[:2]
        return [face_at(100, 200, 400)] if h > w else []

    f = pa.analyze_photo(data, fakes.FakeFaceAnalyzer(script=upright))
    assert f.sha256 == hashlib.sha256(data).hexdigest()
    assert (f.width, f.height) == (2000, 3000)
    assert f.quality_reject is None
    scale = 1536 / 3000
    assert f.face_bbox["x"] == pytest.approx(100 / scale, abs=0.2)
    assert f.face_bbox["y"] == pytest.approx(200 / scale, abs=0.2)
    assert f.face_bbox["w"] == pytest.approx(400 / scale, abs=0.2)
    assert f.face_short_side == pytest.approx(400)


def _gif() -> bytes:
    return imgutil.encode(Image.fromarray(textured()), "GIF")


def _animated_webp() -> bytes:
    frames = [Image.fromarray(textured(seed=i)) for i in range(2)]
    buf = io.BytesIO()
    frames[0].save(buf, format="WEBP", save_all=True, append_images=frames[1:], duration=100)
    return buf.getvalue()


@pytest.mark.parametrize("make", [
    lambda: b"",
    lambda: b"\x89PNG\r\n\x1a\n" + b"\x00" * 50,
    lambda: png(textured())[:4000],  # truncated
    _gif,
    _animated_webp,
    lambda: b"\xff" * (5 * 1024 * 1024 + 1),  # oversize
    lambda: imgutil.huge_png_header_only(9000, 9000),  # bomb header
], ids=["empty", "png-magic-junk", "truncated", "gif", "animated-webp", "oversize", "bomb"])
def test_hostile_files_are_unreadable_and_never_raise(make):
    """Plan §1.1 + §5 (garbage, empty, truncated, oversize, GIF): unreadable, never an exception, no faces looked for."""
    an = fakes.FakeFaceAnalyzer()
    f = pa.analyze_photo(make(), an)
    assert f.quality_reject == "unreadable" and f.embedding is None and an.detect_calls == 0
    assert f.analysis_json()["qualityReject"] == "unreadable" and f.analysis_json()["v"] == pa.ANALYZER_VERSION


def test_short_side_under_min_side_is_too_small_and_never_raises():
    """A readable image under MIN_SIDE on its short side: `too_small` (its own reason, shown as "Photo too small"),
    no faces looked for. Oversize dimensions stay `unreadable`."""
    an = fakes.FakeFaceAnalyzer()
    f = pa.analyze_photo(png(textured(255, 600)), an)
    assert f.quality_reject == "too_small" and f.embedding is None and an.detect_calls == 0
    assert f.analysis_json()["qualityReject"] == "too_small"
    assert pa.analyze_photo(imgutil.huge_png_header_only(9000, 100), an).quality_reject == "unreadable"


def test_bytearray_input_is_analysed_like_bytes():
    """analyze_photo(data: bytes) - the generator's load_reference accepts bytes/bytearray; same result either way."""
    data = png(textured())
    a = pa.analyze_photo(data, scripted(face_at(150, 150, 200)))
    b = pa.analyze_photo(bytearray(data), scripted(face_at(150, 150, 200)))
    assert (a.sha256, a.quality_reject, a.face_bbox) == (b.sha256, b.quality_reject, b.face_bbox)


@pytest.mark.parametrize("roll", [-60, -45, -15, 15, 45, 60])
def test_pose_yaw_and_pitch_survive_any_roll(roll):
    """Plan §1 face_pose: roll is the eye-line angle; yaw/pitch are computed AFTER de-rolling, so rotating a turned
    face in the image plane changes only roll."""
    rel = np.array([[0.3, 0.4], [0.7, 0.4], [0.58, 0.66], [0.35, 0.8], [0.65, 0.8]])
    k = 100 + rel * 200
    base = pa.face_pose(k)
    c, s = math.cos(math.radians(roll)), math.sin(math.radians(roll))
    mid = (k[0] + k[1]) / 2
    rk = (k - mid) @ np.array([[c, -s], [s, c]]).T + mid
    p = pa.face_pose(rk)
    assert p["roll"] == pytest.approx(roll, abs=0.2)
    assert p["yaw"] == pytest.approx(base["yaw"], abs=0.3) and p["pitch"] == pytest.approx(base["pitch"], abs=0.3)


def test_extreme_pose_never_rejects():
    """Plan §1 face_pose: 'documented as rough and never used to reject'."""
    rel = [[0.3, 0.4], [0.7, 0.4], [0.99, 0.95], [0.35, 0.8], [0.65, 0.8]]
    f = pa.analyze_photo(png(textured()), scripted(Face(
        bbox=np.array([100, 100, 300, 300], dtype=np.float32),
        kps=(100 + np.array(rel, dtype=np.float32) * 200), det_score=0.9)))
    assert f.quality_reject is None and abs(f.face_pose["yaw"]) > 60


@pytest.mark.parametrize("kw", [
    {"pose": {"yaw": 400.0, "pitch": -400.0, "roll": 999.0}, "sharp": 1e9, "side": 1e6, "det": 5.0},
    {"pose": None, "sharp": None, "side": None, "det": None},
    {"pose": {"yaw": 0.0, "pitch": 0.0, "roll": 0.0}, "sharp": -5.0, "side": 0.0, "det": 0.0},
])
def test_quality_terms_are_clamped_to_unit_interval(kw):
    """Plan §1.4: each term is clamped to [0,1], so prelim and final quality are within 0..1."""
    terms = pa.quality_terms(**kw)
    assert all(0.0 <= v <= 1.0 for v in terms.values())
    assert 0.0 <= pa.prelim_quality(terms) <= 1.0


def test_analysis_is_stateless_across_calls():
    """No state leaks between photos: analysing B after A gives exactly what a fresh analyzer gives for B."""
    a_data, b_data = imgutil.face_png(512, 512, seed=1), imgutil.face_png(600, 520, seed=9)
    shared = fakes.FakeFaceAnalyzer()
    pa.analyze_photo(a_data, shared)
    fb_shared = pa.analyze_photo(b_data, shared)
    fb_fresh = pa.analyze_photo(b_data, fakes.FakeFaceAnalyzer())
    assert fb_shared == fb_fresh
    assert np.array_equal(fb_shared.embedding, fb_fresh.embedding)


def test_blurry_photo_keeps_sharpness_fact_and_computes_no_embedding():
    """Plan §1.5 + A4: too_blurry is a fact (sharpness stored); the checks stop at the first failure (no embedding)."""
    from PIL import ImageFilter

    blurred = np.asarray(Image.fromarray(textured()).filter(ImageFilter.GaussianBlur(5)))
    an = scripted(face_at(150, 150, 200))
    f = pa.analyze_photo(png(blurred), an)
    assert f.quality_reject == "too_blurry" and f.sharpness is not None and f.sharpness < pa.BLUR_MIN
    assert f.embedding is None and f.analysis_json()["sharpness"] == round(f.sharpness, 1)
    assert not any(k == "score" for k, _ in an.received)
