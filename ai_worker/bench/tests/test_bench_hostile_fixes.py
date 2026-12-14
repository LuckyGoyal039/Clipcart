"""Regression tests for the bugs the hostile round found (one or more per bug)."""

from __future__ import annotations

import json
import math

import numpy as np
import pytest

import benchfakes as bf
from benchutil import make_config
from clipcart_bench import calibrate as cal
from clipcart_bench import cli, gpu, publish, stats, store, sync
from clipcart_bench import metrics as mx
from clipcart_bench import subjects as sj
from clipcart_bench import workflows as wf
from clipcart_bench.summary import BenchmarkRun, build_summary

TH = {"arcface": 0.30, "nImpostor": 3968, "nGenuine": 32, "nIdentities": 32, "far": 0.01}
STATE = {"finishedAt": "2026-12-08T00:00:00+00:00", "gpuType": "fake", "costBasis": "local"}


def rec(subject, prompt, method, seed, *, arc=0.5, other=None, scope="public-images", pool="synthetic"):
    return {
        "key": f"{subject}|{prompt}|sdxl|{method}|{seed}", "subject": subject, "pool": pool, "scope": scope,
        "promptId": prompt, "category": prompt.split("-")[0], "baseModel": "sdxl", "faceMethod": method,
        "seed": seed, "status": "succeeded", "faceDetected": True, "arcface": arc, "arcfaceRef": arc,
        "identityPass": arc >= 0.3, "sface": None, "sfacePass": False, "clip": 20.0, "poseCopy": False,
        "kpsDist": 0.2, "runMs": 1000, "costUsd": 0.0, "otherScores": other or {}, "clipEmb": None, "facePose": None,
    }


def data_for(subjects, *, other=None, seeds=(1001,)):
    out = {}
    for s in subjects:
        for p in ("closeup-1", "profile-1"):
            for sd in seeds:
                for m in ("instantid", "prompt_only"):
                    r = rec(s, p, m, sd, arc=0.6 if m == "instantid" else 0.1, other=other)
                    out[r["key"]] = r
    return out


# ------------------------------------------------------------------ 1. private subjects in public numbers
def test_public_subject_far_and_warning_ignore_local_subjects():
    pub = ("S01", "S02", "S03")
    meta = {c: {"kind": "synthetic", "scope": "public-images", "ceiling": 0.7} for c in pub}
    meta["S101"] = {"kind": "consented", "scope": "local", "ceiling": 0.7}
    # S101 looks like everyone (every pair with S101 is a false match); the public subjects do not
    pairs = {a: {b: ([10, 10] if "S101" in (a, b) else [0, 10]) for b in meta if b != a} for a in meta}
    conf = make_config("quick", subjects=pub + ("S101",), prompt_ids=("closeup-1", "profile-1"), seeds=(1001,))
    data = data_for(pub + ("S101",))
    p = build_summary(data, conf, subjects=meta, threshold=TH, state=STATE, variant="public",
                      subject_far_pairs=pairs, b=50)
    loc = build_summary(data, conf, subjects=meta, threshold=TH, state=STATE, variant="local",
                        subject_far_pairs=pairs, b=50)
    assert p.threshold.subject_far == 0.0 and p.threshold.warning is False
    assert loc.threshold.subject_far == pytest.approx(0.5) and loc.threshold.warning is True


def test_subject_far_pairs_match_the_direct_computation(env):
    tau = 0.3
    pairs = store.subject_far_pairs(env.subjects, tau)
    allowed = {s.code for s in env.subjects}
    assert store.subject_far_from_pairs(pairs, allowed)[0] == pytest.approx(store.subject_far(env.subjects, tau)[0])
    two = [s for s in env.subjects if s.code in ("S01", "S02")]
    assert store.subject_far_from_pairs(pairs, {"S01", "S02"})[0] == pytest.approx(store.subject_far(two, tau)[0])


def test_the_cli_stores_pair_counts_not_one_mixed_number(bench, capsys):
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-pairs", "--no-warmup"]) == 0
    meta = json.loads((bench.home / "runs" / "smoke-pairs" / "meta.json").read_text())
    assert "subjectFar" not in meta and set(meta["subjectFarPairs"]) == {"S01", "S02", "S03"}


# ------------------------------------------------------------------ 2. re-sync after withdrawal
class Conn:
    def __init__(self):
        self.log = []

    class _T:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def transaction(self):
        return self._T()

    def cursor(self):
        conn = self

        class C:
            rowcount = 1

            def execute(self, sql, params=None):
                conn.log.append((sql, params))

            def executemany(self, sql, rows):
                conn.log.append((sql, list(rows)))

            def fetchone(self):
                return ("id",)

        return C()


class S3:
    def __init__(self):
        self.objects = set()

    def put(self, key, data, content_type):
        self.objects.add(key)

    def delete(self, key):
        self.objects.discard(key)


@pytest.fixture
def run3(bench, capsys, tmp_path):
    assert bench.main(["run", "--mode", "smoke", "--name", "e2e-bench-fix", "--no-warmup",
                       "--subjects", "S01", "S02", "S03"]) == 0
    capsys.readouterr()
    return bench.home / "runs" / "e2e-bench-fix"


