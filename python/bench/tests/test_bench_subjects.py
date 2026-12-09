"""Subjects: product roles, drift replacement, gates G1-G5 and H, the fallback, consent scopes."""

from __future__ import annotations

import functools
import json
from pathlib import Path

import numpy as np
import pytest

import benchfakes as bf
import fakes
from clipcart_bench import subjects as sj
from clipcart_bench.metrics import cos
from clipcart_bench.subjects import PhotoSource
from clipcart_core.photo_set import decide

TAU = 0.30
YAWS = [0, 15, -15, 20, -20, 25, -25, 30, -30, 14, -14, 18, -18, 22]


@pytest.fixture
def faces():
    return bf.PoseFaces(fakes.FakeWorld())


def renders(identity: int, *, drift: dict[tuple[int, int], int] | None = None, same_as: dict[int, int] | None = None):
    """render(slot, attempt): a new diffusion pass per call. `drift[(slot, attempt)] = other identity`
    makes that render come out as someone else; `same_as[slot] = slot2` re-uses slot2's render."""
    drift = drift or {}
    same_as = same_as or {}

    def render(slot: int, attempt: int) -> PhotoSource:
        src_slot = same_as.get(slot, slot)
        ident = drift.get((slot, attempt), identity)
        r = 100 * src_slot + attempt
        return PhotoSource(bf.fake_photo(ident, r, yaw=YAWS[src_slot % len(YAWS)]), f"seed:{7_000_000 + r}",
                           {"slot": src_slot, "attempt": attempt})

    return render


def build(code="S01", identity=1, faces=None, **kw):
    return sj.build_candidate(code, renders(identity, **{k: kw.pop(k) for k in ("drift", "same_as") if k in kw}),
                              faces, TAU, **kw)


# ------------------------------------------------------------------ roles
def test_roles_and_reference_equal_a_direct_decide_call(faces):
    res, photos, log = build(faces=faces)
    assert res.accepted, res.reasons
    direct = decide("S01", sj.photo_ins(photos))
    assert res.reference_id == direct.reference_photo_id
    assert sorted(res.holdout_ids) == sorted(p for p, o in direct.photos.items() if o.role == "holdout")
    np.testing.assert_allclose(res.arcface_ref, direct.arcface_ref)
    assert len(res.holdout_ids) == 3 and res.reference_id not in res.holdout_ids
    assert log.renders == 14 and not log.replaced


def test_photo_ids_are_sha_prefixes_and_created_at_follows_the_slot(faces):
    _, photos, _ = build(faces=faces)
    ins = sj.photo_ins(photos)
    assert all(p.id == p.sha256[:32] for p in ins)
    assert [p.created_at for p in ins] == sorted(p.created_at for p in ins)
    assert all(p.role == "unassigned" for p in ins)


def test_fewer_than_12_accepted_refuses_and_never_forces_holdouts(faces):
    res, photos, _ = build(faces=faces, n_photos=11)
    assert not res.accepted
    assert any("G1" in r and "fewer than 3 holdouts" in r for r in res.reasons)
    assert len(res.holdout_ids) == 2  # decide's own count (11 // 4), never overridden
    res12, _, _ = build(faces=faces, n_photos=12)
    assert res12.accepted and len(res12.holdout_ids) == 3


# ------------------------------------------------------------------ drift (worry a)
def test_a_drifting_render_is_replaced_by_a_new_seed(faces):
    res, photos, log = build(faces=faces, drift={(3, 0): 5})
    assert res.accepted, res.reasons
    assert [r["slot"] for r in log.replaced] == [3]
    assert log.replaced[0]["reason"].startswith("drift:arcface")
    assert all(p.recipe["attempt"] == (1 if p.recipe["slot"] == 3 else 0) for p in photos)
    assert res.gates["drift"]["replaced"] == log.replaced


def test_a_slot_that_keeps_drifting_is_dropped(faces):
    drift = {(5, a): 6 for a in range(3)}
    res, photos, log = build(faces=faces, drift=drift)
    assert [d["slot"] for d in log.dropped] == [5]
    assert len(photos) == 13 and res.accepted  # 13 accepted >= 12


