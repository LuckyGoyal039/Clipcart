"""photo_set.decide: the whole character set from stored facts (pure; free)."""

from __future__ import annotations

import random
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from clipcart_core import photo_set as ps
from clipcart_core.photo_set import PhotoIn, decide, holdout_target
from clipcart_core.scoring import cosine

CHAR = "11111111-1111-4111-8111-111111111111"
T0 = datetime(2026, 12, 1, tzinfo=timezone.utc)


def unit(v) -> np.ndarray:
    a = np.asarray(v, dtype=np.float64)
    return (a / np.linalg.norm(a)).astype(np.float32)


def identity(seed: int) -> np.ndarray:
    return unit(np.random.default_rng(seed).standard_normal(512))


def variant(base: np.ndarray, seed: int, noise: float = 0.5) -> np.ndarray:
    """Same person, another photo: cos to another variant ~0.8."""
    r = unit(np.random.default_rng(10_000 + seed).standard_normal(512))
    return unit(base.astype(np.float64) + noise * r)


def photo(i: int, emb=None, *, reject=None, role="unassigned", sha=None, minutes=None, **kw) -> PhotoIn:
    return PhotoIn(
        id=f"00000000-0000-4000-8000-{i:012d}",
        created_at=T0 + timedelta(minutes=i if minutes is None else minutes),
        sha256=sha if sha is not None else f"{i:064x}",
        embedding=emb,
        quality_reject=reject,
        role=role,
        det_score=kw.get("det", 0.85),
        face_short_side=kw.get("side", 200.0),
        sharpness=kw.get("sharp", 100.0),
        face_pose=kw.get("pose", {"yaw": 0.0, "pitch": 0.0, "roll": 0.0}),
    )


A, B = identity(1), identity(2)


def status(d, p: PhotoIn) -> tuple[str, str | None]:
    o = d.photos[p.id]
    return (o.status, o.reject_reason)


# ------------------------------------------------------------------- consistency
def test_four_a_one_b_rejects_b_as_different_person():
    ps_ = [photo(i, variant(A, i)) for i in range(4)] + [photo(4, variant(B, 4))]
    d = decide(CHAR, ps_)
    assert [status(d, p) for p in ps_[:4]] == [("accepted", None)] * 4
    assert status(d, ps_[4]) == ("rejected", "different_person")
    assert d.photos[ps_[4].id].role == "unassigned" and d.photos[ps_[4].id].consistency < ps.T_CENTROID


def test_b_first_is_still_the_minority():
    ps_ = [photo(0, variant(B, 0))] + [photo(i, variant(A, i)) for i in range(1, 4)]
    d = decide(CHAR, ps_)
    assert status(d, ps_[0]) == ("rejected", "different_person")
    assert all(status(d, p) == ("accepted", None) for p in ps_[1:])


def test_one_a_one_b_oldest_wins():
    a, b = photo(0, variant(A, 0)), photo(1, variant(B, 1))
    d = decide(CHAR, [b, a])
    assert status(d, a) == ("accepted", None) and status(d, b) == ("rejected", "different_person")
    # swap ages
    a2, b2 = photo(5, variant(A, 0)), photo(1, variant(B, 1))
    d2 = decide(CHAR, [a2, b2])
    assert status(d2, b2) == ("accepted", None) and status(d2, a2) == ("rejected", "different_person")


