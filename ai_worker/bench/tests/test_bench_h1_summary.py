"""Hostile tester 1: the statistics as they land in the run summary (FINAL-PLAN §3.2-§3.5, §1.4).

Numbers are recomputed from the raw records here (plain loops), including the paired-difference
bootstrap of the headline and a per-category subjects-only CI.
"""

from __future__ import annotations

import json
import math

import numpy as np
import pytest

from benchutil import make_config
from clipcart_bench import stats
from clipcart_bench.ledger import encode_vec
from clipcart_bench.summary import build_summary

TAU = 0.30
TH = {"arcface": TAU, "nImpostor": 3968, "nGenuine": 32, "nIdentities": 32, "far": 0.01, "arcfaceCi95": [0.28, 0.32]}
STATE = {"finishedAt": "2026-12-08T00:00:00+00:00", "gpuType": "fake", "costBasis": "local_gpu (RTX 4050 Laptop)"}
METHODS = ("instantid", "prompt_only")


def rec(subject, prompt, method, seed, *, arc, ok=True, copy=False, pool="synthetic", other=None, ref=None,
        clip=25.0, emb=None):
    face = ok and arc is not None
    return {
        "key": f"{subject}|{prompt}|sdxl|{method}|{seed}", "subject": subject, "pool": pool, "promptId": prompt,
        "category": prompt.split("-")[0], "baseModel": "sdxl", "faceMethod": method, "seed": seed,
        "status": "succeeded" if ok else "failed", "faceDetected": face, "arcface": arc if face else None,
        "arcfaceRef": (ref if ref is not None else arc + 0.1) if face else None,
        "identityPass": bool(face and arc >= TAU), "sface": None, "sfacePass": False, "clip": clip if ok else None,
        "poseCopy": copy if face else None, "kpsDist": 0.01 if copy else 0.2, "runMs": 1000, "costUsd": 0.0,
        "otherScores": other or {}, "clipEmb": emb, "facePose": None,
    }


def gen(subjects, prompts, seeds, rng, *, p_inst=0.7, p_po=0.3, pool=lambda s: "synthetic"):
    """Random pass/fail data with a subject effect. arcface = 0.6 for a pass, 0.1 for a fail."""
    out = {}
    eff = {s: rng.normal(0, 0.15) for s in subjects}
    for s in subjects:
        for p in prompts:
            for sd in seeds:
                for m, base in (("instantid", p_inst), ("prompt_only", p_po)):
                    passed = rng.random() < min(1, max(0, base + eff[s]))
                    r = rec(s, p, m, sd, arc=0.6 if passed else 0.1, pool=pool(s),
                            other={o: 0.05 for o in subjects if o != s})
                    out[r["key"]] = r
    return out


def meta(codes, scope="public-images", kind="synthetic"):
    return {c: {"kind": kind, "scope": scope, "ceiling": 0.7} for c in codes}


def conf(subjects, prompts, seeds=(1001, 2002), mode="quick"):
    return make_config(mode, subjects=tuple(subjects), prompt_ids=tuple(prompts), seeds=tuple(seeds))


def walk(o):
    if isinstance(o, dict):
        for v in o.values():
            yield from walk(v)
    elif isinstance(o, list):
        for v in o:
            yield from walk(v)
    else:
        yield o


def codes(n):
    return [f"S{i:02d}" for i in range(1, n + 1)]


PROMPTS = ("closeup-1", "profile-1", "style-1")


# ------------------------------------------------------------------ small-n rules at summary level
@pytest.mark.parametrize(("n", "warn", "has_ci"), [(2, "too_few_subjects", False), (3, "few_subjects", True),
                                                   (7, "few_subjects", True), (8, None, True)])
def test_ci_warning_and_ci_presence_by_subject_count(n, warn, has_ci):
    subs = codes(n)
    s = build_summary(gen(subs, PROMPTS, (1001, 2002), np.random.default_rng(n)), conf(subs, PROMPTS),
                      subjects=meta(subs), threshold=TH, state=STATE, b=200)
    assert s.ci_warning == warn
    for m in s.leaderboard:
        assert (m.identity_pass_rate_ci95 is not None) is has_ci
        assert (m.arcface_mean_ci95 is not None) is has_ci
    assert all((d.ci95 is not None) is has_ci for d in s.paired_diff)


