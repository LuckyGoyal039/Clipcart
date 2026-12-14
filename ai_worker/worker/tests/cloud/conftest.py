"""Cloud worker tests (M3, fakes only: no GPU, no Modal, no network, no DB).

The laptop worker package (ai_worker/local_gpu/src) is put on sys.path so the real process_job / run_loop /
PgRepo run against in-memory fakes. The root conftest's socket guard and closed paid gate apply here too.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PYTHON_DIR = HERE.parents[2]
LOCAL_SRC = PYTHON_DIR / "local_gpu" / "src"
for p in (str(LOCAL_SRC), str(HERE)):
    if p not in sys.path:
        sys.path.insert(0, p)


@pytest.fixture(autouse=True)
def _fresh_container():
    """Every test starts as a fresh Modal container (no warm models, no previous input)."""
    try:
        from clipcart_worker.cloud import drain
    except ImportError:  # the light-module tests stay runnable without the GPU-side modules
        yield
        return
    drain.reset_container_state()
    yield
    drain.reset_container_state()