def test_two_a_two_b_tie_break_by_mean_cosine_then_age():
    # A pair tighter than the B pair: A wins although B is older
    b0, b1 = photo(0, variant(B, 0, 0.9)), photo(1, variant(B, 1, 0.9))
    a2, a3 = photo(2, variant(A, 2, 0.3)), photo(3, variant(A, 3, 0.3))
    d = decide(CHAR, [b0, b1, a2, a3])
    assert {status(d, p) for p in (a2, a3)} == {("accepted", None)}
    assert {status(d, p) for p in (b0, b1)} == {("rejected", "different_person")}
    # exactly symmetric pairs (two identities in orthogonal halves of the space): the oldest pair wins
    half = [np.random.default_rng(s).standard_normal(256) for s in (7, 8)]
    base = half[0] / np.linalg.norm(half[0])
    xs = [unit(base + 0.4 * h / np.linalg.norm(h)) for h in (half[1], -half[1])]
    x = [photo(i, unit(np.concatenate([v, np.zeros(256)]))) for i, v in enumerate(xs)]
    y = [photo(i + 2, unit(np.concatenate([np.zeros(256), v]))) for i, v in enumerate(xs)]
    assert cosine(y[0].embedding, y[1].embedding) == pytest.approx(cosine(x[0].embedding, x[1].embedding), abs=1e-6)
    assert cosine(x[0].embedding, x[1].embedding) >= ps.T_PAIR
    d2 = decide(CHAR, y + x)
    assert all(d2.photos[p.id].status == "accepted" for p in x)
    assert all(status(d2, p) == ("rejected", "different_person") for p in y)


def test_no_matching_pairs_oldest_wins():
    ps_ = [photo(i, identity(100 + i)) for i in range(4)]  # four strangers
    d = decide(CHAR, list(reversed(ps_)))
    assert status(d, ps_[0]) == ("accepted", None)
    assert all(status(d, p) == ("rejected", "different_person") for p in ps_[1:])


def test_single_and_zero_candidates():
    one = photo(0, variant(A, 0))
    d = decide(CHAR, [one])
    assert status(d, one) == ("accepted", None) and d.photos[one.id].role == "train"
    assert d.reference_photo_id == one.id
    assert d.photos[one.id].consistency == pytest.approx(1.0)
    none = [photo(0, reject="no_face"), photo(1, reject="unreadable")]
    d0 = decide(CHAR, none)
    assert d0.accepted == [] and d0.arcface_ref is None and d0.reference_photo_id is None
    assert [status(d0, p) for p in none] == [("rejected", "no_face"), ("rejected", "unreadable")]
    assert decide(CHAR, []).photos == {}


def test_missing_embedding_without_reject_is_unreadable():
    p = photo(0, None)
    assert status(decide(CHAR, [p]), p) == ("rejected", "unreadable")


def test_quality_rejects_keep_their_reason_and_no_role():
    ps_ = [photo(0, variant(A, 0)), photo(1, reject="too_blurry", role="holdout"), photo(2, reject="multiple_faces")]
    d = decide(CHAR, ps_)
    assert status(d, ps_[1]) == ("rejected", "too_blurry") and d.photos[ps_[1].id].role == "unassigned"
    assert d.photos[ps_[1].id].quality is None


# ------------------------------------------------------------------- duplicates
def test_duplicate_by_sha_keeps_the_older():
    e = variant(A, 0)
    old, new = photo(0, e, sha="ab" * 32), photo(1, variant(A, 1), sha="ab" * 32)
    d = decide(CHAR, [new, old])
    assert status(d, old) == ("accepted", None) and status(d, new) == ("rejected", "duplicate")


def test_duplicate_by_cosine():
    e = variant(A, 0)
    near = unit(e.astype(np.float64) + 0.05 * identity(55))
    assert cosine(e, near) >= ps.DUP_COS
    old, new, other = photo(0, e), photo(1, near), photo(2, variant(A, 2))
    d = decide(CHAR, [other, new, old])
    assert status(d, new) == ("rejected", "duplicate")
    assert status(d, old) == ("accepted", None) and status(d, other) == ("accepted", None)