def test_public_variant_counts_only_public_subjects_for_the_ci_rule():
    # 3 subjects, one of them local: the public summary has 2 subjects -> no CIs (never CIs from < 3)
    subs = ["S01", "S02", "S101"]
    data = gen(subs, PROMPTS, (1001, 2002), np.random.default_rng(5),
               pool=lambda s: "consented" if s == "S101" else "synthetic")
    m = meta(["S01", "S02"]) | {"S101": {"kind": "consented", "scope": "local", "ceiling": 0.8}}
    pub = build_summary(data, conf(subs, PROMPTS), subjects=m, threshold=TH, state=STATE, variant="public", b=200)
    assert pub.subject_count == 2 and pub.ci_warning == "too_few_subjects"
    assert all(r.identity_pass_rate_ci95 is None for r in pub.leaderboard)
    assert all(d.ci95 is None for d in pub.paired_diff)
    assert all(r.identity_pass_rate_ci95 is None for c in pub.by_category for r in c.leaderboard)


def test_a_two_subject_pool_has_no_cis_even_when_the_run_has_six():
    # F2: 4 synthetic + 2 consented (public-numbers); pools are reported separately (§1.4)
    subs = ["S01", "S02", "S03", "S04", "S101", "S102"]
    data = gen(subs, PROMPTS, (1001, 2002), np.random.default_rng(6),
               pool=lambda s: "consented" if s.startswith("S1") and len(s) == 4 else "synthetic")
    m = meta(subs[:4]) | {c: {"kind": "consented", "scope": "public-numbers", "ceiling": 0.8} for c in subs[4:]}
    s = build_summary(data, conf(subs, PROMPTS), subjects=m, threshold=TH, state=STATE, b=200)
    pools = {p.pool: p for p in s.pools}
    assert pools["synthetic"].subject_count == 4 and pools["consented"].subject_count == 2
    assert all(r.identity_pass_rate_ci95 is not None for r in pools["synthetic"].leaderboard)
    assert all(r.identity_pass_rate_ci95 is None for r in pools["consented"].leaderboard)


# ------------------------------------------------------------------ the headline: paired difference
def test_paired_difference_value_and_ci_recomputed_from_records():
    subs = codes(6)
    rng = np.random.default_rng(42)
    data = gen(subs, PROMPTS, (1001, 2002), rng)
    b = 300
    s = build_summary(data, conf(subs, PROMPTS), subjects=meta(subs), threshold=TH, state=STATE, b=b)
    # independent: per-cell pass counts summed over seeds; same RNG stream; loop replicates
    S, P = sorted(subs), sorted(PROMPTS)
    cnt = {m: np.zeros((len(S), len(P))) for m in METHODS}
    den = {m: np.zeros((len(S), len(P))) for m in METHODS}
    for r in data.values():
        i, j = S.index(r["subject"]), P.index(r["promptId"])
        cnt[r["faceMethod"]][i, j] += r["identityPass"]
        den[r["faceMethod"]][i, j] += 1
    point = cnt["instantid"].sum() / den["instantid"].sum() - cnt["prompt_only"].sum() / den["prompt_only"].sum()
    g = np.random.default_rng(stats.RNG_SEED)
    sd = g.integers(0, len(S), size=(b, len(S)))
    pd = g.integers(0, len(P), size=(b, len(P)))
    diffs = []
    for k in range(b):
        v = {}
        for m in METHODS:
            nn = sum(cnt[m][i, j] for i in sd[k] for j in pd[k])
            dd = sum(den[m][i, j] for i in sd[k] for j in pd[k])
            v[m] = nn / dd
        diffs.append(v["instantid"] - v["prompt_only"])
    lo, hi = np.percentile(diffs, [2.5, 97.5])
    d = next(x for x in s.paired_diff if x.metric == "identityPassRate")
    assert (d.a, d.b) == ("instantid", "prompt_only")  # instantid - prompt_only (§3.5)
    assert d.value == pytest.approx(round(point, 4), abs=1e-9)
    assert d.ci95 == pytest.approx([round(lo, 4), round(hi, 4)], abs=1e-9)
    assert s.headline.startswith(f"instantid - prompt_only identity pass rate: {point:+.2f}")
    assert {x.metric for x in s.paired_diff} == {"identityPassRate", "identityPassRateNoCopy", "arcfaceMean",
                                                 "clipMean"}


