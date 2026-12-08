"""Hostile: subject gates G1-G5 + H and drift replacement, with fake renders (no GPU).

Plan refs: FINAL-PLAN §1.2 (roles from decide() unchanged; < 12 accepted refuses; every photo is its
own render, so a holdout and the reference are never the same render), §1.3 (G1-G5, drift dropped
BEFORE any method runs), subjects.py module docstring (H: other sha, other render id, pixel corr
< 0.95, embedding cos < 0.97).
"""

from __future__ import annotations

import io
import json

import numpy as np
import pytest
from PIL import Image

import benchfakes as bf
import h3util as hu
from clipcart_bench import metrics as mx
from clipcart_bench import store
from clipcart_bench import subjects as sj
from clipcart_core.photo_set import DUP_COS

TAU = hu.TAU


def _build(code="S01", identity=1, **kw):
    log = kw.pop("log", {})
    render = hu.renderer(identity, log=log, **{k: kw.pop(k) for k in ("drift", "override", "noise", "offset")
                                                if k in kw})
    res, photos, blog = sj.build_candidate(code, render, hu.faces(), TAU, **kw)
    return res, photos, blog, log, render


# ------------------------------------------------------------------ drift replacement
def test_drifted_render_is_replaced_and_its_bytes_never_reach_the_subject():
    """§1.3 'Any candidate failing ... is dropped ... before any method runs'; subjects.py: the
    builder replaces a drifting photo with a NEW render."""
    res, photos, blog, log, render = _build(drift={(2, 0): 6, (9, 0): 7})
    assert res.accepted, res.reasons
    drifted = {sj.file_sha256(render(2, 0).data), sj.file_sha256(render(9, 0).data)}
    final = {p.sha256 for p in photos}
    assert not (drifted & final), "a drifted render stayed in the photo set"
    assert {r["slot"] for r in blog.replaced} == {2, 9}
    old_ids = {r["renderId"] for r in blog.replaced}
    assert not (old_ids & {p.render_id for p in photos}), "replacement re-used the drifted render id"
    assert res.gates["drift"]["renders"] == 16  # 14 + 2 replacements, all recorded


def test_persistent_drift_to_one_other_person_never_enters_an_accepted_subject():
    """G1/G2 + drift: identity must hold across renders. 4 slots ALWAYS come out as person 6.
    If the subject is accepted, every accepted photo must be person 1 (no contaminated holdouts)."""
    drift = {(s, a): 6 for s in (1, 4, 7, 10) for a in range(sj.DRIFT_MAX_ATTEMPTS)}
    res, photos, blog, log, _ = _build(drift=drift)
    accepted = [pid for pid, r in res.roles.items() if r["status"] == "accepted"]
    by_id = {p.id: p for p in photos}
    if res.accepted:
        assert all(log[by_id[pid].sha256] == 1 for pid in accepted)
        assert all(log[by_id[h].sha256] == 1 for h in res.holdout_ids)
    # 4 foreign photos: either the drift screen drops them (10 left, < 12) or decide() rejects them as
    # different_person (> 1): G1 must refuse either way.
    assert not res.accepted
    assert any(r.startswith("G1") for r in res.reasons)


def test_half_the_renders_drifting_to_another_person_is_refused():
    """A 7/7 split defeats a leave-one-out screen (the mean is half the other person), so the gates
    must catch it: G1 (<= 1 different_person reject, >= 12 accepted) or G2 must refuse."""
    drift = {(s, a): 6 for s in range(7, 14) for a in range(sj.DRIFT_MAX_ATTEMPTS)}
    res, photos, _, log, _ = _build(drift=drift)
    assert not res.accepted, f"a half/half identity mix was accepted: {res.gates}"


def test_drift_log_is_recorded_in_the_gates_for_the_manifest(tmp_path):
    """§1.2 'subjects-v1.json holds ... the gate results'; the drift record must survive freezing."""
    res, photos, blog, _, render = _build(drift={(3, 0): 5})
    data = {p.id: render(p.recipe["slot"], p.recipe["attempt"]).data for p in photos}
    entry = store.freeze_subject(tmp_path / "m.json", tmp_path / "m", "S01", kind="synthetic",
                                 scope="public-images", descriptor="a test person", photos=photos, data=data,
                                 result=res)
    saved = json.loads((tmp_path / "m.json").read_text())["subjects"][0]
    assert saved["gates"]["drift"]["replaced"][0]["slot"] == 3
    assert entry["status"] == "accepted" and saved["gates"]["H"]["pass"] is True


