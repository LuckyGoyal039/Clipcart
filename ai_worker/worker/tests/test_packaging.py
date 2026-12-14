"""Packaging: export/lock drift, the fake/real boundary, licence notices, secret hygiene."""

from __future__ import annotations

import importlib.util
import re
import subprocess
from pathlib import Path

import pytest

import clihelp

PYTHON_DIR = clihelp.PYTHON_DIR
REPO_DIR = PYTHON_DIR.parent
REQ = PYTHON_DIR / "worker" / "requirements.modal.txt"
EXPORT_ARGS = ["export", "--frozen", "--offline", "--package", "clipcart-worker", "--no-dev", "--no-emit-workspace",
               "--no-emit-package", "modal"]


def _content_lines(text: str) -> list[str]:
    return [ln.rstrip() for ln in text.splitlines() if ln.strip() and not ln.lstrip().startswith("#")]


@pytest.mark.timeout(120)
def test_requirements_modal_txt_matches_a_fresh_export():
    proc = subprocess.run([clihelp.uv_exe(), *EXPORT_ARGS], cwd=str(PYTHON_DIR), capture_output=True, timeout=110)
    assert proc.returncode == 0, proc.stderr.decode(errors="replace")
    fresh = _content_lines(proc.stdout.decode("utf-8"))
    committed = _content_lines(REQ.read_text(encoding="utf-8"))
    assert committed == fresh, "worker/requirements.modal.txt drifted from uv.lock; re-run the export (README, M0)"


def test_requirements_content():
    names = {m.group(1).lower() for m in re.finditer(r"^([A-Za-z0-9_.\-]+)==", REQ.read_text(encoding="utf-8"), re.M)}
    assert {"torch", "diffusers", "onnxruntime", "opencv-python-headless", "insightface", "numpy"} <= names
    assert not names & {"modal", "clipcart-core", "clipcart-worker", "opencv-python", "onnxruntime-gpu", "pytest", "pytest-timeout"}
    assert "--hash=sha256:" in REQ.read_text(encoding="utf-8")


@pytest.mark.parametrize("pkg", ["clipcart_core", "clipcart_worker"])
def test_no_fakes_or_tests_inside_shipped_packages(pkg):
    root = Path(importlib.util.find_spec(pkg).origin).parent
    for p in root.rglob("*"):
        rel = p.relative_to(root).as_posix().lower()
        assert not re.search(r"(^|/)(fake[^/]*|tests?|conftest|test_[^/]*)(\.py)?$", rel), rel
    for p in root.rglob("*.py"):
        text = p.read_text(encoding="utf-8")
        assert "import fakes" not in text and "from fakes" not in text and "fake_cli" not in text, p
        assert "CLIPCART_FAKE" not in text, p


@pytest.mark.parametrize("module", ["fakes", "fake_cli", "tiny_pipeline"])
def test_fakes_not_importable_from_packages(module):
    for pkg in ("clipcart_core", "clipcart_worker"):
        assert importlib.util.find_spec(f"{pkg}.{module}") is None


def test_light_modules_do_not_import_heavy_ones():
    code = (
        "import sys\n"
        "import clipcart_core.request, clipcart_core.images, clipcart_core.errors, clipcart_core.pricing, "
        "clipcart_core.timing, clipcart_core.geometry, clipcart_core.scoring, clipcart_core.job, clipcart_core.weights, "
        "clipcart_worker.cli, clipcart_worker.config, clipcart_worker.exit_codes, clipcart_worker.gate\n"
        "heavy = [m for m in ('torch', 'diffusers', 'transformers', 'insightface', 'onnxruntime', 'cv2', 'modal') if m in sys.modules]\n"
        "print(','.join(heavy))\n"
    )
    import sys

    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, timeout=60, cwd=str(PYTHON_DIR))
    assert proc.returncode == 0, proc.stderr.decode(errors="replace")
    assert proc.stdout.decode().strip() == ""


def test_third_party_notices_cover_every_model_row():
    text = (REPO_DIR / "THIRD_PARTY_NOTICES.md").read_text(encoding="utf-8")
    from clipcart_core import weights

    for needle in (
        weights.SDXL_REPO, weights.SDXL_REV, weights.VAE_REPO, weights.VAE_REV, weights.INSTANTID_REPO, weights.INSTANTID_REV,
        "antelopev2.zip", "buffalo_l.zip", weights.MANIFEST.archives[0].sha256, weights.MANIFEST.archives[1].sha256,
        "96d2f5aeba0f0f5ee7e9ea6612d14b0a5c99150129e68f5b4c192a96596f511a",
        "research purposes only", "Non-commercial research purposes only", "Open RAIL++-M", "Apache-2.0", "MIT",
        "scrfd_10g_bnkps.onnx", "glintr100.onnx", "w600k_r50.onnx",
    ):
        assert needle in text, needle


def test_vendor_notice_present():
    notice = (PYTHON_DIR / "core" / "src" / "clipcart_core" / "vendor" / "NOTICE.md").read_text(encoding="utf-8")
    assert "v0.43.0" in notice and "unmodified" in notice and "Apache" in notice
    assert "96d2f5aeba0f0f5ee7e9ea6612d14b0a5c99150129e68f5b4c192a96596f511a" in notice


def test_gitignore_and_attributes():
    assert "m0-output/" in (REPO_DIR / ".gitignore").read_text(encoding="utf-8").splitlines()
    assert "ai_worker/core/src/clipcart_core/vendor/*.py -text" in (REPO_DIR / ".gitattributes").read_text(encoding="utf-8")


def test_secret_hygiene_in_python_tree():
    pattern = re.compile(r"npg_[A-Za-z0-9]{6,}|postgres(ql)?://[^\s\"']+@|\bak-[A-Za-z0-9]{20,}|\bas-[A-Za-z0-9]{20,}")
    for p in PYTHON_DIR.rglob("*"):
        if p.is_dir() or p.suffix not in {".py", ".toml", ".txt", ".md", ".json", ".yaml", ".yml", ".cfg", ".ini"}:
            continue
        if any(part in {".venv", "__pycache__", "m0-output"} for part in p.parts):
            continue
        assert not pattern.search(p.read_text(encoding="utf-8", errors="replace")), p
    src = (PYTHON_DIR / "worker" / "src" / "clipcart_worker" / "modal_app.py").read_text(encoding="utf-8")
    assert "Secret" not in src and "secrets=" not in src  # M0 attaches no Modal Secret


def test_gate_env_var_never_read_from_dotenv():
    for p in (PYTHON_DIR / "worker" / "src").rglob("*.py"):
        text = p.read_text(encoding="utf-8")
        assert "dotenv" not in text and ".env.local" not in text, p