def test_category_ci_in_quick_mode_comes_from_subjects_only():
    subs = codes(5)
    rng = np.random.default_rng(43)
    data = gen(subs, PROMPTS, (1001, 2002), rng)
    b = 300
    s = build_summary(data, conf(subs, PROMPTS), subjects=meta(subs), threshold=TH, state=STATE, b=b)
    cat = next(c for c in s.by_category if c.category == "profile")
    assert cat.ci_basis == "subjects_only"
    row = next(r for r in cat.leaderboard if r.face_method == "instantid")
    S = sorted(subs)
    per_s = np.zeros(len(S))
    for r in data.values():
        if r["promptId"] == "profile-1" and r["faceMethod"] == "instantid":
            per_s[S.index(r["subject"])] += r["identityPass"]
    g = np.random.default_rng(stats.RNG_SEED)
    sd = g.integers(0, len(S), size=(b, len(S)))
    reps = per_s[sd].sum(axis=1) / (2 * len(S))
    lo, hi = np.percentile(reps, [2.5, 97.5])
    assert row.identity_pass_rate_ci95 == pytest.approx([round(lo, 4), round(hi, 4)], abs=1e-9)
    assert row.identity_pass_rate == pytest.approx(round(per_s.sum() / (2 * len(S)), 4))


# ------------------------------------------------------------------ point estimates per method
def test_failures_no_faces_and_threshold_boundary_in_the_leaderboard():
    subs = codes(3)
    data = {}
    arcs = {"S01": 0.30, "S02": 0.29999, "S03": None}  # at tau passes, below fails, no face fails
    for s_ in subs:
        for p in PROMPTS:
            for sd in (1001, 2002):
                for m in METHODS:
                    ok = not (s_ == "S01" and p == "style-1" and sd == 2002 and m == "instantid")
                    r = rec(s_, p, m, sd, arc=arcs[s_], ok=ok)
                    data[r["key"]] = r
    s = build_summary(data, conf(subs, PROMPTS), subjects=meta(subs), threshold=TH, state=STATE, b=100)
    inst = next(m for m in s.leaderboard if m.face_method == "instantid")
    po = next(m for m in s.leaderboard if m.face_method == "prompt_only")
    assert inst.n == 18 and inst.failed_count == 1
    assert inst.identity_pass_rate == pytest.approx(round(5 / 18, 4))  # S01: 6 images, 1 failed
    assert po.identity_pass_rate == pytest.approx(round(6 / 18, 4))
    assert inst.failure_rate == pytest.approx(round(1 / 18, 4))
    # face-detect over succeeded images; arcface mean over detected faces only
    assert inst.face_detect_rate == pytest.approx(round(11 / 17, 4))
    assert inst.arcface_mean == pytest.approx(round((5 * 0.30 + 6 * 0.29999) / 11, 4))


def test_identity_lift_ref_gap_and_floor_recomputed():
    subs = codes(4)
    rng = np.random.default_rng(44)
    data = {}
    for s_ in subs:
        for p in PROMPTS:
            for sd in (1001, 2002):
                for m in METHODS:
                    arc = float(rng.uniform(0.0, 0.8))
                    other = {o: float(rng.uniform(-0.1, 0.4)) for o in subs if o != s_}
                    r = rec(s_, p, m, sd, arc=arc, ref=float(rng.uniform(0, 0.9)), other=other)
                    data[r["key"]] = r
    s = build_summary(data, conf(subs, PROMPTS), subjects=meta(subs), threshold=TH, state=STATE, b=100)
    for m in METHODS:
        rows = [r for r in data.values() if r["faceMethod"] == m]
        arc = np.mean([r["arcface"] for r in rows])
        floor = np.mean([np.mean(list(r["otherScores"].values())) for r in rows])
        gap = np.mean([r["arcfaceRef"] - r["arcface"] for r in rows])
        far = sum(v >= TAU for r in rows for v in r["otherScores"].values()) / sum(len(r["otherScores"]) for r in rows)
        row = next(x for x in s.leaderboard if x.face_method == m)
        assert row.arcface_mean == pytest.approx(arc, abs=1e-4)
        assert row.floor == pytest.approx(floor, abs=1e-4)
        assert row.identity_lift == pytest.approx(arc - floor, abs=1e-4)
        assert row.ref_gap == pytest.approx(gap, abs=1e-4)
        assert row.floor_far == pytest.approx(far, abs=1e-4)