def test_resync_replaces_rows_and_deletes_objects_of_a_withdrawn_subject(run3):
    conn, s3 = Conn(), S3()
    sync.sync_run(conn, s3, run3)
    assert any("/S03/" in k for k in s3.objects) and len(s3.objects) == 24
    conn2 = Conn()
    res = sync.sync_run(conn2, s3, run3, scopes_now={"S01": "public-images", "S02": "public-images"})
    sqls = [x[0] for x in conn2.log]
    i_del = next(i for i, q in enumerate(sqls) if q.startswith("DELETE FROM eval_results"))
    i_ins = next(i for i, q in enumerate(sqls) if q.startswith("INSERT INTO eval_results"))
    assert i_del < i_ins  # the run's rows are replaced, inside the same transaction
    inserted = [r for q, rows in conn2.log if q.startswith("INSERT INTO eval_results") for r in rows]
    run_params = next(p for q, p in conn2.log if q.lstrip().startswith("INSERT INTO eval_runs"))
    assert not any(r[1] == "S03" for r in inserted) and run_params["image_count"] == len(inserted) == 8
    assert res["removed"] == 8 and not any("/S03/" in k for k in s3.objects)


# ------------------------------------------------------------------ 3. GPU lock / VRAM refusals
@pytest.mark.parametrize("exc", [gpu.GpuLockHeld("the GPU is in use. Stop the local worker first."),
                                 gpu.GpuBusy("only 2.0 GiB of VRAM is free (need 3.5). Stop the local worker first.")])
def test_a_held_lock_or_low_vram_is_a_clean_refusal(bench, capsys, exc):
    def factory(args, need_engine):
        raise exc

    code = cli.main(["run", "--mode", "smoke", "--name", "smoke-locked"], factory=factory)
    out = capsys.readouterr()
    assert code == 2 and "Traceback" not in out.err
    j = json.loads(out.out.strip().splitlines()[-1])
    assert j["error"] == type(exc).__name__ and "stop the local worker" in j["message"].lower()


def test_the_real_lock_message_says_stop_the_local_worker(tmp_path):
    with gpu.GpuLock(tmp_path / "gpu.lock"):
        with pytest.raises(gpu.GpuLockHeld, match="(?i)stop the local worker"):
            gpu.GpuLock(tmp_path / "gpu.lock").acquire()


# ------------------------------------------------------------------ 4. Sample.pass may be null
def test_the_staged_summary_round_trips_through_the_contract_model(run3, tmp_path):
    from clipcart_bench.ledger import read_state, write_json_atomic

    st = read_state(run3)
    st["config"]["mode"] = "quick"
    write_json_atomic(run3 / "run.json", st)
    staged = publish.stage(run3, tmp_path)["summary"]
    assert staged["samples"][0]["faceMethod"] == "reference" and staged["samples"][0]["pass"] is None
    assert BenchmarkRun.model_validate(staged).model_dump(by_alias=True, mode="json") == staged
    assert json.loads((run3 / "summary.json").read_text()) == staged


# ------------------------------------------------------------------ 5. consent statement is not stored
SECRET = "Firstname Middlename-Lastname"


