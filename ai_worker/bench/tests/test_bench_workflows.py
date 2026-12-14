"""Calibration sheets, subject candidates and the dev subject, with a fake image maker."""

from __future__ import annotations

import json

import numpy as np
import pytest
from PIL import Image

import benchfakes as bf
import fakes
from clipcart_bench import store
from clipcart_bench import subject_maker as mk
from clipcart_bench import subjects as sj
from clipcart_bench import workflows as wf

YAWS = [0, 15, -15, 20, -20, 25, -25, 30, -30, 14, -14, 18, -18, 22]


class FakeMaker:
    """plain(): a seed face, or a 2x2 sheet of one identity. sibling(): that identity, new render."""

    def __init__(self, drift_slots=()):
        self.calls = []
        self.drift_slots = set(drift_slots)

    @staticmethod
    def _ident(text: str) -> int:
        return int(__import__("hashlib").sha256(text.encode()).hexdigest()[:6], 16) % 997 + 3

    def plain(self, prompt, seed, *, size, steps):
        self.calls.append(("plain", seed))
        ident = self._ident(prompt.split(",")[1] if "sheet" in prompt else prompt)
        if "reference sheet" in prompt:
            sheet = Image.new("RGB", (512, 512))
            for k, (x, y) in enumerate(((0, 0), (256, 0), (0, 256), (256, 256))):
                sheet.paste(Image.fromarray(bf.fake_rgb(ident, 50 * seed + k, yaw=5 * k)), (x, y))
            return sheet
        img = Image.fromarray(bf.fake_rgb(ident, seed))
        img.info["ident"] = ident
        return img

    def sibling(self, seed_face, prompt, seed, *, scale, size, steps):
        self.calls.append(("sibling", seed))
        slot = (seed % 1000 - 10) // 10
        attempt = (seed % 1000 - 10) % 10
        ident = seed_face.info["ident"]
        if (slot, attempt) in self.drift_slots:
            ident += 500  # this render drifted to someone else
        return Image.fromarray(bf.fake_rgb(ident, seed, yaw=YAWS[slot]))


@pytest.fixture
def faces():
    return bf.PoseFaces(fakes.FakeWorld())


# ------------------------------------------------------------------ pure maker parts
def test_seeds_are_distinct_and_never_the_seed_face():
    seen = {mk.seed_face_seed(i) for i in range(12)}
    for i in range(12):
        for slot in range(14):
            for a in range(3):
                s = mk.sibling_seed(i, slot, a)
                assert s not in seen
                seen.add(s)
    assert min(seen) >= mk.SUBJECT_SEED_BASE and max(seen) < mk.CAL_SEED_BASE


def test_every_sibling_has_its_own_prompt_and_the_coarse_descriptor_only():
    ident = mk.IDENTITIES[0]
    prompts = [mk.sibling_prompt(ident, k) for k in range(14)]
    assert len(set(prompts)) == 14
    assert all(ident.coarse in p and ident.detail not in p for p in prompts)
    assert ident.detail in mk.seed_face_prompt(ident)


def test_identities_have_unique_codes_and_calibration_people_are_distinct():
    assert len({i.code for i in mk.IDENTITIES}) == len(mk.IDENTITIES)
    cal = [mk.calibration_identity(i).detail for i in range(48)]
    assert len(set(cal)) == 48


def test_cut_sheet_gives_four_tiles():
    img = Image.new("RGB", (1024, 1024))
    tiles = mk.cut_sheet(img)
    assert len(tiles) == 4 and all(t.size == (512, 512) for t in tiles)


# ------------------------------------------------------------------ calibration (old 2x2 sheet recipe)
@pytest.fixture(scope="module")
def cal32(tmp_path_factory):
    d = tmp_path_factory.mktemp("cal")
    faces = bf.PoseFaces(fakes.FakeWorld())
    rec = wf.run_calibration(FakeMaker(), faces, d / "cal-v1.json", d / "pool.npz", sface=bf.FakeSFace(), b=200,
                             recipe="sheet")
    return d, rec


