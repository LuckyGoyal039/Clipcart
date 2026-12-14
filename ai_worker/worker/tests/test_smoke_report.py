"""T3 (opt-in, free): assertions over the report.json of ONE paid smoke round.

    uv run --frozen pytest -m smoke_report --smoke-report m0-output/smoke-<ts>/report.json

The pytest run itself never calls Modal; testers can run it against the owner's shared report.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

pytestmark = pytest.mark.smoke_report


@pytest.fixture(scope="module")
def report(request) -> dict:
    path = request.config.getoption("--smoke-report")
    if not path:
        pytest.skip("pass --smoke-report PATH (a report.json from `clipcart-m0 smoke --confirm-spend`)")
    return json.loads(Path(path).read_text(encoding="ascii"))


@pytest.fixture(scope="module")
def cases(report) -> dict:
    return {c["id"]: c for c in report["cases"]}


def _ok(case):
    assert case.get("ran") and case["status"] == "succeeded" and case["exitCode"] == 0, case.get("error")
    return case["result"]


def test_report_is_a_real_complete_round(report, cases):
    assert report["kind"] == "clipcart-m0-smoke"
    assert report["pipeline"] == "real" and report["gpuType"] == "A10"
    assert report["aborted"] is None
    assert list(cases) == ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"]
    assert report["sessionMs"] <= report["sessionCapS"] * 1000 + 60_000


def test_g1_cold_identity(cases):
    r = _ok(cases["G1"])
    assert r["faceDetected"] is True and r["scores"]["arcface"] >= 0.30
    assert r["timings"]["coldStartMs"] > 0
    assert r["gpuType"] == "A10" and r["pipeline"] == "real"


def test_g2_warm_and_reproducible(report, cases):
    r = _ok(cases["G2"])
    assert r["timings"]["coldStartMs"] == 0
    c = report["comparisons"]["G1_vs_G2"]
    assert c["sameShape"] and c["arcfaceDelta"] <= 0.02 and c["meanAbsDiff255"] <= 2.0


def test_g3_reported_only(cases):
    r = _ok(cases["G3"])
    assert r["settings"]["identityStrength"] == 0.0


def test_g4_no_leak_after_g3(report, cases):
    _ok(cases["G4"])
    c = report["comparisons"]["G1_vs_G4"]
    assert c["sameShape"] and c["arcfaceDelta"] <= 0.02 and c["meanAbsDiff255"] <= 2.0


def test_g5_largest_size_headroom(cases):
    r = _ok(cases["G5"])
    assert r["settings"]["width"] == 1216 and r["settings"]["steps"] == 50
    assert r["diagnostics"]["peakVramMb"] < 22_000
    if r["timings"]["stagesMs"]["generate"] > 90_000:
        pytest.fail("R-13: generate > 90 s at 1216^2 x 50; consider SDPA for non-IP processors")


def test_g6_portrait_kps_mapping(cases):
    r = _ok(cases["G6"])
    assert r["image"]["width"] == 832 and r["image"]["height"] == 1216 and r["faceDetected"] is True


def test_g7_no_face_is_null(cases):
    r = _ok(cases["G7"])
    if not r["faceDetected"]:
        assert r["scores"]["arcface"] is None


def test_g8_remote_no_face(cases):
    c = cases["G8"]
    assert c["exitCode"] == 13 and c["error"]["code"] == "NO_FACE_IN_REFERENCE"
    assert "generate" not in c["timings"].get("stagesMs", {}) and c["timings"]["runMs"] < 2_000


def test_g9_local_rescore(cases):
    c = cases["G9"]
    if not c.get("ran"):
        pytest.skip(c.get("why", "G9 skipped"))
    assert abs(c["localArcfaceA"] - c["remoteArcface"]) <= 0.005
    assert c["localArcfaceB"] <= c["localArcfaceA"] - 0.10


def test_g10_remote_validation(cases):
    c = cases["G10"]
    assert c["exitCode"] == 10 and c["error"]["errors"][0]["path"] == "settings.steps"
