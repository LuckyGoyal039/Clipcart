"""Offline guard for the local_gpu fast tier (CI and local runs).

local_gpu is its own pytest rootdir (its pyproject has [tool.pytest.ini_options]), so
ai_worker/conftest.py and its socket guard are never loaded here. This file gives the fast tier the
same promise: any non-loopback connect or DNS lookup fails the test that made it (even if the code
swallowed the error), the paid gate is off and the models dir is empty.

The guard is installed after collection, only when no selected test is marked db / integration /
gpu. Those opt-in tiers need Neon, object storage or the GPU, and some open connections in
module-scoped fixtures, so a run that selects them keeps the network.

It lives at the rootdir, not in tests/conftest.py, so it never conflicts with fakes added there.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

_CORE_TESTS = Path(__file__).resolve().parent.parent / "core" / "tests"
if str(_CORE_TESTS) not in sys.path:
    sys.path.insert(0, str(_CORE_TESTS))

import netguard  # noqa: E402  (ai_worker/core/tests/netguard.py)
import timeout_scale  # noqa: E402  (ai_worker/core/tests/timeout_scale.py)

NEEDS_NETWORK = ("db", "integration", "gpu")


@pytest.hookimpl(trylast=True)  # after -m deselection, so `items` is the final selection
def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    timeout_scale.apply(items)  # CI sets CLIPCART_TIMEOUT_SCALE (slower runners); a no-op locally
    if not any(item.get_closest_marker(m) for item in items for m in NEEDS_NETWORK):
        netguard.install()


def pytest_unconfigure(config: pytest.Config) -> None:
    netguard.uninstall()


@pytest.fixture(autouse=True)
def _offline_and_weightless(monkeypatch: pytest.MonkeyPatch, tmp_path_factory: pytest.TempPathFactory):
    if not netguard.installed():  # an opt-in run (db / integration / gpu): leave the env alone
        yield
        return
    monkeypatch.delenv("CLIPCART_ALLOW_PAID", raising=False)
    monkeypatch.setenv("CLIPCART_MODELS_DIR", str(tmp_path_factory.mktemp("models-empty")))
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    monkeypatch.setenv("TRANSFORMERS_OFFLINE", "1")
    netguard.attempts.clear()
    yield
    blocked = list(netguard.attempts)
    netguard.attempts.clear()
    if blocked:
        pytest.fail(f"test attempted network access (blocked): {blocked[:5]}")
