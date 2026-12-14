"""Hostile tests for cloud-first (PR #33), kept as permanent regression tests. Fakes only, except
test_hcf_db_sql.py (opt-in HCF_DB=1, skipped otherwise and in CI: temp tables on the DEV database over the DIRECT
host, never the pooler, never a shared row). Never Modal, never CLIPCART_ALLOW_PAID.

Reuses the cloud test fakes (tests/cloud) and the laptop worker package (ai_worker/local_gpu/src)."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
CLOUD_TESTS = HERE.parent / "cloud"
PYTHON_DIR = HERE.parents[2]
for p in (str(PYTHON_DIR / "local_gpu" / "src"), str(CLOUD_TESTS)):
    if p not in sys.path:
        sys.path.insert(0, p)


@pytest.fixture(autouse=True)
def _fresh_container():
    try:
        from clipcart_worker.cloud import drain
    except ImportError:
        yield
        return
    drain.reset_container_state()
    yield
    drain.reset_container_state()