def test_subjects_add_keeps_a_stub_not_the_signed_statement_and_withdraw_works(bench, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(cli, "cpu_models", lambda: (bf.PoseFaces(bf.fakes.FakeWorld()), bf.FakeSFace()))
    monkeypatch.setattr(cli, "load_calibration", lambda mode: (wf.provisional_threshold(), None))
    photos = tmp_path / "photos"
    photos.mkdir()
    yaws = [0, 15, -15, 20, -20, 25, -25, 30, -30, 14, -14, 18, -18, 22]
    for k in range(14):
        (photos / f"p{k:02d}.webp").write_bytes(bf.fake_photo(21, 100 * k, yaw=yaws[k]))
    consent = tmp_path / "consent.json"
    consent.write_text(json.dumps({"subjectCode": "S101", "scope": "public-numbers", "date": "2026-12-02",
                                   "statement": f"I, {SECRET}, agree that the bench uses my photos."}))
    assert bench.main(["subjects", "add", "--code", "S101", "--dir", str(photos), "--consent", str(consent),
                       "--descriptor", "a person in their 30s"]) == 0
    stored = [p for p in bench.home.rglob("*") if p.is_file() and SECRET.encode() in p.read_bytes()]
    assert stored == []
    stub = json.loads((bench.home / "subjects-private" / "consent" / "S101.json").read_text())
    assert set(stub) == {"subjectCode", "scope", "date", "sha256"} and stub["scope"] == "public-numbers"
    assert cli.scopes_today()["S101"] == "public-numbers"
    capsys.readouterr()
    assert bench.main(["subjects", "withdraw", "--code", "S101"]) == 0
    assert cli.scopes_today().get("S101", "local") == "local"
    assert bench.main(["subjects", "withdraw", "--code", "S01"]) == 2  # synthetic subjects have no consent


def test_an_edited_stub_counts_as_withdrawn(tmp_path):
    rec_ = sj.ConsentRecord("S101", "public-numbers", "2026-12-02", "a" * 64)
    p = store.write_consent_stub(tmp_path, rec_)
    entry = {"code": "S101", "kind": "consented", "status": "accepted", "consentScope": "public-numbers",
             "consentSha256": "a" * 64}
    (tmp_path / "priv.json").write_text(json.dumps({"subjects": [entry]}))
    assert store.current_scopes(None, tmp_path / "priv.json", tmp_path)["S101"] == "public-numbers"
    d = json.loads(p.read_text())
    d["scope"] = "public-images"  # widened by hand
    p.write_text(json.dumps(d))
    assert store.current_scopes(None, tmp_path / "priv.json", tmp_path)["S101"] == "local"


# ------------------------------------------------------------------ 6. calibration width exactly 0.08
def _two_level_pool(low, high, n=24, high_pairs=((0, 1), (2, 3), (4, 5)), dim=32):
    g = np.full((n, n), low)
    for i, j in high_pairs:
        g[i, j] = g[j, i] = high
    np.fill_diagonal(g, 1.0)
    vecs = np.zeros((n, dim))
    vecs[:, :n] = np.linalg.cholesky(g)
    return {f"C{i:03d}": [vecs[i].copy() for _ in range(4)] for i in range(n)}


def test_a_tau_ci_width_of_exactly_008_passes_and_009_fails():
    ok = cal.calibrate(_two_level_pool(0.30, 0.38), b=2000)
    assert ok.tau_ci95 == (0.3, 0.38) and not any("CI width" in p for p in ok.problems)
    bad = cal.calibrate(_two_level_pool(0.30, 0.39), b=2000)
    assert any("CI width" in p for p in bad.problems)


# ------------------------------------------------------------------ 7. warning on the unrounded floorFar
def test_threshold_warning_uses_the_unrounded_floor_far():
    subs = ("S01", "S02", "S03", "S04")
    others = [f"X{k:04d}" for k in range(5000)]
    data, left = {}, 2401  # 2401 / 80000 = 0.0300125 > 3 %
    for s_ in subs:
        for p in ("closeup-1", "profile-1"):
            for sd in (1001, 2002):
                for m in ("instantid", "prompt_only"):
                    h = 0
                    if m == "instantid":
                        h, left = min(left, 151), left - min(left, 151)
                    r = rec(s_, p, m, sd, other={o: (0.9 if k < h else 0.0) for k, o in enumerate(others)})
                    data[r["key"]] = r
    meta = {c: {"kind": "synthetic", "scope": "public-images", "ceiling": 0.7} for c in (*subs, *others)}
    conf = make_config("quick", subjects=subs, prompt_ids=("closeup-1", "profile-1"), seeds=(1001, 2002))
    s = build_summary(data, conf, subjects=meta, threshold=TH, state=STATE, b=20)
    inst = next(x for x in s.leaderboard if x.face_method == "instantid")
    assert inst.floor_far == pytest.approx(0.03, abs=1e-4) and s.threshold.warning is True


# ------------------------------------------------------------------ NaN / inf never surface
def test_non_finite_scores_are_left_out_never_averaged():
    m = mx.make_metrics(0.3)
    rows = [mx.ImageRow("S01", "synthetic", "p", "c", "x", 1, "succeeded", face_detected=True, arcface=float("nan"),
                        clip=float("inf"), other_scores={"S02": float("nan"), "S03": 0.1}),
            mx.ImageRow("S01", "synthetic", "p", "c", "x", 2, "succeeded", face_detected=True, arcface=0.5, clip=20.0)]
    assert mx.ratio(rows, m["arcfaceMean"]) == 0.5 and mx.ratio(rows, m["clipMean"]) == 20.0
    assert mx.ratio(rows, m["floor"]) == pytest.approx(0.1)


@pytest.mark.parametrize("bad", [np.nan, np.inf])
def test_crossed_bootstrap_never_returns_a_non_finite_point(bad):
    num = {"a": np.ones((4, 3))}
    num["a"][0, 0] = bad
    r = stats.crossed_bootstrap(num, {"a": np.ones((4, 3))}, b=50)
    e = r.estimates["a"]
    assert e.value is None and "no_data" in e.flags
    assert e.ci95 is None or all(math.isfinite(x) for x in e.ci95)


def test_a_refused_restage_removes_the_earlier_staged_thumbs(run3, tmp_path):
    from clipcart_bench.ledger import read_state, write_json_atomic

    st = read_state(run3)
    st["config"]["mode"] = "quick"
    write_json_atomic(run3 / "run.json", st)
    publish.stage(run3, tmp_path)
    dest = tmp_path / publish.WEB_PUBLIC / "e2e-bench-fix"
    assert any(dest.iterdir())
    with pytest.raises(publish.PublishError, match="public subjects"):
        publish.stage(run3, tmp_path, scopes_now={"S01": "public-images"})  # S02, S03 withdrawn
    assert not dest.exists()