def test_many_drifting_slots_end_in_a_refused_subject(faces):
    drift = {(s, a): 6 + s for s in (1, 2, 3) for a in range(3)}
    res, photos, _ = build(faces=faces, drift=drift)
    assert len(photos) == 11 and not res.accepted


def test_sface_also_screens_drift(faces):
    # an arcface-consistent but sface-inconsistent photo: emulate with an sface fn that flips one render
    sf = bf.FakeSFace()
    flip = {"n": 0}

    def sface(rgb, kps):
        e = sf(rgb, kps)
        if abs(bf.read_yaw(rgb) - 22.0) < 1.0 and flip["n"] == 0:  # slot 13 (yaw 22) on its first render
            flip["n"] += 1
            return -e
        return e

    res, photos, log = build(faces=faces, sface=sface, tau_sface=0.2)
    assert any(r["reason"].startswith("drift:sface") for r in log.replaced)
    assert res.sface_ref is not None


def test_drift_screen_needs_three_photos():
    assert sj.drift_screen([], 0.3) == []


# ------------------------------------------------------------------ holdout != reference (worry b)
def test_holdouts_are_different_renders_than_the_reference(faces):
    res, photos, _ = build(faces=faces)
    by = {p.id: p for p in photos}
    ref = by[res.reference_id]
    for h in res.holdout_ids:
        assert by[h].render_id != ref.render_id and by[h].sha256 != ref.sha256
    assert res.gates["H"]["pass"]
    assert all(x["pixelCorr"] < sj.RENDER_CORR_MAX for x in res.gates["H"]["holdouts"])


def test_a_holdout_sharing_the_reference_render_fails_gate_h(faces):
    res, photos, _ = build(faces=faces)
    by = {p.id: p for p in photos}
    ref = by[res.reference_id]
    # rebuild the same set but give one holdout the reference's render id (a crop of the same render)
    h = res.holdout_ids[0]
    tampered = [sj.AnalyzedPhoto(**{**p.__dict__, "render_id": ref.render_id}) if p.id == h else p for p in photos]
    res2 = sj.decide_subject("S01", tampered, TAU)
    assert not res2.accepted and not res2.gates["H"]["pass"]
    assert any(r.startswith("H:") for r in res2.reasons)


def test_a_holdout_that_is_a_pixel_copy_fails_gate_h(faces):
    res, photos, _ = build(faces=faces)
    by = {p.id: p for p in photos}
    ref = by[res.reference_id]
    h = res.holdout_ids[0]
    tampered = [sj.AnalyzedPhoto(**{**p.__dict__, "thumb": ref.thumb}) if p.id == h else p for p in photos]
    res2 = sj.decide_subject("S01", tampered, TAU)
    assert not res2.gates["H"]["pass"]


# ------------------------------------------------------------------ gates at their boundaries
def test_g2_boundary(faces, monkeypatch):
    res, photos, _ = build(faces=faces)
    assert res.gates["G2"]["pass"]
    # tau above every train cosine: share 0 -> G2 fails
    res_hi = sj.decide_subject("S01", photos, 0.99)
    assert not res_hi.gates["G2"]["pass"] and not res_hi.accepted
    # tau exactly at the 20th-percentile train cosine: share >= 0.8 still passes
    ref = res.arcface_ref
    by = {p.id: p for p in photos}
    tc = sorted(cos(by[t].facts.embedding, ref) for t in res.train_ids)
    tau_edge = tc[len(tc) - int(np.ceil(0.8 * len(tc)))]
    assert sj.decide_subject("S01", photos, tau_edge).gates["G2"]["pass"]
    assert not sj.decide_subject("S01", photos, tau_edge + 1e-6).gates["G2"]["pass"]


def test_g3_boundary(faces, monkeypatch):
    res, photos, _ = build(faces=faces)
    c = res.gates["G3"]["ceiling"]
    monkeypatch.setattr(sj, "G3_MAX_CEILING", c + 1e-4)
    assert sj.decide_subject("S01", photos, TAU).gates["G3"]["pass"]
    monkeypatch.setattr(sj, "G3_MAX_CEILING", c - 1e-3)
    r = sj.decide_subject("S01", photos, TAU)
    assert not r.gates["G3"]["pass"] and not r.accepted


