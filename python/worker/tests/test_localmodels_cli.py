"""T2 (opt-in, free): CLI dry runs WITH local face models. The optional local face check runs on the
laptop, so a blank reference stops at exit 13 and fixture A reaches the gate (14) or the dry run (15).
Zero Modal imports on every path."""

from __future__ import annotations

import io
from pathlib import Path

import pytest
from PIL import Image

import clihelp
from clipcart_worker import gate

pytestmark = [pytest.mark.localmodels, pytest.mark.timeout(600)]


class PaidProbeBackend:
    pipeline = "real"
    paid = True
    gpu_type = "A10"

    def session(self):
        raise AssertionError("a paid session was opened on a free path")


@pytest.fixture
def blank_ref(tmp_path) -> Path:
    p = tmp_path / "blank.png"
    buf = io.BytesIO()
    Image.new("RGB", (512, 512), (128, 128, 128)).save(buf, format="PNG")
    p.write_bytes(buf.getvalue())
    return p


def test_blank_reference_stops_locally_at_13(run_main, local_models, blank_ref, tmp_path, no_modal):
    code, p = run_main(["generate", "--ref", str(blank_ref), "--prompt", "portrait", "--confirm-spend",
                        "--out", str(tmp_path / "o")], PaidProbeBackend())
    no_modal()
    assert code == 13 and p["error"]["code"] == "NO_FACE_IN_REFERENCE" and p["error"]["details"] == {"cause": "none"}


def test_fixture_a_passes_local_check_then_gate_14(run_main, local_models, fixture_paths, tmp_path, no_modal):
    code, p = run_main(["generate", "--ref", str(fixture_paths["a"]), "--prompt", "portrait", "--confirm-spend",
                        "--out", str(tmp_path / "o")], PaidProbeBackend())
    no_modal()
    assert code == 14 and "local_face_check_skipped" not in p["warnings"]


def test_fixture_a_dry_run_15(run_main, local_models, fixture_paths, tmp_path, monkeypatch, no_modal):
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)  # the env var itself is never set
    code, p = run_main(["generate", "--ref", str(fixture_paths["a"]), "--prompt", "portrait",
                        "--out", str(tmp_path / "o")], PaidProbeBackend())
    no_modal()
    assert code == 15 and p["error"]["reason"] == "spend_not_confirmed" and p["worstCaseCostUsd"] == "0.274924"
    assert "local_face_check_skipped" not in p["warnings"]


@pytest.mark.cli
def test_real_entry_with_local_models(local_models, fixture_paths, blank_ref, tmp_path):
    work = tmp_path / "w"
    work.mkdir()
    r = clihelp.run_subprocess(clihelp.real_cli_cmd("generate", "--ref", str(blank_ref), "--prompt", "p"),
                               cwd=work, models_dir=local_models)
    assert r.code == 13 and r.json["error"]["details"]["cause"] == "none"
    r = clihelp.run_subprocess(clihelp.real_cli_cmd("generate", "--ref", str(fixture_paths["a"]), "--prompt", "p"),
                               cwd=work, models_dir=local_models)
    assert r.code == 14 and "local_face_check_skipped" not in r.json["warnings"]


def test_fake_cli_with_fixtures_and_real_local_check(local_models, fixture_paths, tmp_path):
    work = tmp_path / "w"
    work.mkdir()
    r = clihelp.run_subprocess(clihelp.fake_cli_cmd("generate", "--ref", str(fixture_paths["a"]), "--prompt", "portrait",
                                                    "--seed", "42", "--steps", "2", "--out", str(work / "o")),
                               cwd=work, models_dir=local_models)
    assert r.code == 0 and r.json["result"]["pipeline"] == "fake"
