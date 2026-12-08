"""Cost math for the cloud worker (GPU and ops side only: imports clipcart_core.pricing).

rate()                      what one second of run_worker costs (billed at the request)
worst_rate()                CPU at its limit, memory at 2x the request
worst_call_usd()            one run_worker input that hits its timeout, plus the scaledown tail
worst_budget_overshoot_usd() how far past DAILY_BUDGET_USD the ledger can go: the budget is checked
                            before every claim, so at most one job (JOB_MAX_S) plus the tail runs after it
"""

from __future__ import annotations

from decimal import ROUND_CEILING, Decimal

from clipcart_core import pricing

from clipcart_worker.cloud import constants as c

_SIX_DP = Decimal("0.000001")
_THREE_DP = Decimal("0.001")


def mem_gib() -> Decimal:
    return Decimal(c.MEMORY_MIB) / Decimal(1024)


def rate() -> Decimal:
    return pricing.expected_rate(c.GPU, c.CPU_REQUEST, mem_gib())


def worst_rate() -> Decimal:
    return pricing.worst_rate(c.GPU, c.CPU_LIMIT, mem_gib())


def worst_call_usd() -> Decimal:
    return worst_rate() * (c.RUN_WORKER_TIMEOUT_S + c.SCALEDOWN_WINDOW_S)


def worst_budget_overshoot_usd() -> Decimal:
    return c.RUN_WORKER_MAX_CONTAINERS * worst_rate() * (c.JOB_MAX_S + c.SCALEDOWN_WINDOW_S)


def seconds_3dp(seconds: float | Decimal) -> Decimal:
    """usage_events.gpu_seconds is numeric(10,3)."""
    s = Decimal(str(max(0.0, float(seconds))))
    return s.quantize(_THREE_DP, rounding=ROUND_CEILING)


def cost_of(seconds: float | Decimal) -> Decimal:
    """usage_events.cost_usd (numeric(10,6)), rounded up: the ledger is an upper bound."""
    return (rate() * seconds_3dp(seconds)).quantize(_SIX_DP, rounding=ROUND_CEILING)


def lines() -> list[str]:
    return [
        f"rates checked on {pricing.RATES_DATE} (re-check modal.com/pricing before spending)",
        f"run_worker {c.GPU}, cpu {c.CPU_REQUEST}-{c.CPU_LIMIT}, {c.MEMORY_MIB} MiB: "
        f"expected {pricing.money(rate())} USD/s, worst {pricing.money(worst_rate())} USD/s",
        f"worst single call ({c.RUN_WORKER_TIMEOUT_S}s timeout + {c.SCALEDOWN_WINDOW_S}s idle): "
        f"{pricing.money(worst_call_usd())} USD",
        f"worst overshoot past DAILY_BUDGET_USD (one job of {c.JOB_MAX_S}s + {c.SCALEDOWN_WINDOW_S}s idle): "
        f"{pricing.money(worst_budget_overshoot_usd())} USD",
        f"max GPU containers: {c.RUN_WORKER_MAX_CONTAINERS}; sweep every {c.SWEEP_PERIOD_MIN} min (CPU only); "
        f"default daily budget {c.DEFAULT_DAILY_BUDGET_USD} USD",
        *train_lines(),
    ]


def train_worst_call_usd() -> Decimal:
    """train_worker hits its timeout, plus its scaledown tail and the boot (same container shape as run_worker)."""
    mem = Decimal(c.TRAIN_MEMORY_MIB) / Decimal(1024)
    return pricing.worst_rate(c.TRAIN_GPU, c.TRAIN_CPU_LIMIT, mem) * (c.TRAIN_TIMEOUT_S + c.TRAIN_SCALEDOWN_S
                                                                      + c.BOOT_OVERHEAD_S)


def train_lines() -> list[str]:
    from clipcart_core.lora import presets

    out = [f"train_worker {c.TRAIN_GPU} (M4 LoRA, one training per call): worst call "
           f"({c.TRAIN_TIMEOUT_S}s timeout + {c.TRAIN_SCALEDOWN_S}s idle + {c.BOOT_OVERHEAD_S}s boot): "
           f"{pricing.money(train_worst_call_usd())} USD"]
    for name in presets.PRESET_NAMES:
        out.append(f"  preset {name}: about {presets.est_minutes(name)} min, about {presets.est_usd(name)} USD "
                   f"(estimate); reserves {presets.reserve_usd(name)} USD of the daily budget")
    return out