def test_calibration_end_to_end_with_a_fake_maker(cal32, faces):
    d, rec = cal32
    saved = json.loads((d / "cal-v1.json").read_text())
    assert saved["passed"] and rec["pool"]["sheetsMade"] == 32
    a = saved["arcface"]
    assert a["n_identities"] == 32 and a["n_impostor"] == 3968 and a["n_genuine"] == 32
    assert saved["sface"]["n_identities"] == 32
    th = wf.threshold_from_record(saved)
    assert th["arcface"] == a["tau"] and th["provisional"] is False and th["calibrationSha256"].startswith("sha256:")
    # re-running reuses the saved pool and renders nothing
    m = FakeMaker()
    wf.run_calibration(m, faces, d / "again.json", d / "pool.npz", b=200, recipe="sheet")
    assert m.calls == []


def test_a_failing_gate_gets_exactly_one_top_up(cal32, tmp_path, faces, monkeypatch):
    import shutil

    from clipcart_bench import calibrate as cal

    d, _ = cal32
    shutil.copyfile(d / "pool.npz", tmp_path / "p.npz")
    monkeypatch.setattr(cal, "MIN_IDENTITIES", 40)  # 32 cannot pass; 48 can
    m = FakeMaker()
    rec = wf.run_calibration(m, faces, tmp_path / "c.json", tmp_path / "p.npz", b=200, recipe="sheet")
    assert rec["pool"]["toppedUp"] and rec["pool"]["sheetsMade"] == 48 and rec["passed"]
    assert len(m.calls) == 16
    monkeypatch.setattr(cal, "MIN_IDENTITIES", 60)
    m2 = FakeMaker()
    rec2 = wf.run_calibration(m2, faces, tmp_path / "c2.json", tmp_path / "p.npz", b=200, recipe="sheet")
    assert not rec2["passed"] and rec2["pool"]["sheetsMade"] == 48 and m2.calls == []  # no 2nd top-up: stop


def test_a_crash_mid_calibration_keeps_every_finished_sheet(tmp_path, faces):
    """Regression (first real run): a native crash after 11 sheets (45 min) lost the whole pool,
    because it was only saved after all 32. Now it is saved after every sheet and a rerun continues."""

    class CrashingMaker(FakeMaker):
        def plain(self, prompt, seed, *, size, steps):
            if len(self.calls) == 11:
                raise RuntimeError("simulated crash in sheet 12")
            return super().plain(prompt, seed, size=size, steps=steps)

    pool_path = tmp_path / "p.npz"
    with pytest.raises(RuntimeError):
        wf.run_calibration(CrashingMaker(), faces, tmp_path / "c.json", pool_path, b=200, recipe="sheet")
    assert wf.load_pool(pool_path).made == 11 and not (tmp_path / "p.npz.tmp").exists()
    m = FakeMaker()
    rec = wf.run_calibration(m, faces, tmp_path / "c.json", pool_path, b=200, recipe="sheet")
    assert [s for _, s in m.calls] == [mk.CAL_SEED_BASE + i for i in range(11, 32)]
    assert rec["pool"]["sheetsMade"] == 32 and rec["arcface"]["n_identities"] == 32


def test_a_refused_sheet_records_each_tiles_reject_reason(tmp_path):
    class NoFaces:
        def detect(self, rgb):
            return []

    pool = wf.make_calibration_pool(FakeMaker(), NoFaces(), [0], recipe="sheet", save_to=tmp_path / "p.npz")
    assert pool.refused[0]["reason"] == "a tile has no usable face (no_face, no_face, no_face, no_face)"
    assert wf.load_pool(tmp_path / "p.npz").refused == pool.refused