def test_diversity_null_with_one_seed_and_set_with_two():
    subs = codes(3)
    e = np.eye(16)

    def build(seeds):
        data = {}
        for i, s_ in enumerate(subs):
            for p in PROMPTS:
                for k, sd in enumerate(seeds):
                    for m in METHODS:
                        emb = e[k] if m == "instantid" else e[0]
                        r = rec(s_, p, m, sd, arc=0.5, emb=encode_vec(emb))
                        data[r["key"]] = r
        return build_summary(data, conf(subs, PROMPTS, seeds), subjects=meta(subs), threshold=TH, state=STATE, b=50)

    one = build((1001,))
    assert all(m.diversity is None for m in one.leaderboard)
    two = build((1001, 2002))
    rows = {m.face_method: m for m in two.leaderboard}
    assert rows["instantid"].diversity == pytest.approx(1.0) and rows["prompt_only"].diversity == pytest.approx(0.0)


def test_pose_copy_rate_profile_only_counts_profile_prompts():
    subs = codes(3)
    data = {}
    for s_ in subs:
        for p in PROMPTS:
            for sd in (1001, 2002):
                for m in METHODS:
                    copy = m == "instantid" and p == "profile-1" and sd == 1001
                    r = rec(s_, p, m, sd, arc=0.5, copy=copy)
                    data[r["key"]] = r
    s = build_summary(data, conf(subs, PROMPTS), subjects=meta(subs), threshold=TH, state=STATE, b=50)
    inst = next(m for m in s.leaderboard if m.face_method == "instantid")
    assert inst.pose_copy_rate_profile == pytest.approx(0.5)
    assert inst.pose_copy_rate == pytest.approx(round(3 / 18, 4))


def test_copies_reference_flag_and_no_copy_rate_in_summary():
    subs = codes(4)
    data = {}
    for s_ in subs:
        for p in PROMPTS:
            for sd in (1001, 2002):
                for m in METHODS:
                    # instantid copies in 4 of 6 images per subject (0.667); prompt_only in 2 of 6 (0.333)
                    idx = PROMPTS.index(p) * 2 + (sd == 2002)
                    copy = idx < (4 if m == "instantid" else 2)
                    r = rec(s_, p, m, sd, arc=0.6 if copy else 0.1, copy=copy)
                    data[r["key"]] = r
    s = build_summary(data, conf(subs, PROMPTS), subjects=meta(subs), threshold=TH, state=STATE, b=50)
    rows = {m.face_method: m for m in s.leaderboard}
    # 0.6667 - 0.3333 = 0.3333 > 0.30 -> flagged; prompt_only never flagged
    assert rows["instantid"].copies_reference is True and rows["prompt_only"].copies_reference is False
    assert rows["instantid"].identity_pass_rate_no_copy == pytest.approx(0.0)
    assert rows["instantid"].identity_pass_rate_no_copy_ci95 is None or len(
        rows["instantid"].identity_pass_rate_no_copy_ci95) == 2


def test_a_ci_dropped_as_unstable_is_explained_by_a_flag_in_the_summary():
    """§3.5: "Degenerate cases return the point estimate with a flag, never NaN." With >= 3 subjects a
    CI is expected; when the bootstrap drops it as unstable (non-copied images of instantid exist in
    one prompt only, so ~30 % of replicates have no denominator), the published summary must carry
    that flag somewhere, or the page cannot tell an unstable CI from a missing one."""
    subs = codes(4)
    data = {}
    for s_ in subs:
        for p in PROMPTS:
            for sd in (1001, 2002):
                for m in METHODS:
                    idx = PROMPTS.index(p) * 2 + (sd == 2002)
                    copy = idx < (4 if m == "instantid" else 2)
                    r = rec(s_, p, m, sd, arc=0.6 if copy else 0.1, copy=copy)
                    data[r["key"]] = r
    s = build_summary(data, conf(subs, PROMPTS), subjects=meta(subs), threshold=TH, state=STATE, b=200)
    inst = next(m for m in s.leaderboard if m.face_method == "instantid")
    assert s.ci_warning == "few_subjects"  # 4 subjects: CIs are expected (optimistic, but present)
    assert inst.identity_pass_rate_no_copy is not None
    if inst.identity_pass_rate_no_copy_ci95 is None:
        text = json.dumps(s.model_dump(by_alias=True, mode="json"))
        assert "unstable" in text, "CI silently dropped: no 'unstable' flag anywhere in the summary"


