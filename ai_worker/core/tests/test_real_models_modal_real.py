"""REAL calls to the deployed Modal app `clipcart-real-models`. Opt-in only; costs money (a few cents).

Run:  set CLIPCART_REAL_MODELS=1 && pytest -m modal_real core/tests/test_real_models_modal_real.py
Needs `modal deploy ai_worker/real_models/rm_app.py` and the weights (fetch_ltx / fetch_kokoro / fetch_ditto).
Skipped by default (addopts excludes modal_real) and in CI. Each case runs ai_worker/real_models/smoke.py in a
subprocess, because this test session's socket guard blocks network in-process.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

import imgutil

pytestmark = [
    pytest.mark.modal_real,
    pytest.mark.skipif(os.environ.get("CLIPCART_REAL_MODELS") != "1", reason="needs CLIPCART_REAL_MODELS=1"),
    pytest.mark.timeout(900),
]

SMOKE = Path(__file__).resolve().parents[2] / "real_models" / "smoke.py"


def _smoke(*args: str) -> dict:
    proc = subprocess.run([sys.executable, str(SMOKE), *args], capture_output=True, text=True, timeout=880,
                          env={**os.environ, "HF_HUB_OFFLINE": "1"})
    lines = [ln for ln in proc.stdout.splitlines() if ln.startswith("{")]
    assert lines, proc.stderr[-2000:]
    report = json.loads(lines[-1])
    assert report.get("ok"), report
    return report


def test_ltx_two_second_small_clip(tmp_path: Path) -> None:
    src = tmp_path / "face.png"
    src.write_bytes(imgutil.face_png(512, 512, seed=3))
    out = tmp_path / "out.mp4"
    r = _smoke("ltx", "--image", str(src), "--seconds", "2", "--long-side", "512", "--out", str(out))
    probe = r["probe"]
    assert (probe["codec"], probe["pix_fmt"], probe["width"], probe["height"], probe["frames"]) == (
        "h264", "yuv420p", 512, 512, 49)


def test_kokoro_hello(tmp_path: Path) -> None:
    out = tmp_path / "hi.wav"
    r = _smoke("kokoro", "--text", "Hello there, this is a test.", "--voice", "en_us_male", "--out", str(out))
    assert r["audio"]["sample_rate"] == 24000 and 800 <= r["audio"]["duration_ms"] <= 6000
