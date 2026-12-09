"""The owner's provisional override of a failed calibration gate: explicit, recorded, never a loosened
gate. `calibrate --accept-provisional --reason ...` keeps a failed gate's tau as PROVISIONAL, and every
run on it says so in its summaries. Fakes only, no weights, no GPU."""

from __future__ import annotations

import json

import pytest

import benchfakes as bf
import fakes
from clipcart_bench import calibrate as cal
from clipcart_bench import cli
from clipcart_bench import workflows as wf

REASON = ("Synthetic SDXL faces have heavy-tailed impostor similarity; CI width did not shrink from 30 to 42 "
          "identities (0.100 both).")


def failed_record() -> dict:
    def metric(name: str, tau: float, ci: list[float], problems: list[str]) -> dict:
        return {"metric": name, "tau": tau, "tau_ci95": ci, "far_target": 0.01, "far_observed": 0.0099,
                "far_observed_ci95": [0.0016, 0.0231], "tar_ceiling": 1.0, "tar_ceiling_ci95": [1.0, 1.0],
                "n_identities": 42, "n_impostor": 6888, "n_genuine": 42, "gallery_k": 3, "bootstrap": {},
                "problems": problems, "passed": not problems}

    return {"version": "cal-v1", "passed": False, "status": "failed",
            "pool": {"recipe": "siblings", "identitiesMade": 48, "toppedUp": True},
            "arcface": metric("arcface", 0.4885, [0.4295, 0.5293], ["tau CI width 0.100 > 0.08"]),
            "sface": metric("sface", 0.62, [0.5673, 0.6547], ["tau CI width 0.087 > 0.08"])}


# ------------------------------------------------------------------ the record
def test_accepting_writes_status_reason_date_owner_and_the_failed_checks():
    rec = wf.accept_provisional(failed_record(), reason=REASON, date="2026-12-09")
    assert rec["status"] == "provisional" and rec["passed"] is False  # the gate itself still failed
    o = rec["override"]
    assert o["approvedBy"] == "owner" and o["date"] == "2026-12-09" and o["reason"] == REASON
    assert o["failedChecks"]["arcface"] == ["tau CI width 0.100 > 0.08"]
    assert o["failedChecks"]["sface"] == ["tau CI width 0.087 > 0.08"]
    assert o["tauCiWidth"] == {"arcface": 0.0998, "sface": 0.0874} and o["maxTauCiWidth"] == cal.MAX_TAU_CI_WIDTH
    assert wf.calibration_status(rec) == "provisional"


@pytest.mark.parametrize("reason", ["", "   ", None])
def test_a_reason_is_required(reason):
    with pytest.raises(ValueError, match="--reason"):
        wf.accept_provisional(failed_record(), reason=reason, date="2026-12-09")  # type: ignore[arg-type]


def test_a_passed_gate_cannot_be_turned_provisional():
    rec = {**failed_record(), "passed": True, "status": "passed"}
    with pytest.raises(ValueError, match="gate passed"):
        wf.accept_provisional(rec, reason=REASON, date="2026-12-09")


def test_status_needs_a_complete_override():
    assert wf.calibration_status(failed_record()) == "failed"
    assert wf.calibration_status({**failed_record(), "status": "provisional"}) == "failed"  # no override
    rec = wf.accept_provisional(failed_record(), reason=REASON, date="2026-12-09")
    assert wf.calibration_status({**rec, "override": {**rec["override"], "reason": " "}}) == "failed"
    assert wf.calibration_status({**rec, "passed": True}) == "failed"  # passed AND provisional is a forgery
    assert wf.calibration_status({"passed": True, "arcface": {}}) == "passed"  # records from before statuses


def test_threshold_carries_status_widths_and_override():
    th = wf.threshold_from_record(wf.accept_provisional(failed_record(), reason=REASON, date="2026-12-09"))
    assert th["calibrationStatus"] == "provisional" and th["provisional"] is False
    assert th["tauCiWidth"] == {"arcface": 0.0998, "sface": 0.0874} and th["maxTauCiWidth"] == 0.08
    assert th["calibrationOverride"] == {"reason": REASON, "date": "2026-12-09", "approvedBy": "owner"}
    with pytest.raises(ValueError, match="failed calibration"):
        wf.threshold_from_record(failed_record())
    assert wf.provisional_threshold()["calibrationStatus"] == "none"