# ------------------------------------------------------------------ holdout vs reference (H, G3)
def _reencode(webp: bytes, quality: int) -> bytes:
    with Image.open(io.BytesIO(webp)) as im:
        buf = io.BytesIO()
        im.convert("RGB").save(buf, format="WEBP", quality=quality)
    return buf.getvalue()


def test_a_reencoded_copy_of_one_render_never_becomes_reference_plus_holdout():
    """§1.2 'a holdout and the reference are never the same render, by construction'; H: pixel corr
    < 0.95 and embedding cos < 0.97. Every odd slot is a re-encode of the previous even slot under a
    DIFFERENT render id (a forged sibling). Whatever decide() picks, no (reference, holdout) pair may be
    a pair of copies, and an accepted subject's H entries must all be under both limits."""
    base = hu.renderer(1)

    def twin(slot):
        def f(attempt):
            src = base(slot - 1, attempt)
            return _reencode(src.data, 80 + attempt), f"forged:{slot}:{attempt}", 1
        return f

    override = {s: twin(s) for s in range(1, 14, 2)}
    res, photos, _, _, render = _build(override=override)
    by_id = {p.id: p for p in photos}
    if res.reference_id is not None:
        ref_slot = by_id[res.reference_id].recipe["slot"]
        twin_slot = ref_slot + 1 if ref_slot % 2 == 0 else ref_slot - 1
        for h in res.holdout_ids:
            assert by_id[h].recipe["slot"] != twin_slot, "the reference's own copy is a holdout"
    if res.accepted:
        for x in res.gates["H"]["holdouts"]:
            assert x["pixelCorr"] < sj.RENDER_CORR_MAX and x["cos"] < DUP_COS


def test_holdouts_that_all_copy_the_reference_identity_exactly_are_refused():
    """G3: cos(reference, arcface_ref) <= 0.85, 'holdouts are not near-copies of the reference'.
    noise=0 makes every render's face identical (only the background changes)."""
    res, photos, _, _, _ = _build(noise=0.0)
    assert not res.accepted
    g3 = res.gates.get("G3")
    assert (g3 is not None and not g3["pass"]) or any(r.startswith("G1") for r in res.reasons)


def test_g3_ceiling_is_inclusive_at_085_and_refuses_just_above(monkeypatch):
    """G3 check is 'cos(reference, arcface_ref) <= 0.85'."""
    res, photos, _, _, _ = _build()
    by_id = {p.id: p for p in photos}
    ceiling = mx.cos(by_id[res.reference_id].facts.embedding, res.arcface_ref)  # unrounded
    monkeypatch.setattr(sj, "G3_MAX_CEILING", ceiling)  # exactly at the limit passes
    r_eq = sj.decide_subject("S01", photos, TAU)
    assert r_eq.gates["G3"]["pass"]
    monkeypatch.setattr(sj, "G3_MAX_CEILING", ceiling - 1e-3)
    r_lo = sj.decide_subject("S01", photos, TAU)
    assert not r_lo.gates["G3"]["pass"] and not r_lo.accepted


def test_the_reference_is_never_one_of_the_holdouts_and_ids_are_disjoint():
    res, photos, _, _, _ = _build(drift={(0, 0): 9})
    assert res.reference_id not in res.holdout_ids
    assert not (set(res.holdout_ids) & set(res.train_ids))
    assert res.reference_id in res.train_ids


# ------------------------------------------------------------------ G5 and selection
def _cand(code, ref, kind="synthetic", scope="public-images", accepted=True):
    r = sj.SubjectResult(code, accepted, [] if accepted else ["refused"], {}, "r", ["h"], ["t"],
                         arcface_ref=np.asarray(ref, dtype=np.float32))
    return sj.Candidate(code, kind, scope, r)


