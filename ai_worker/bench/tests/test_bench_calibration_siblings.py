"""Calibration recipe "siblings" (the default): per identity one plain seed face, then 4 IP-Adapter
sibling photos, the same path bench subjects are made with. Fake image maker, no weights, no GPU."""

from __future__ import annotations

import json

import numpy as np
import pytest
from PIL import Image

import benchfakes as bf
import fakes
from clipcart_bench import calibrate as cal
from clipcart_bench import cli
from clipcart_bench import subject_maker as mk
from clipcart_bench import workflows as wf

YAWS = (0, 15, -15, 20)
BLANK = Image.new("RGB", (256, 256), (128, 128, 128))  # the fake analyzer finds no face on a flat picture


def cal_index(seed: int) -> int:
    return (seed - mk.CAL_SIBLING_SEED_BASE) // 1000


class SibMaker:
    """plain(): the identity's seed face. sibling(): a new render of the seed face's person.
    No face (or another person) can be scripted per identity index and slot."""

    def __init__(self, *, blank_seed_faces=(), blank_photos=(), drift=(), crash_at=None):
        self.calls: list[tuple[str, int, int]] = []  # (kind, seed, size)
        self.blank_seed_faces = set(blank_seed_faces)
        self.blank_photos = set(blank_photos)  # (identity index, slot)
        self.drift = set(drift)  # (identity index, slot) -> someone else
        self.crash_at = crash_at  # raise on this render number (0-based)

    def _count(self, kind, seed, size):
        if self.crash_at is not None and len(self.calls) == self.crash_at:
            raise RuntimeError("simulated native crash")
        self.calls.append((kind, seed, size))

    def plain(self, prompt, seed, *, size, steps):
        self._count("plain", seed, size)
        i = cal_index(seed)
        if i in self.blank_seed_faces:
            return BLANK.copy()
        img = Image.fromarray(bf.fake_rgb(3 + i, seed))
        img.info["ident"] = 3 + i
        return img

    def sibling(self, seed_face, prompt, seed, *, scale, size, steps):
        self._count("sibling", seed, size)
        i = cal_index(seed)
        slot = (seed % 1000 - 10) // 10
        if (i, slot) in self.blank_photos:
            return BLANK.copy()
        ident = seed_face.info["ident"] + (700 if (i, slot) in self.drift else 0)
        return Image.fromarray(bf.fake_rgb(ident, seed, yaw=YAWS[slot]))


@pytest.fixture
def faces():
    return bf.PoseFaces(fakes.FakeWorld())


@pytest.fixture(scope="module")
def sib32(tmp_path_factory):
    d = tmp_path_factory.mktemp("calsib")
    m = SibMaker()
    lines: list[str] = []
    rec = wf.run_calibration(m, bf.PoseFaces(fakes.FakeWorld()), d / "cal-v1.json", d / "pool.npz",
                             sface=bf.FakeSFace(), b=200, progress=lines.append)
    return d, rec, m, lines


# ------------------------------------------------------------------ seeds and identities
def test_calibration_seeds_are_disjoint_from_bench_subjects_sheets_and_the_dev_subject():
    cal_seeds = []
    for i in range(wf.CAL_FIRST + wf.CAL_TOPUP):
        cal_seeds.append(mk.cal_seed_face_seed(i))
        cal_seeds += [mk.cal_sibling_seed(i, s) for s in mk.CAL_SIBLING_SLOTS]
    assert len(set(cal_seeds)) == len(cal_seeds) == 48 * 5
    subject = {mk.seed_face_seed(i) for i in range(len(mk.IDENTITIES))}
    subject |= {mk.sibling_seed(i, s, a) for i in range(len(mk.IDENTITIES)) for s in range(14) for a in range(10)}
    sheets = {mk.CAL_SEED_BASE + i for i in range(48)}
    dev = {9_000_000 + k for k in range(len(wf.DEV_SCENES))}
    assert not set(cal_seeds) & (subject | sheets | dev)
    # the largest index the namespace allows still stays below the dev subject's seeds
    assert mk.cal_sibling_seed(mk.CAL_MAX_IDENTITIES - 1, 49) < 9_000_000
    with pytest.raises(ValueError):
        mk.cal_seed_face_seed(mk.CAL_MAX_IDENTITIES)