def test_g4_fails_when_every_photo_has_the_same_pose(faces):
    def render(slot, attempt):
        return PhotoSource(bf.fake_photo(1, 100 * slot + attempt, yaw=0.0), f"seed:{slot}-{attempt}")

    res, _, _ = sj.build_candidate("S01", render, faces, TAU)
    assert not res.gates["G4"]["pass"] and any(r.startswith("G4") for r in res.reasons)


def test_g4_boundary(monkeypatch, faces):
    res, photos, _ = build(faces=faces)
    spread = res.gates["G4"]["maxPoseDeltaDeg"]
    monkeypatch.setattr(sj, "G4_MIN_DEG", spread)
    assert sj.decide_subject("S01", photos, TAU).gates["G4"]["pass"]
    monkeypatch.setattr(sj, "G4_MIN_DEG", spread + 0.2)
    assert not sj.decide_subject("S01", photos, TAU).gates["G4"]["pass"]


def test_g1_different_person_limit(faces):
    # two photos of another person among 16: decide rejects both as different_person -> G1 fails
    def render(slot, attempt):
        ident = 9 if slot in (2, 9) else 1
        return PhotoSource(bf.fake_photo(ident, 100 * slot, yaw=YAWS[slot % 14]), f"seed:{slot}")

    photos = sj.analyze_sources([render(s, 0) for s in range(16)], faces)
    r = sj.decide_subject("S01", photos, TAU)
    assert r.gates["G1"]["differentPerson"] == 2 and not r.gates["G1"]["pass"]


def test_dev_subjects_record_gates_without_refusing(faces):
    res, photos, _ = build(faces=faces, n_photos=11, enforce=False)
    assert res.accepted and not res.gates["G1"]["pass"]


# ------------------------------------------------------------------ set level: G5 and fallback (worry c)
@functools.lru_cache(maxsize=None)
def _built(code, identity):
    res, _, _ = build(code=code, identity=identity, faces=bf.PoseFaces(fakes.FakeWorld()))
    return res


def _cand(code, identity, faces=None, kind="synthetic", scope="public-images"):
    return sj.Candidate(code, kind, scope, _built(code, identity))


def test_g5_drops_a_subject_that_looks_like_an_earlier_one(faces):
    a = _cand("S01", 1, faces)
    twin = _cand("S02", 1, faces)  # same identity texture
    b = _cand("S03", 2, faces)
    sel = sj.select_subjects([twin, a, b], TAU, minimum=2)
    assert [c.code for c in sel.subjects] == ["S01", "S03"]
    assert sel.dropped[0][0] == "S02" and sel.dropped[0][1].startswith("G5")


def test_fallback_modes(faces):
    synth = [_cand(f"S0{i}", i, faces) for i in range(1, 5)]
    cons = [_cand("S101", 11, faces, "consented", "public-numbers"), _cand("S102", 12, faces, "consented", "local")]
    full = sj.select_subjects(synth + cons, TAU)
    assert full.mode == "synthetic" and len(full.subjects) == 4 and full.publishable
    f2 = sj.select_subjects(synth[:2] + cons, TAU)
    assert f2.mode == "F2" and f2.pools == {"synthetic": ["S01", "S02"], "consented": ["S101", "S102"]}
    assert f2.public_count == 3 and f2.publishable  # S102 is local and does not count
    f1 = sj.select_subjects(cons, TAU)
    assert f1.mode == "F1" and f1.public_count == 1 and not f1.publishable
    none = sj.select_subjects([], TAU)
    assert none.mode == "none" and not none.publishable


def test_at_most_six_synthetic_subjects_are_kept(faces):
    synth = [_cand(f"S0{i}", i, faces) for i in range(1, 9)]
    assert len(sj.select_subjects(synth, TAU).subjects) == 6


