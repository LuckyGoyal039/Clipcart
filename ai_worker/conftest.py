"""Root pytest configuration for every tier (T0-T3).

- Offline env is set before anything imports huggingface_hub/transformers.
- The socket guard (core/tests/netguard.py) is installed for the whole session; any non-loopback
  connect or DNS lookup fails the test that made it, even if the code under test swallowed the error.
- Every test gets CLIPCART_MODELS_DIR pointing at an EMPTY tmp dir and CLIPCART_ALLOW_PAID unset,
  so a test that silently needs weights, or the paid gate, fails.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

def _real_models_dir() -> Path:
    """The owner's local models dir, captured BEFORE any test points CLIPCART_MODELS_DIR elsewhere.
    Only T2 (`-m localmodels`) tests ever see it."""
    env = os.environ.get("CLIPCART_MODELS_DIR")
    if env:
        return Path(env)
    local = os.environ.get("LOCALAPPDATA")
    return Path(local) / "clipcart" / "models" if local else Path.home() / ".cache" / "clipcart" / "models"


REAL_MODELS_DIR = _real_models_dir()

for _k, _v in {
    "HF_HUB_OFFLINE": "1",
    "TRANSFORMERS_OFFLINE": "1",
    "HF_HUB_DISABLE_TELEMETRY": "1",
    "HF_DATASETS_OFFLINE": "1",
    "DO_NOT_TRACK": "1",
}.items():
    os.environ[_k] = _v
os.environ.pop("CLIPCART_ALLOW_PAID", None)

import netguard  # noqa: E402  (core/tests is on pythonpath)
import timeout_scale  # noqa: E402

PYTHON_DIR = Path(__file__).resolve().parent
REPO_DIR = PYTHON_DIR.parent


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption("--smoke-report", action="store", default=None, help="path to a smoke report.json (T3)")


def pytest_configure(config: pytest.Config) -> None:
    netguard.install()


def pytest_unconfigure(config: pytest.Config) -> None:
    netguard.uninstall()


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    timeout_scale.apply(items)  # CI sets CLIPCART_TIMEOUT_SCALE (slower runners); a no-op locally


@pytest.fixture(autouse=True)
def _offline_and_weightless(monkeypatch: pytest.MonkeyPatch, tmp_path_factory: pytest.TempPathFactory, request):
    hf_home = tmp_path_factory.mktemp("hf-home")
    if request.node.get_closest_marker("localmodels") is not None:
        monkeypatch.setenv("CLIPCART_MODELS_DIR", str(REAL_MODELS_DIR))  # T2 only
    else:
        monkeypatch.setenv("CLIPCART_MODELS_DIR", str(tmp_path_factory.mktemp("models-empty")))
    monkeypatch.setenv("HF_HOME", str(hf_home))
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    monkeypatch.setenv("TRANSFORMERS_OFFLINE", "1")
    monkeypatch.delenv("CLIPCART_ALLOW_PAID", raising=False)
    netguard.attempts.clear()
    yield
    blocked = list(netguard.attempts)
    netguard.attempts.clear()
    if blocked and request.node.get_closest_marker("expects_network_attempt") is None:
        pytest.fail(f"test attempted network access (blocked): {blocked[:5]}")


@pytest.fixture(scope="session")
def local_models() -> Path:
    """T2 prerequisite: a READY local models dir with both components (fetch-local --with-diffusion).
    Opt-in tiers skip with a clear reason when it is absent (a skip is not a failure)."""
    from clipcart_core import weights

    status = weights.check_ready(REAL_MODELS_DIR)
    if not status.ok:
        pytest.skip(f"T2 needs `clipcart-m0 fetch-local --with-diffusion` in {REAL_MODELS_DIR}: {status.problems[:2]}")
    return REAL_MODELS_DIR


@pytest.fixture(scope="session")
def fixture_paths() -> dict[str, Path]:
    d = PYTHON_DIR / "core" / "tests" / "fixtures"
    paths = {"a": d / "synthetic_face_a.webp", "b": d / "synthetic_face_b.webp"}
    missing = [str(p) for p in paths.values() if not p.is_file()]
    if missing:
        pytest.skip(f"T2 needs the committed fixtures (step A12): missing {missing}")
    return paths


@pytest.fixture
def python_dir() -> Path:
    return PYTHON_DIR


@pytest.fixture
def repo_dir() -> Path:
    return REPO_DIR