# ------------------------------------------------------------------ candidates
def test_build_identity_keeps_the_seed_face_out_and_stages_a_manifest(tmp_path, faces):
    m = FakeMaker(drift_slots={(4, 0)})
    b = wf.build_identity(m, faces, 0, tau=0.3, scale=0.6, sface=bf.FakeSFace(), tau_sface=0.2)
    assert b.result.accepted, b.result.reasons
    assert [r["slot"] for r in b.log.replaced] == [4]
    seeds = {p.recipe["seed"] for p in b.photos}
    assert mk.seed_face_seed(0) not in seeds and len(seeds) == 14
    assert b.seed_face_sha256 not in {p.sha256 for p in b.photos}
    entry = wf.stage_built(b, tmp_path / "s.json", tmp_path / "s", scale=0.6)
    assert entry["kind"] == "synthetic" and entry["recipe"]["ipAdapterScale"] == 0.6
    assert entry["seedFaceSha256"] == b.seed_face_sha256
    ref = [p for p in entry["photos"] if p["isReference"]]
    holds = [p for p in entry["photos"] if p["role"] == "holdout"]
    assert len(ref) == 1 and len(holds) == 3
    assert all(h["renderId"] != ref[0]["renderId"] for h in holds)
    # the staged subject loads back with the same roles
    loaded = store.load_subjects(tmp_path / "s.json", tmp_path / "s", faces, 0.3, sface=bf.FakeSFace())
    assert loaded[0].code == "S01" and sorted(loaded[0].holdout_ids) == sorted(b.result.holdout_ids)


def test_a_tampered_photo_is_refused_on_load(tmp_path, faces):
    b = wf.build_identity(FakeMaker(), faces, 1, tau=0.3, scale=0.6)
    entry = wf.stage_built(b, tmp_path / "s.json", tmp_path / "s", scale=0.6)
    victim = tmp_path / "s" / entry["photos"][0]["file"]
    victim.write_bytes(victim.read_bytes()[:-10] + b"0123456789")
    with pytest.raises(sj.SubjectError, match="changed on disk"):
        store.load_subjects(tmp_path / "s.json", tmp_path / "s", faces, 0.3)


def test_committed_loading_refuses_a_forged_kind(tmp_path, faces):
    b = wf.build_identity(FakeMaker(), faces, 2, tau=0.3, scale=0.6)
    wf.stage_built(b, tmp_path / "s.json", tmp_path / "s", scale=0.6)
    man = json.loads((tmp_path / "s.json").read_text())
    man["subjects"][0]["kind"] = "consented"
    (tmp_path / "s.json").write_text(json.dumps(man))
    with pytest.raises(sj.SubjectError, match="synthetic"):
        store.load_subjects(tmp_path / "s.json", tmp_path / "s", faces, 0.3, committed=True)


# ------------------------------------------------------------------ dev subject
def test_dev_subject_is_local_and_records_but_does_not_enforce_gates(tmp_path, faces):
    k = {"n": 0}

    def generate(scene, seed):
        k["n"] += 1
        return bf.fake_photo(7, seed, yaw=0.0)  # InstantID copies the pose: every photo frontal

    ref = bf.fake_photo(7, 1, yaw=0.0)
    res, entry = wf.build_dev_subject(generate, ref, faces, tau=0.3, manifest=tmp_path / "d.json",
                                      photo_root=tmp_path / "d")
    assert k["n"] == 13 and entry["devOnly"] and entry["kind"] == "dev" and entry["consentScope"] == "local"
    assert res.accepted and not res.gates["G4"]["pass"]
    loaded = store.load_subjects(tmp_path / "d.json", tmp_path / "d", faces, 0.3)
    assert loaded[0].dev_only and loaded[0].scope == "local"


def test_provisional_threshold_is_flagged():
    th = wf.provisional_threshold()
    assert th["provisional"] and th["nImpostor"] == 0 and th["arcface"] == wf.PROVISIONAL_TAU
    assert np.isfinite(th["arcface"])