def test_g5_is_strict_a_pair_exactly_at_tau_is_not_distinct():
    """§1.3 G5: cos(arcface_ref P1, arcface_ref P2) < tau. Equality is NOT distinct."""
    a = np.array([1.0, 0.0, 0.0], dtype=np.float32)
    b = np.array([0.5, 0.8, 0.1], dtype=np.float32)
    tau = mx.cos(a, b)
    sel = sj.select_subjects([_cand("S01", a), _cand("S02", b)], tau, minimum=1)
    assert [c.code for c in sel.subjects] == ["S01"]
    assert sel.dropped[0][0] == "S02" and "G5" in sel.dropped[0][1]
    sel2 = sj.select_subjects([_cand("S01", a), _cand("S02", b)], tau + 1e-6, minimum=1)
    assert [c.code for c in sel2.subjects] == ["S01", "S02"]


def test_g5_drops_a_consented_lookalike_of_a_synthetic_subject():
    """F2 pools synthetic + consented subjects; G5 still says the pool holds different people."""
    a = np.array([1.0, 0.0, 0.0])
    cands = [_cand("S01", a), _cand("S02", [0, 1, 0]), _cand("S101", a * 0.99 + [0, 0, 0.01], kind="consented")]
    sel = sj.select_subjects(cands, 0.3)
    assert "S101" not in [c.code for c in sel.subjects]


def test_refused_or_local_candidates_never_make_a_selection_publishable():
    """§1.4 'Publish needs at least 3 public subjects'; local consented subjects never count."""
    cands = [_cand("S01", [1, 0, 0, 0]), _cand("S02", [0, 1, 0, 0]),
             _cand("S03", [0, 0, 1, 0], accepted=False),
             _cand("S101", [0, 0, 0, 1], kind="consented", scope="local")]
    sel = sj.select_subjects(cands, 0.3)
    assert sel.public_count == 2 and not sel.publishable
    assert "S03" not in [c.code for c in sel.subjects]


# ------------------------------------------------------------------ re-check on load
def _freeze(tmp_path, res, photos, render, code="S01"):
    data = {p.id: render(p.recipe["slot"], p.recipe["attempt"]).data for p in photos}
    store.freeze_subject(tmp_path / "m.json", tmp_path / "m", code, kind="synthetic", scope="public-images",
                         descriptor="a test person", photos=photos, data=data, result=res)
    return tmp_path / "m.json", tmp_path / "m"


def test_a_refused_subject_relabelled_accepted_is_refused_again_on_load(tmp_path):
    """§1.2 'Fewer than 12 accepted photos ... refuses the subject'; store.py: loading re-checks
    everything instead of trusting the manifest."""
    res, photos, _, _, render = _build(n_photos=11)
    assert not res.accepted
    man, root = _freeze(tmp_path, res, photos, render)
    m = json.loads(man.read_text())
    m["subjects"][0]["status"] = "accepted"
    m["subjects"][0]["reasons"] = []
    man.write_text(json.dumps(m))
    with pytest.raises(sj.SubjectError):
        store.load_subjects(man, root, hu.faces(), TAU)


def test_a_forged_reference_role_in_the_manifest_is_refused_on_load(tmp_path):
    """Roles come from decide() unchanged (§1.2 step 2-3); a manifest that names another photo as
    the reference (e.g. a holdout) must not load."""
    res, photos, _, _, render = _build()
    man, root = _freeze(tmp_path, res, photos, render)
    m = json.loads(man.read_text())
    ph = m["subjects"][0]["photos"]
    ref = next(p for p in ph if p["isReference"])
    hold = next(p for p in ph if p["role"] == "holdout")
    ref["isReference"], hold["isReference"] = False, True
    ref["role"], hold["role"] = "holdout", "train"
    man.write_text(json.dumps(m))
    with pytest.raises(sj.SubjectError, match="roles"):
        store.load_subjects(man, root, hu.faces(), TAU)


def test_a_frozen_subject_that_fails_g2_at_the_run_tau_is_refused(tmp_path):
    """§1.3 gates are re-measured; a stricter tau at run time must refuse, never silently pass."""
    res, photos, _, _, render = _build()
    man, root = _freeze(tmp_path, res, photos, render)
    with pytest.raises(sj.SubjectError, match="no longer passes"):
        store.load_subjects(man, root, hu.faces(), 0.99)
