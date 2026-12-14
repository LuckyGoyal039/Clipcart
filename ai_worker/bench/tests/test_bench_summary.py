"""The summary built from ledger records (no images, no models)."""

from __future__ import annotations

import json
import math

import numpy as np
import pytest

from benchutil import make_config
from clipcart_bench.summary import BenchmarkRun, build_summary, complete_rows, to_rows

TH = {"arcface": 0.30, "nImpostor": 3968, "nGenuine": 32, "nIdentities": 32, "far": 0.01, "arcfaceCi95": [0.28, 0.32]}
STATE = {"finishedAt": "2026-12-08T00:00:00+00:00", "gpuType": "fake", "costBasis": "local_gpu (RTX 4050 Laptop)"}


def rec(subject, prompt, method, seed, *, arc=0.5, copy=False, ok=True, pool="synthetic", scope="public-images",
        other=None, ref=None):
    face = ok and arc is not None
    return {
        "key": f"{subject}|{prompt}|sdxl|{method}|{seed}", "subject": subject, "pool": pool, "scope": scope,
        "promptId": prompt, "category": prompt.split("-")[0], "baseModel": "sdxl", "faceMethod": method,
        "seed": seed, "status": "succeeded" if ok else "failed", "faceDetected": face,
        "arcface": arc if face else None, "arcfaceRef": ref if ref is not None else (arc + 0.1 if face else None),
        "identityPass": bool(face and arc >= 0.30), "sface": None, "sfacePass": False, "clip": 25.0 if ok else None,
        "poseCopy": copy if face else None, "kpsDist": 0.01 if copy else 0.2, "runMs": 1000, "costUsd": 0.0,
        "otherScores": other or {}, "clipEmb": None, "facePose": None,
    }


def dataset(subjects=("S01", "S02", "S03", "S04"), prompts=("closeup-1", "profile-1"), seeds=(1001, 2002), rng=None,
            inst_arc=0.6, po_arc=0.2, inst_copy=False):
    rng = rng or np.random.default_rng(0)
    out = {}
    for s in subjects:
        for p in prompts:
            for sd in seeds:
                for m, base in (("instantid", inst_arc), ("prompt_only", po_arc)):
                    r = rec(s, p, m, sd, arc=float(base + rng.normal(0, 0.05)), copy=(m == "instantid" and inst_copy),
                            other={o: 0.05 for o in subjects if o != s})
                    out[r["key"]] = r
    return out


def meta(codes, scope="public-images"):
    return {c: {"kind": "synthetic", "scope": scope, "ceiling": 0.7} for c in codes}


def conf(subjects=("S01", "S02", "S03", "S04"), prompts=("closeup-1", "profile-1"), seeds=(1001, 2002)):
    return make_config("quick", subjects=subjects, prompt_ids=prompts, seeds=seeds)


def _walk(o):
    if isinstance(o, dict):
        for v in o.values():
            yield from _walk(v)
    elif isinstance(o, list):
        for v in o:
            yield from _walk(v)
    else:
        yield o


def test_summary_numbers_and_paired_headline():
    s = build_summary(dataset(), conf(), subjects=meta(["S01", "S02", "S03", "S04"]), threshold=TH, state=STATE, b=300)
    rows = {m.face_method: m for m in s.leaderboard}
    assert rows["instantid"].identity_pass_rate == 1.0 and rows["prompt_only"].identity_pass_rate == 0.0
    assert rows["instantid"].n == 16 and s.image_count == 32 and s.subject_count == 4
    assert rows["instantid"].floor == pytest.approx(0.05) and rows["instantid"].identity_lift == pytest.approx(
        rows["instantid"].arcface_mean - 0.05, abs=1e-3)
    assert rows["instantid"].ref_gap == pytest.approx(0.1, abs=1e-3)
    d = next(x for x in s.paired_diff if x.metric == "identityPassRate")
    assert (d.a, d.b, d.value) == ("instantid", "prompt_only", 1.0)
    assert s.headline.startswith("instantid - prompt_only identity pass rate: +1.00")
    assert s.ci_warning == "few_subjects"
    assert [c.category for c in s.by_category] == ["closeup", "profile"]
    assert all(c.ci_basis == "subjects_only" for c in s.by_category)
    assert s.pools[0].pool == "synthetic" and s.ceiling == 0.7
    assert not any(isinstance(v, float) and math.isnan(v) for v in _walk(s.model_dump()))


def test_copies_reference_and_the_no_copy_rate_and_a_ranking_flip():
    data = dataset(inst_copy=True)
    s = build_summary(data, conf(), subjects=meta(["S01", "S02", "S03", "S04"]), threshold=TH, state=STATE, b=200)
    rows = {m.face_method: m for m in s.leaderboard}
    assert rows["instantid"].copies_reference and rows["instantid"].pose_copy_rate == 1.0
    assert rows["instantid"].identity_pass_rate_no_copy is None
    assert rows["prompt_only"].identity_pass_rate_no_copy == 0.0
    assert s.ranking_flips_without_copies is True