def test_build_policy_is_pre_declared():
    s = sj.next_build_step
    assert s("pilot", 2, 2) == sj.BuildStep("build", 4, why="pilot passed")
    r = s("pilot", 1, 2)
    assert r.action == "retry_pilot" and r.scale == 0.75
    assert s("pilot", 1, 4, pilot_retried=True).fallback == "F1"
    assert s("batch", 4, 6).action == "stop" and s("batch", 4, 6).fallback is None
    assert s("batch", 3, 6) == sj.BuildStep("build", 2, why="only 3 pass: one replacement round")
    assert s("batch", 0, 6).count == 6  # capped at 12 built
    assert s("batch", 1, 12).fallback == "F2"
    assert s("replacement", 2, 10).fallback == "F2"
    assert s("replacement", 0, 12).fallback == "F1"
    assert s("replacement", 5, 10).fallback is None
    with pytest.raises(ValueError):
        s("other", 0, 0)


# ------------------------------------------------------------------ consent
def _consent(tmp_path: Path, **over) -> Path:
    data = {"subjectCode": "S101", "scope": "public-numbers", "date": "2026-12-01",
            "statement": "I agree that my photos are used for the ClipCart bench numbers."}
    data.update(over)
    p = tmp_path / "consent.json"
    p.write_text(json.dumps(data), encoding="utf-8")
    return p


def test_consent_scope_comes_from_the_record(tmp_path):
    rec = sj.read_consent(_consent(tmp_path))
    assert rec.scope == "public-numbers" and len(rec.sha256) == 64
    assert sj.effective_scope("consented", "public-numbers", consent=rec, code="S101") == "public-numbers"


@pytest.mark.parametrize("claimed", ["public-images", "public-numbers"])
def test_a_forged_scope_falls_back_to_local(tmp_path, claimed):
    rec = sj.read_consent(_consent(tmp_path, scope="local"))
    assert sj.effective_scope("consented", claimed, consent=rec, code="S101") == "local"
    assert sj.effective_scope("consented", "public-images", consent=None, code="S101") == "local"
    rec2 = sj.read_consent(_consent(tmp_path, scope="public-images"))
    assert sj.effective_scope("consented", "public-images", consent=rec2, code="S102") == "local"  # other person


@pytest.mark.parametrize(
    "over, match",
    [({"subjectCode": "Alice"}, "codes"), ({"scope": "everyone"}, "scope"), ({"date": "yesterday"}, "date"),
     ({"statement": "ok"}, "statement")],
)
def test_bad_consent_records_are_refused(tmp_path, over, match):
    with pytest.raises(sj.SubjectError, match=match):
        sj.read_consent(_consent(tmp_path, **over))


def test_scope_rules():
    assert not sj.allows_rows("local") and not sj.allows_images("local")
    assert sj.allows_rows("public-numbers") and not sj.allows_images("public-numbers")
    assert sj.allows_rows("public-images") and sj.allows_images("public-images")


def test_committed_manifest_holds_synthetic_subjects_only():
    sj.check_committed_manifest({"subjects": [{"code": "S01", "kind": "synthetic", "consentScope": "public-images"}]})
    for bad in (
        {"code": "S101", "kind": "consented", "consentScope": "local"},
        {"code": "S101", "kind": "synthetic", "consentScope": "public-images"},
        {"code": "S02", "kind": "synthetic", "consentScope": "local"},
    ):
        with pytest.raises(sj.SubjectError):
            sj.check_committed_manifest({"subjects": [bad]})


def test_synthetic_codes_cover_s01_to_s99_including_the_teens():
    from clipcart_bench import subject_maker as mk

    for code in ["S01", "S09", "S10", "S12", "S19", "S20", "S99", *(i.code for i in mk.IDENTITIES)]:
        assert sj.SYNTHETIC_CODE.match(code), code
        sj.check_committed_manifest({"subjects": [{"code": code, "kind": "synthetic", "consentScope": "public-images"}]})
    for code in ["S00", "S1", "S100", "S101", "S199", "S010", "s10"]:
        assert not sj.SYNTHETIC_CODE.match(code), code
    assert not any(sj.CONSENTED_CODE.match(i.code) for i in mk.IDENTITIES)


def test_the_committed_subject_set_file_if_present_is_synthetic_only():
    p = sj.SUBJECTS_DIR / "subjects-v1.json"
    if not p.is_file():
        pytest.skip("subjects-v1.json is committed after the owner's review")
    sj.check_committed_manifest(json.loads(p.read_text(encoding="utf-8")))