def test_calibration_people_are_not_bench_subjects():
    cal_people = [mk.calibration_identity(i) for i in range(48)]
    assert {c.code for c in cal_people}.isdisjoint({s.code for s in mk.IDENTITIES})
    assert all(c.code.startswith("C") for c in cal_people)
    assert {c.detail for c in cal_people}.isdisjoint({s.detail for s in mk.IDENTITIES})


def test_the_four_sibling_prompts_differ_and_name_the_calibration_person():
    ident = mk.calibration_identity(5)
    prompts = [mk.sibling_prompt(ident, s) for s in mk.CAL_SIBLING_SLOTS]
    assert len(set(prompts)) == 4 == cal.TILES and all(ident.detail in p for p in prompts)
    assert "reference sheet" not in mk.seed_face_prompt(ident) and "grid" not in mk.seed_face_prompt(ident)


# ------------------------------------------------------------------ end to end
def test_siblings_calibration_end_to_end(sib32):
    d, rec, m, lines = sib32
    saved = json.loads((d / "cal-v1.json").read_text())
    assert saved["passed"] and saved == json.loads(json.dumps(rec))
    p = saved["pool"]
    assert p["recipe"] == "siblings" and p["identitiesMade"] == 32 and p["usableIdentities"] == 32
    assert p["ipAdapterScale"] == 0.6 and p["size"] == 768 and p["photosPerIdentity"] == 4 and not p["toppedUp"]
    assert "sheetsMade" not in p
    a = saved["arcface"]
    assert a["n_identities"] == 32 and a["n_impostor"] == 4 * 32 * 31 and a["n_genuine"] == 32
    assert saved["sface"]["n_identities"] == 32
    assert "gallery photos" in saved["statistic"] and any("seed face" in n for n in saved["notes"])
    th = wf.threshold_from_record(saved)
    assert th["arcface"] == a["tau"] and not th["provisional"]
    # 5 renders per identity: 1 plain seed face + 4 siblings, all at 768 px, never a 1024 px sheet
    assert len(m.calls) == 32 * 5
    assert [k for k, _, _ in m.calls[:5]] == ["plain", "sibling", "sibling", "sibling", "sibling"]
    assert {size for _, _, size in m.calls} == {mk.SIBLING_SIZE}
    for i in range(32):
        seeds = [s for _, s, _ in m.calls[5 * i : 5 * i + 5]]
        assert seeds == [mk.cal_seed_face_seed(i)] + [mk.cal_sibling_seed(i, s) for s in mk.CAL_SIBLING_SLOTS]
    pool = wf.load_pool(d / "pool.npz")
    assert pool.recipe == "siblings" and pool.made == 32
    assert all(len(v) == 4 for v in pool.arcface.values()) and all(len(v) == 4 for v in pool.sface.values())
    assert len(lines) == 32 and lines[0].startswith("calibration siblings C000: ok")


def test_rerunning_reuses_the_saved_pool_and_renders_nothing(sib32, faces):
    d, _, _, _ = sib32
    m = SibMaker()
    rec = wf.run_calibration(m, faces, d / "again.json", d / "pool.npz", b=200)
    assert m.calls == [] and rec["passed"]


# ------------------------------------------------------------------ crash and resume, per identity
def test_a_crash_mid_identity_keeps_every_finished_identity_and_resumes(tmp_path, faces):
    pool_path = tmp_path / "p.npz"
    with pytest.raises(RuntimeError):  # the 3rd sibling of identity 11 crashes
        wf.run_calibration(SibMaker(crash_at=11 * 5 + 3), faces, tmp_path / "c.json", pool_path, b=200)
    saved = wf.load_pool(pool_path)
    assert saved.made == 11 and len(saved.arcface) == 11 and saved.recipe == "siblings"
    assert not (tmp_path / "p.npz.tmp").exists() and not (tmp_path / "c.json").exists()
    m = SibMaker()
    rec = wf.run_calibration(m, faces, tmp_path / "c.json", pool_path, b=200)
    assert m.calls[0] == ("plain", mk.cal_seed_face_seed(11), mk.SIBLING_SIZE)  # identity 11 starts over
    assert len(m.calls) == (32 - 11) * 5
    assert rec["pool"]["identitiesMade"] == 32 and rec["arcface"]["n_identities"] == 32