# ------------------------------------------------------------------ incomplete cells, NaN, warning
def test_incomplete_cells_are_dropped_for_both_methods():
    subs = codes(3)
    data = gen(subs, PROMPTS, (1001, 2002), np.random.default_rng(7))
    del data["S02|style-1|sdxl|instantid|2002"]
    s = build_summary(data, conf(subs, PROMPTS), subjects=meta(subs), threshold=TH, state=STATE, b=50)
    rows = {m.face_method: m for m in s.leaderboard}
    assert rows["instantid"].n == rows["prompt_only"].n == 17 and s.image_count == 34
    po = [r for k, r in data.items() if r["faceMethod"] == "prompt_only" and k != "S02|style-1|sdxl|prompt_only|2002"]
    assert rows["prompt_only"].identity_pass_rate == pytest.approx(round(sum(r["identityPass"] for r in po) / 17, 4))


def test_summary_has_no_nan_even_when_a_method_never_detects_a_face():
    subs = codes(3)
    data = {}
    for s_ in subs:
        for p in PROMPTS:
            for m in METHODS:
                r = rec(s_, p, m, 1001, arc=None if m == "prompt_only" else 0.5)
                data[r["key"]] = r
    s = build_summary(data, conf(subs, PROMPTS, (1001,)), subjects=meta(subs), threshold=TH, state=STATE, b=100)
    d = s.model_dump(by_alias=True, mode="json")
    assert not any(isinstance(v, float) and not math.isfinite(v) for v in walk(d))
    json.dumps(d, allow_nan=False)
    po = next(m for m in s.leaderboard if m.face_method == "prompt_only")
    assert po.arcface_mean is None and po.identity_pass_rate == 0.0
    arc_diff = next(x for x in s.paired_diff if x.metric == "arcfaceMean")
    assert arc_diff.value is None and "no_data" in arc_diff.flags


@pytest.mark.parametrize(("sf", "expected"), [(0.03, False), (0.0301, True), (None, False)])
def test_threshold_warning_from_subject_far(sf, expected):
    subs = codes(3)
    data = gen(subs, PROMPTS, (1001,), np.random.default_rng(8))
    s = build_summary(data, conf(subs, PROMPTS, (1001,)), subjects=meta(subs), threshold=TH, state=STATE, b=50,
                      subject_far=sf)
    assert s.threshold.warning is expected


def test_threshold_warning_uses_the_unrounded_floor_far():
    """§3.2: "If either is above 3%, the summary sets thresholdWarning." Here instantid's true floorFar
    is 2401 / 80000 = 0.0300125 (> 3 %). It must warn even though the displayed value rounds to 0.03."""
    subs = codes(4)
    others = [f"X{k:04d}" for k in range(5000)]
    data = {}
    hits_left = 2401
    for s_ in subs:
        for p in ("closeup-1", "profile-1"):
            for sd in (1001, 2002):
                for m in METHODS:
                    h = 0
                    if m == "instantid":
                        h = min(hits_left, 151)
                        hits_left -= h
                    other = {o: (0.9 if k < h else 0.0) for k, o in enumerate(others)}
                    r = rec(s_, p, m, sd, arc=0.5, other=other)
                    data[r["key"]] = r
    assert hits_left == 0
    m = meta(subs) | meta(others)
    s = build_summary(data, conf(subs, ("closeup-1", "profile-1")), subjects=m, threshold=TH, state=STATE, b=20)
    inst = next(x for x in s.leaderboard if x.face_method == "instantid")
    assert inst.floor_far == pytest.approx(0.03, abs=1e-4)  # displayed (rounded)
    assert s.threshold.warning is True