# ------------------------------------------------------------------- roles
@pytest.mark.parametrize("n", range(21))
def test_holdout_table(n):
    expected = min(5, n // 4)
    assert holdout_target(n) == expected
    d = decide(CHAR, [photo(i, variant(A, i)) for i in range(n)])
    roles = [o.role for o in d.photos.values()]
    assert roles.count("holdout") == expected and roles.count("train") == n - expected
    if n:
        assert roles.count("train") / n >= 0.75


def test_holdouts_are_sticky_and_kept_when_photos_are_added():
    base = [photo(i, variant(A, i)) for i in range(8)]
    d1 = decide(CHAR, base)
    first = {pid for pid, o in d1.photos.items() if o.role == "holdout"}
    assert len(first) == 2
    # the stored roles come back in; 4 more photos -> target 3: both old holdouts stay
    stored = [PhotoIn(**{**p.__dict__, "role": d1.photos[p.id].role}) for p in base]
    more = stored + [photo(i, variant(A, i)) for i in range(8, 12)]
    d2 = decide(CHAR, more)
    second = {pid for pid, o in d2.photos.items() if o.role == "holdout"}
    assert first < second and len(second) == 3


def test_existing_holdout_outside_hash_order_is_kept():
    ps_ = [photo(i, variant(A, i)) for i in range(4)]
    by_hash = sorted(ps_, key=lambda p: ps.holdout_hash(CHAR, p.id))
    last = by_hash[-1]
    ps2 = [PhotoIn(**{**p.__dict__, "role": "holdout" if p.id == last.id else "train"}) for p in ps_]
    d = decide(CHAR, ps2)
    assert [pid for pid, o in d.photos.items() if o.role == "holdout"] == [last.id]


def test_holdouts_trimmed_when_target_shrinks():
    ps_ = [photo(i, variant(A, i), role="holdout") for i in range(4)]  # 4 holdouts stored, target 1
    d = decide(CHAR, ps_)
    assert sum(o.role == "holdout" for o in d.photos.values()) == 1


def test_reference_is_best_quality_non_holdout():
    ps_ = [photo(i, variant(A, i), side=80 + 20 * i) for i in range(8)]
    d = decide(CHAR, ps_)
    ref = d.photos[d.reference_photo_id]
    assert ref.role == "train" and ref.status == "accepted"
    trains = [o for o in d.photos.values() if o.role == "train"]
    assert ref.quality == max(o.quality for o in trains)


def test_reference_tie_breaks_by_age_then_id():
    e = [variant(A, i) for i in range(2)]
    same = dict(side=200.0, sharp=100.0, det=0.85)
    a = photo(1, e[0], minutes=5, **same)
    b = photo(2, e[1], minutes=5, **same)
    d = decide(CHAR, [b, a])
    qa, qb = d.photos[a.id].quality, d.photos[b.id].quality
    if qa == qb:
        assert d.reference_photo_id == a.id  # same time: smaller id


def test_arcface_ref_norm_and_source():
    ps_ = [photo(i, variant(A, i)) for i in range(8)]
    d = decide(CHAR, ps_)
    assert float(np.linalg.norm(d.arcface_ref.astype(np.float64))) == pytest.approx(1.0, abs=1e-5)
    hold = [p for p in ps_ if d.photos[p.id].role == "holdout"]
    expect = unit(np.mean([p.embedding.astype(np.float64) for p in hold], axis=0))
    assert cosine(d.arcface_ref, expect) == pytest.approx(1.0, abs=1e-5)
    # fewer than 4 accepted: no holdouts, mean of all accepted
    few = ps_[:3]
    d3 = decide(CHAR, few)
    expect3 = unit(np.mean([p.embedding.astype(np.float64) for p in few], axis=0))
    assert cosine(d3.arcface_ref, expect3) == pytest.approx(1.0, abs=1e-5)
    assert cosine(d3.arcface_ref, A) > 0.8  # usable by scoring.cosine (norm 1)


def test_summary_counts():
    ps_ = [photo(i, variant(A, i)) for i in range(4)] + [photo(4, variant(B, 4)), photo(5, reject="no_face")]
    s = decide(CHAR, ps_).summary()
    assert s["accepted"] == 4 and s["rejected"] == 2 and s["holdout"] == 1
    assert s["byReason"] == {"different_person": 1, "no_face": 1}


def test_duplicate_ids_raise():
    p = photo(0, variant(A, 0))
    with pytest.raises(ValueError):
        decide(CHAR, [p, p])


# ------------------------------------------------------------------- determinism + properties
def _fingerprint(d) -> tuple:
    ref = None if d.arcface_ref is None else tuple(np.round(d.arcface_ref, 6))
    return (tuple(sorted((k, v) for k, v in d.photos.items())), d.reference_photo_id, ref)


def test_order_independent_under_50_shuffles():
    ps_ = ([photo(i, variant(A, i)) for i in range(9)] + [photo(9, variant(B, 9)), photo(10, reject="too_blurry"),
           photo(11, variant(A, 0).copy(), sha=f"{0:064x}")])
    want = _fingerprint(decide(CHAR, ps_))
    rng = random.Random(7)
    for _ in range(50):
        shuffled = ps_[:]
        rng.shuffle(shuffled)
        assert _fingerprint(decide(CHAR, shuffled)) == want


def _random_set(rng: random.Random, n: int) -> list[PhotoIn]:
    people = [identity(rng.randrange(1_000_000)) for _ in range(rng.choice([1, 1, 2, 3]))]
    out = []
    for i in range(n):
        r = rng.random()
        minutes = rng.randrange(0, 5)  # equal timestamps happen
        if r < 0.15:
            out.append(photo(i, reject=rng.choice(sorted(ps.QUALITY_REJECTS)), minutes=minutes))
            continue
        who = people[0] if rng.random() < 0.7 else rng.choice(people)
        out.append(photo(i, variant(who, rng.randrange(1_000_000), rng.uniform(0.2, 1.2)), minutes=minutes,
                         side=rng.uniform(64, 400), sharp=rng.uniform(30, 300), det=rng.uniform(0.5, 0.95),
                         role=rng.choice(["unassigned", "train", "holdout"]),
                         pose={"yaw": rng.uniform(-40, 40), "pitch": rng.uniform(-20, 20), "roll": rng.uniform(-15, 15)}))
    return out


def test_invariants_on_300_random_sets():
    rng = random.Random(2026)
    for _ in range(300):
        ps_ = _random_set(rng, rng.randrange(0, 21))
        d = decide(CHAR, ps_)
        acc = [o for o in d.photos.values() if o.status == "accepted"]
        hold = [o for o in acc if o.role == "holdout"]
        train = [o for o in acc if o.role == "train"]
        assert len(d.photos) == len(ps_)
        if acc:
            assert train, "accepted >= 1 implies train >= 1"
            assert len(hold) <= 5 and len(hold) < len(acc)
            assert len(hold) == holdout_target(len(acc))
            assert d.reference_photo_id in {o.id for o in train}
            assert float(np.linalg.norm(d.arcface_ref.astype(np.float64))) == pytest.approx(1.0, abs=1e-5)
        else:
            assert d.reference_photo_id is None and d.arcface_ref is None
        for o in d.photos.values():
            if o.status == "rejected":
                assert o.role == "unassigned" and o.reject_reason in ps.QUALITY_REJECTS | {"duplicate", "different_person"}
            else:
                assert o.role in ("train", "holdout") and o.reject_reason is None and 0.0 <= o.quality <= 1.0
        shuffled = ps_[:]
        rng.shuffle(shuffled)
        assert _fingerprint(decide(CHAR, shuffled)) == _fingerprint(d)


def test_adding_a_photo_never_demotes_a_holdout_unless_the_target_shrinks():
    rng = random.Random(99)
    for _ in range(100):
        n = rng.randrange(4, 20)
        person = identity(rng.randrange(1_000_000))
        base = [photo(i, variant(person, rng.randrange(1_000_000), 0.5)) for i in range(n)]
        d1 = decide(CHAR, base)
        stored = [PhotoIn(**{**p.__dict__, "role": d1.photos[p.id].role}) for p in base]
        extra = photo(n, variant(person, rng.randrange(1_000_000), 0.5))
        d2 = decide(CHAR, stored + [extra])
        t1 = holdout_target(len(d1.accepted))
        t2 = holdout_target(len(d2.accepted))
        if t2 >= t1:
            for pid, o in d1.photos.items():
                if o.role == "holdout" and d2.photos[pid].status == "accepted":
                    assert d2.photos[pid].role == "holdout"