def test_incomplete_cells_are_left_out():
    data = dataset()
    drop = "S01|closeup-1|sdxl|prompt_only|1001"
    del data[drop]
    rows = complete_rows(to_rows(data.values()), ["instantid", "prompt_only"])
    assert len(rows) == 30 and not any(r.subject == "S01" and r.prompt_id == "closeup-1" and r.seed == 1001 for r in rows)


def test_public_variant_leaves_out_local_subjects_entirely():
    data = dataset(subjects=("S01", "S02", "S03", "S101"))
    for r in data.values():
        if r["subject"] == "S101":
            r["pool"], r["scope"] = "consented", "local"
    m = meta(["S01", "S02", "S03"]) | {"S101": {"kind": "consented", "scope": "local", "ceiling": 0.9}}
    c = conf(subjects=("S01", "S02", "S03", "S101"))
    pub = build_summary(data, c, subjects=m, threshold=TH, state=STATE, variant="public", b=200)
    loc = build_summary(data, c, subjects=m, threshold=TH, state=STATE, variant="local", b=200)
    text = json.dumps(pub.model_dump(by_alias=True))
    assert "S101" not in text and pub.subject_count == 3 and pub.image_count == 24
    assert all(p.pool != "consented" for p in pub.pools)
    assert loc.subject_count == 4 and "S101" in json.dumps(loc.model_dump(by_alias=True))
    assert pub.ceiling == 0.7  # S101's ceiling is not averaged in


def test_failed_generations_count_as_fails_and_as_failure_rate():
    data = dataset()
    k = "S02|profile-1|sdxl|instantid|2002"
    data[k] = rec("S02", "profile-1", "instantid", 2002, ok=False)
    s = build_summary(data, conf(), subjects=meta(["S01", "S02", "S03", "S04"]), threshold=TH, state=STATE, b=200)
    rows = {m.face_method: m for m in s.leaderboard}
    assert rows["instantid"].failed_count == 1
    assert rows["instantid"].identity_pass_rate == pytest.approx(15 / 16)
    assert rows["instantid"].failure_rate == pytest.approx(1 / 16)


def test_fewer_than_three_subjects_have_no_cis():
    data = dataset(subjects=("S01", "S02"))
    s = build_summary(data, conf(subjects=("S01", "S02")), subjects=meta(["S01", "S02"]), threshold=TH, state=STATE,
                      b=200)
    assert s.ci_warning == "too_few_subjects"
    assert all(m.identity_pass_rate_ci95 is None for m in s.leaderboard)
    assert all(d.ci95 is None for d in s.paired_diff)


def test_threshold_warning_from_floor_far():
    data = dataset()
    for r in data.values():
        r["otherScores"] = {o: 0.5 for o in r["otherScores"]}  # outputs look like other subjects
    s = build_summary(data, conf(), subjects=meta(["S01", "S02", "S03", "S04"]), threshold=TH, state=STATE, b=200)
    assert s.threshold.warning is True and s.threshold.floor_far["instantid"] == 1.0


def test_dump_is_camel_case_and_round_trips():
    s = build_summary(dataset(), conf(), subjects=meta(["S01", "S02", "S03", "S04"]), threshold=TH, state=STATE, b=200)
    d = s.model_dump(by_alias=True, mode="json")
    assert "identityPassRateCi95" in d["leaderboard"][0] and "pairedDiff" in d and "byCategory" in d
    assert BenchmarkRun.model_validate(d) == s


def test_a_run_with_only_local_or_dev_subjects_has_an_empty_public_summary():
    data = dataset(subjects=("S90",), seeds=(1001,))
    for r in data.values():
        r["pool"], r["scope"] = "dev", "local"
    m = {"S90": {"kind": "dev", "scope": "local", "ceiling": None, "devOnly": True}}
    c = make_config("smoke", subjects=("S90",), prompt_ids=("closeup-1", "profile-1"), methods=("instantid",))
    c2 = make_config("smoke", subjects=("S90",), prompt_ids=("closeup-1", "profile-1"))
    pub = build_summary(data, c2, subjects=m, threshold=TH, state=STATE, variant="public", b=100)
    assert pub.subject_count == 0 and pub.image_count == 0 and "S90" not in json.dumps(pub.model_dump(by_alias=True))
    assert all(r.identity_pass_rate is None for r in pub.leaderboard)
    only_inst = {k: v for k, v in data.items() if v["faceMethod"] == "instantid"}
    loc = build_summary(only_inst, c, subjects=m, threshold=TH, state=STATE, variant="local", b=100)
    assert loc.subject_count == 1 and loc.image_count == 2 and loc.pools == []
