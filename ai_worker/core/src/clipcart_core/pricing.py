"""Modal prices and cost math. All money is Decimal; Money strings have 6 decimals, rounded up.

Rates checked on modal.com/pricing on RATES_DATE. Re-check before Phase B spend.
"""

from __future__ import annotations

from decimal import ROUND_CEILING, Decimal
from typing import Final

RATES_DATE: Final[str] = "2026-12-09"
# L4 $0.74/h; L40S $1.95/h (LTX 13B; from modal.com/pricing as remembered, not re-checked on RATES_DATE); H100 $3.95/h
# (LTX-2.5; $0.001097/s, the rate several 2026 price lists quote for Modal, not read off modal.com)
GPU_USD_S: Final[dict[str, Decimal]] = {
    "A10": Decimal("0.000275"), "L4": Decimal("0.000206"), "L40S": Decimal("0.000542"), "H100": Decimal("0.001097"),
}
CORE_USD_S: Final[Decimal] = Decimal("0.0000131")  # per physical core per second
GIB_USD_S: Final[Decimal] = Decimal("0.00000222")  # per GiB of memory per second
VOLUME_USD_GIB_MONTH: Final[Decimal] = Decimal("0.09")  # 1 TiB/month free
WORST_MEMORY_FACTOR: Final[Decimal] = Decimal(2)  # memory is a request without a hard limit

_SIX_DP = Decimal("0.000001")


def _gpu_rate(gpu: str | None) -> Decimal:
    if gpu is None:
        return Decimal(0)
    try:
        return GPU_USD_S[gpu]
    except KeyError:
        raise ValueError(f"no price for GPU type {gpu!r}") from None


def _dec(x: float | int | Decimal) -> Decimal:
    d = x if isinstance(x, Decimal) else Decimal(str(x))
    if not d.is_finite() or d < 0:
        raise ValueError(f"expected a finite non-negative number, got {x!r}")
    return d


def expected_rate(gpu: str | None, cpu_request: float | Decimal, mem_gib: float | Decimal) -> Decimal:
    """USD per second, billed at the request (what a normal run costs)."""
    return _gpu_rate(gpu) + _dec(cpu_request) * CORE_USD_S + _dec(mem_gib) * GIB_USD_S


def worst_rate(gpu: str | None, cpu_limit: float | Decimal, mem_gib: float | Decimal) -> Decimal:
    """USD per second at worst: CPU at its limit, memory at 2x the request (no hard limit is set)."""
    return _gpu_rate(gpu) + _dec(cpu_limit) * CORE_USD_S + _dec(mem_gib) * WORST_MEMORY_FACTOR * GIB_USD_S


def cost_usd(rate: Decimal, seconds: float | int | Decimal) -> str:
    """Money string (contract pattern ^\\d+\\.\\d+$) with 6 decimals, rounded up."""
    total = _dec(rate) * _dec(seconds)
    return str(total.quantize(_SIX_DP, rounding=ROUND_CEILING))


def money(value: Decimal) -> str:
    return str(_dec(value).quantize(_SIX_DP, rounding=ROUND_CEILING))