def test_a_crash_during_the_top_up_finishes_all_16_on_resume(sib32, tmp_path, faces, monkeypatch):
    import shutil

    d, _, _, _ = sib32
    shutil.copyfile(d / "pool.npz", tmp_path / "p.npz")
    monkeypatch.setattr(cal, "MIN_IDENTITIES", 36)  # 32 fails; would pass at 40, but the top-up is 16
    with pytest.raises(RuntimeError):
        wf.run_calibration(SibMaker(crash_at=8 * 5), faces, tmp_path / "c.json", tmp_path / "p.npz", b=200)
    assert wf.load_pool(tmp_path / "p.npz").made == 40
    m = SibMaker()
    rec = wf.run_calibration(m, faces, tmp_path / "c.json", tmp_path / "p.npz", b=200)
    assert len(m.calls) == 8 * 5 and rec["pool"]["identitiesMade"] == 48 and rec["pool"]["toppedUp"]
    assert rec["passed"]


# ------------------------------------------------------------------ gate and the one top-up
def test_a_failing_gate_gets_exactly_one_top_up_of_16_identities(sib32, tmp_path, faces, monkeypatch):
    import shutil

    d, _, _, _ = sib32
    shutil.copyfile(d / "pool.npz", tmp_path / "p.npz")
    monkeypatch.setattr(cal, "MIN_IDENTITIES", 40)  # 32 cannot pass; 48 can
    m = SibMaker()
    lines: list[str] = []
    rec = wf.run_calibration(m, faces, tmp_path / "c.json", tmp_path / "p.npz", b=200, progress=lines.append)
    assert rec["pool"]["toppedUp"] and rec["pool"]["identitiesMade"] == 48 and rec["passed"]
    assert len(m.calls) == 16 * 5 and m.calls[0][1] == mk.cal_seed_face_seed(32)
    assert "pre-declared top-up of 16" in lines[0] and "only 32 usable identities" in lines[0]
    monkeypatch.setattr(cal, "MIN_IDENTITIES", 60)
    m2 = SibMaker()
    rec2 = wf.run_calibration(m2, faces, tmp_path / "c2.json", tmp_path / "p.npz", b=200)
    assert not rec2["passed"] and rec2["pool"]["identitiesMade"] == 48 and m2.calls == []  # no 2nd top-up: stop


def test_ci_width_gate_still_applies(sib32, monkeypatch):
    d, _, _, _ = sib32
    monkeypatch.setattr(cal, "MAX_TAU_CI_WIDTH", 0.0)
    rec = wf.calibration_record(wf.load_pool(d / "pool.npz"), b=200)
    assert not rec["passed"] and any("tau CI width" in p for p in rec["arcface"]["problems"])


def test_no_usable_identity_at_all_fails_the_gate_instead_of_crashing(tmp_path, faces):
    m = SibMaker(blank_seed_faces=range(48))
    rec = wf.run_calibration(m, faces, tmp_path / "c.json", tmp_path / "p.npz", b=200)
    assert not rec["passed"] and rec["pool"]["identitiesMade"] == 48 and rec["pool"]["toppedUp"]
    assert rec["arcface"]["problems"] == ["only 0 usable identities (need 24)"]
    assert {k for k, _, _ in m.calls} == {"plain"} and len(m.calls) == 48  # no siblings for a bad seed face
    assert json.loads((tmp_path / "c.json").read_text())["passed"] is False


# ------------------------------------------------------------------ why an identity fails
def test_each_refusal_is_logged_with_its_reason(tmp_path, faces):
    m = SibMaker(blank_seed_faces={0}, blank_photos={(1, 2)}, drift={(2, 1), (2, 3)})
    lines: list[str] = []
    pool = wf.make_calibration_pool(m, faces, range(4), progress=lines.append, save_to=tmp_path / "p.npz")
    why = {r["identity"]: r["reason"] for r in pool.refused}
    assert why["C000"] == "seed face has no single clear face (no_face); its 4 siblings were not rendered"
    assert why["C001"] == "a photo has no usable face (ok, ok, no_face, ok)"
    assert why["C002"].startswith("decide accepts ") and "of 4 photos as one person (" in why["C002"]
    assert set(why) == {"C000", "C001", "C002"} and list(pool.arcface) == ["C003"]
    assert [r["seed"] for r in pool.refused] == [mk.cal_seed_face_seed(i) for i in range(3)]
    assert sum(1 for k, s, _ in m.calls if cal_index(s) == 0) == 1  # only the seed face of C000
    assert wf.load_pool(tmp_path / "p.npz").refused == pool.refused
    assert lines[0].startswith("calibration siblings C000: refused: seed face has no single clear face")
    assert "a photo has no usable face" in lines[1] and lines[3].startswith("calibration siblings C003: ok")