# ------------------------------------------------------------------ the command line
@pytest.fixture
def calcli(monkeypatch, tmp_path):
    from test_bench_calibration_siblings import SibMaker

    monkeypatch.setenv("CLIPCART_BENCH_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(cli, "CAL_FILE", tmp_path / "cal-v1.json")

    def factory(args, need_engine):
        return cli.Runtime(engine=None, faces=bf.PoseFaces(fakes.FakeWorld()), gpu_type="fake", sface=bf.FakeSFace(),
                           maker_factory=lambda with_ipa: SibMaker())

    return (lambda argv: cli.main(argv, factory=factory)), tmp_path / "cal-v1.json"


def last_json(capsys) -> dict:
    return json.loads(capsys.readouterr().out.strip().splitlines()[-1])


def test_cli_failed_gate_exits_2_and_the_override_needs_the_flag_and_a_reason(calcli, capsys, monkeypatch):
    main, cal_file = calcli
    monkeypatch.setattr(cal, "MAX_TAU_CI_WIDTH", 0.0)  # no fake pool can pass: make + top-up, then fail
    assert main(["calibrate", "--make", "--b", "200"]) == 2
    out = last_json(capsys)
    assert out["status"] == "failed" and out["identitiesMade"] == 48
    with pytest.raises(cli.Refused, match="did not pass"):
        cli.load_calibration("quick")
    # the override is never implied: --reason alone, the flag without a reason, or with --make are refused
    assert main(["calibrate", "--reason", REASON]) == 2 and "goes with --accept-provisional" in last_json(capsys)["message"]
    assert main(["calibrate", "--accept-provisional"]) == 2 and "--reason" in last_json(capsys)["message"]
    assert main(["calibrate", "--accept-provisional", "--reason", "  "]) == 2
    assert main(["calibrate", "--make", "--accept-provisional", "--reason", REASON]) == 2
    assert json.loads(cal_file.read_text())["status"] == "failed"
    # the owner's decision, recorded
    assert main(["calibrate", "--b", "200", "--accept-provisional", "--reason", REASON, "--date", "2026-12-09"]) == 0
    out = last_json(capsys)
    assert out["status"] == "provisional" and out["passed"] is False
    saved = json.loads(cal_file.read_text())
    assert saved["override"]["reason"] == REASON and saved["override"]["date"] == "2026-12-09"
    th, sha = cli.load_calibration("quick")
    assert th["calibrationStatus"] == "provisional" and sha == th["calibrationSha256"]
    # recomputing WITHOUT the flag goes back to the honest result: failed, exit 2
    assert main(["calibrate", "--b", "200"]) == 2 and last_json(capsys)["status"] == "failed"


def test_cli_a_passing_gate_stays_passed_and_refuses_the_override(calcli, capsys):
    main, cal_file = calcli
    assert main(["calibrate", "--make", "--b", "200"]) == 0
    assert last_json(capsys)["status"] == "passed"
    assert main(["calibrate", "--b", "200", "--accept-provisional", "--reason", REASON]) == 2
    assert "gate passed" in last_json(capsys)["message"]
    assert json.loads(cal_file.read_text())["status"] == "passed"


# ------------------------------------------------------------------ into every summary
def test_provisional_status_flows_into_both_summaries_and_the_report(bench, capsys, tmp_path, monkeypatch):
    cal_file = tmp_path / "cal-prov.json"
    cal_file.write_text(json.dumps(wf.accept_provisional(failed_record(), reason=REASON, date="2026-12-09")))
    monkeypatch.setattr(cli, "CAL_FILE", cal_file)
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-prov", "--no-warmup"]) == 0
    run = bench.home / "runs" / "smoke-prov"
    for name in ("summary.json", "summary-local.json"):
        s = json.loads((run / name).read_text())
        th = s["threshold"]
        assert th["calibrationStatus"] == "provisional" and th["provisional"] is False
        assert th["tauCiWidth"] == {"arcface": 0.0998, "sface": 0.0874} and th["maxTauCiWidth"] == 0.08
        assert th["calibrationOverride"]["approvedBy"] == "owner" and "provisional_calibration" in s["flags"]
    capsys.readouterr()
    assert bench.main(["report", "smoke-prov"]) == 0
    assert "calibration PROVISIONAL" in capsys.readouterr().err


def test_a_failed_calibration_still_stops_every_run(bench, capsys, tmp_path, monkeypatch):
    cal_file = tmp_path / "cal-failed.json"
    cal_file.write_text(json.dumps(failed_record()))
    monkeypatch.setattr(cli, "CAL_FILE", cal_file)
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-failed", "--no-warmup"]) == 2
    assert "did not pass its gate" in last_json(capsys)["message"]


def test_a_passed_calibration_says_passed(bench, tmp_path, monkeypatch):
    rec = failed_record()
    rec = {**rec, "passed": True, "status": "passed",
           "arcface": {**rec["arcface"], "tau_ci95": [0.45, 0.52], "problems": [], "passed": True}}
    cal_file = tmp_path / "cal-ok.json"
    cal_file.write_text(json.dumps(rec))
    monkeypatch.setattr(cli, "CAL_FILE", cal_file)
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-ok", "--no-warmup"]) == 0
    s = json.loads((bench.home / "runs" / "smoke-ok" / "summary.json").read_text())
    assert s["threshold"]["calibrationStatus"] == "passed" and s["threshold"]["calibrationOverride"] is None
    assert "provisional_calibration" not in s["flags"]
