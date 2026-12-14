"""Every guard number and name for M0 (plan section 10), plus the worst-case cost formulas.

T0 tests assert the relations between these numbers (deadline ordering, round caps).
"""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path
from typing import Final

from clipcart_core import pricing

APP_NAME: Final[str] = "clipcart-worker"
VOLUME_NAME: Final[str] = "clipcart-weights"
CLASS_NAME: Final[str] = "Generator"
WEIGHTS_MOUNT: Final[str] = "/weights"

# Generator (GPU)
GPU: Final[str] = "A10"
CPU_REQUEST: Final[float] = 2.0
CPU_LIMIT: Final[float] = 4.0
MEMORY_MIB: Final[int] = 16384  # a request only: an int, never a (request, limit) tuple
TIMEOUT_S: Final[int] = 300
STARTUP_TIMEOUT_S: Final[int] = 300
SOFT_DEADLINE_S: Final[int] = 270
MAX_CONTAINERS: Final[int] = 1
RETRIES: Final[int] = 0
SCALEDOWN_WINDOW_S: Final[int] = 120
FACE_THREADS: Final[int] = 2

# fetch_weights (CPU)
FETCH_CPU_REQUEST: Final[float] = 2.0
FETCH_CPU_LIMIT: Final[float] = 4.0
FETCH_MEMORY_MIB: Final[int] = 4096
FETCH_TIMEOUT_S: Final[int] = 1800
FETCH_STARTUP_TIMEOUT_S: Final[int] = 120

# Client side
CLIENT_DEADLINE_S: Final[int] = STARTUP_TIMEOUT_S + TIMEOUT_S + 60  # 660
SETUP_CLIENT_DEADLINE_S: Final[int] = FETCH_TIMEOUT_S + FETCH_STARTUP_TIMEOUT_S + 60  # 1980
SMOKE_SESSION_CAP_S: Final[int] = 900
TEARDOWN_MARGIN_S: Final[int] = 30
BUILD_ALLOWANCE_USD: Final[Decimal] = Decimal("0.10")
ROUND_CAP_USD: Final[Decimal] = Decimal("2.00")
DEBUG_GENERATES_PER_BUILDER_ROUND: Final[int] = 3
TESTERS: Final[int] = 3

CONTAINER_ENV: Final[dict[str, str]] = {
    "HF_HUB_OFFLINE": "1",
    "TRANSFORMERS_OFFLINE": "1",
    "HF_HUB_DISABLE_TELEMETRY": "1",
}

_HERE = Path(__file__).resolve()
# ai_worker/worker/requirements.modal.txt on the laptop. Inside a container the source tree is flat
# (/root/clipcart_worker/...), where this path is never read (image build steps run locally).
REQUIREMENTS_PATH: Final[Path] = (
    _HERE.parents[2] / "requirements.modal.txt" if len(_HERE.parents) > 2 else Path("requirements.modal.txt")
)


def mem_gib(mib: int) -> Decimal:
    return Decimal(mib) / Decimal(1024)


def generator_expected_rate() -> Decimal:
    return pricing.expected_rate(GPU, CPU_REQUEST, mem_gib(MEMORY_MIB))


def generator_worst_rate() -> Decimal:
    return pricing.worst_rate(GPU, CPU_LIMIT, mem_gib(MEMORY_MIB))


def fetch_worst_rate() -> Decimal:
    return pricing.worst_rate(None, FETCH_CPU_LIMIT, mem_gib(FETCH_MEMORY_MIB))


def generate_worst_case_usd() -> Decimal:
    return generator_worst_rate() * (CLIENT_DEADLINE_S + TEARDOWN_MARGIN_S)


def smoke_worst_case_usd() -> Decimal:
    return generator_worst_rate() * (SMOKE_SESSION_CAP_S + TEARDOWN_MARGIN_S)


def setup_weights_worst_case_usd() -> Decimal:
    """CPU function worst case; the one-off image build is budgeted separately (BUILD_ALLOWANCE_USD)."""
    return fetch_worst_rate() * (SETUP_CLIENT_DEADLINE_S + TEARDOWN_MARGIN_S)


def builder_round_worst_case_usd() -> Decimal:
    return (
        setup_weights_worst_case_usd()
        + BUILD_ALLOWANCE_USD
        + DEBUG_GENERATES_PER_BUILDER_ROUND * generate_worst_case_usd()
        + smoke_worst_case_usd()
    )


def tester_round_worst_case_usd() -> Decimal:
    return smoke_worst_case_usd() + TESTERS * generate_worst_case_usd()


WORST_CASE_USD: Final[dict[str, str]] = {
    "generate": pricing.money(generate_worst_case_usd()),
    "smoke": pricing.money(smoke_worst_case_usd()),
    "setup-weights": pricing.money(setup_weights_worst_case_usd() + BUILD_ALLOWANCE_USD),
}