# ------------------------------------------------------------------ recipes never mix
def test_a_pool_from_another_recipe_or_scale_is_refused(sib32, tmp_path, faces):
    import shutil

    d, _, _, _ = sib32
    with pytest.raises(wf.PoolMismatch, match="recipe 'siblings', not 'sheet'"):
        wf.run_calibration(SibMaker(), faces, tmp_path / "c.json", d / "pool.npz", b=200, recipe="sheet")
    with pytest.raises(wf.PoolMismatch, match="scale"):
        wf.open_pool(d / "pool.npz", "siblings", 0.75)
    # a pool saved before the recipe was recorded is a sheet pool
    old = tmp_path / "old.npz"
    shutil.copyfile(d / "pool.npz", old)
    with np.load(old) as z:
        arrays = {k: z[k] for k in z.files}
    meta = json.loads(str(arrays.pop("meta")))
    with open(old, "wb") as fh:
        np.savez(fh, meta=np.array(json.dumps({"refused": meta["refused"], "made": meta["made"]})), **arrays)
    assert wf.load_pool(old).recipe == "sheet"
    with pytest.raises(wf.PoolMismatch):
        wf.open_pool(old, "siblings")
    assert wf.pool_path_for(tmp_path, "sheet") != wf.pool_path_for(tmp_path, "siblings")
    assert wf.pool_path_for(tmp_path, "sheet").name == "cal-v1-pool.npz"  # the old file name is kept for sheets
    with pytest.raises(ValueError, match="unknown calibration recipe"):
        wf.open_pool(tmp_path / "x.npz", "grid")


# ------------------------------------------------------------------ the command line
@pytest.fixture
def calcli(monkeypatch, tmp_path):
    monkeypatch.setenv("CLIPCART_BENCH_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(cli, "CAL_FILE", tmp_path / "cal-v1.json")
    asked: list[bool] = []

    def factory(args, need_engine):
        def maker(with_ipa):
            asked.append(with_ipa)
            return SibMaker()

        return cli.Runtime(engine=None, faces=bf.PoseFaces(fakes.FakeWorld()), gpu_type="fake", sface=bf.FakeSFace(),
                           maker_factory=maker)

    return lambda argv: cli.main(argv, factory=factory), asked, tmp_path


def last_json(capsys) -> dict:
    return json.loads(capsys.readouterr().out.strip().splitlines()[-1])


@pytest.mark.parametrize("flag", ["--make", "--make-sheets"])
def test_cli_calibrate_makes_sibling_sets_by_default(calcli, capsys, flag):
    main, asked, tmp_path = calcli
    assert main(["calibrate", flag, "--b", "200"]) == 0
    out = last_json(capsys)
    assert out["passed"] and out["recipe"] == "siblings" and out["identitiesMade"] == 32 and out["nIdentities"] == 32
    assert asked == [True]  # siblings need the IP-Adapter
    assert (tmp_path / "home" / "calibration" / "cal-v1-siblings-pool.npz").exists()
    assert not (tmp_path / "home" / "calibration" / "cal-v1-pool.npz").exists()
    # without --make it recomputes from the saved pool, renders nothing
    assert main(["calibrate", "--b", "200"]) == 0 and asked == [True]
    assert last_json(capsys)["tau"] == out["tau"]


def test_cli_refuses_a_missing_pool_and_scale_with_the_sheet_recipe(calcli, capsys):
    main, asked, _ = calcli
    assert main(["calibrate"]) == 2 and "use --make" in last_json(capsys)["message"]
    assert main(["calibrate", "--make", "--recipe", "sheet", "--scale", "0.7"]) == 2
    assert "--scale is for --recipe siblings" in last_json(capsys)["message"]
    assert asked == []
