"""The smoke runner's mechanics (G1-G10 in one session, abort rules, session cap, report) driven by
the fake backend. The real round is paid (Phase B); this proves the runner itself for free."""

from __future__ import annotations

import json
from pathlib import Path

import fake_cli
import imgutil
from clipcart_worker import cli

IDS = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"]


def fixtures():
    return imgutil.face_webp(512, 512, seed=21), imgutil.face_webp(512, 512, seed=22)


def test_full_round_with_fakes(tmp_path):
    backend = fake_cli.LocalBackend()
    fa, fb = fixtures()
    report = cli.run_smoke(backend, fa, fb, tmp_path / "smoke")
    assert backend.sessions == 1, "all cases run in ONE session (one container)"
    assert [c["id"] for c in report["cases"]] == IDS
    by = {c["id"]: c for c in report["cases"]}
    for gid in ("G1", "G2", "G3", "G4", "G5", "G6", "G7"):
        assert by[gid]["status"] == "succeeded" and by[gid]["exitCode"] == 0, gid
        assert Path(by[gid]["imagePath"]).is_file()
    assert by["G5"]["result"]["settings"]["width"] == 1216 and by["G5"]["result"]["settings"]["steps"] == 50
    assert by["G6"]["result"]["image"]["width"] == 832 and by["G6"]["result"]["image"]["height"] == 1216
    assert by["G7"]["result"]["faceDetected"] is False and by["G7"]["result"]["scores"]["arcface"] is None
    assert by["G8"]["exitCode"] == 13 and "generate" not in by["G8"]["timings"]["stagesMs"]
    assert by["G10"]["exitCode"] == 10 and by["G10"]["error"]["errors"][0]["path"] == "settings.steps"
    assert by["G9"]["ran"] is False and "local face models absent" in by["G9"]["why"]
    cmp = report["comparisons"]
    assert cmp["G1_vs_G2"]["bitwiseEqual"] is True and cmp["G1_vs_G2"]["arcfaceDelta"] == 0
    assert cmp["G1_vs_G4"]["bitwiseEqual"] is True
    assert report["pipeline"] == "fake" and report["gpuType"] is None and report["aborted"] is None
    on_disk = json.loads((tmp_path / "smoke" / "report.json").read_text(encoding="ascii"))
    assert on_disk == report
    # identityStrength 0 is reported (G3), never gated.
    assert by["G3"]["result"]["settings"]["identityStrength"] == 0.0


def test_abort_on_weights_missing(tmp_path):
    fa, fb = fixtures()
    report = cli.run_smoke(fake_cli.LocalBackend("weights_missing"), fa, fb, tmp_path / "s")
    by = {c["id"]: c for c in report["cases"]}
    assert by["G1"]["exitCode"] == 30
    assert report["aborted"].startswith("aborted after G1")
    assert all(by[g]["ran"] is False for g in ("G2", "G3", "G8", "G10"))


def test_abort_on_modal_auth_and_error(tmp_path):
    fa, fb = fixtures()
    for fault, exit_code in (("modal_auth", 36), ("modal_error", 38)):
        report = cli.run_smoke(fake_cli.LocalBackend(fault), fa, fb, tmp_path / fault)
        assert report["cases"][0]["exitCode"] == exit_code and report["aborted"]
        assert report["cases"][1]["ran"] is False


def test_non_abort_errors_continue(tmp_path):
    fa, fb = fixtures()
    report = cli.run_smoke(fake_cli.LocalBackend("oom"), fa, fb, tmp_path / "s")
    assert report["aborted"] is None
    assert all(c["ran"] for c in report["cases"] if c["id"] != "G9")


def test_session_cap(tmp_path):
    fa, fb = fixtures()
    t = [0.0]

    def clock():
        t[0] += 200.0  # each clock read moves 200 s
        return t[0]

    report = cli.run_smoke(fake_cli.LocalBackend(), fa, fb, tmp_path / "s", clock=clock)
    ran = [c["id"] for c in report["cases"] if c.get("ran")]
    assert 0 < len(ran) < 9
    assert any(c.get("why") == "session cap reached" for c in report["cases"])


def test_smoke_command_with_fake_backend(run_main, tmp_path, monkeypatch):
    fx = tmp_path / "fx"
    fx.mkdir()
    fa, fb = fixtures()
    (fx / cli.FIXTURE_A).write_bytes(fa)
    (fx / cli.FIXTURE_B).write_bytes(fb)
    monkeypatch.setattr(cli, "FIXTURES_DIR", fx)
    code, p = run_main(["smoke", "--out", str(tmp_path / "round")], fake_cli.LocalBackend())
    assert code == 0 and p["pipeline"] == "fake" and p["worstCaseCostUsd"] == "0.000000"
    assert Path(p["reportPath"]).is_file()
    code, p = run_main(["smoke", "--out", str(tmp_path / "round")], fake_cli.LocalBackend())
    assert code == 12  # --out collision
    code, p = run_main(["smoke", "--out", str(tmp_path / "round2")], fake_cli.LocalBackend("weights_missing"))
    assert code == 30 and Path(p["reportPath"]).is_file()
