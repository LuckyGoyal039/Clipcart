"""Cost math for the cloud worker (GPU and ops side only: imports clipcart_core.pricing).

rate(pool)                  what one second of a pool's container costs (billed at the request)
worst_rate(pool)            CPU at its limit, memory at 2x the request
worst_call_usd(pool)        one drain input that hits its timeout, plus the scaledown tail
worst_budget_overshoot_usd() how far past the budget the ledger can go: the budget is checked before every
                            claim, so at most one job per pool (job_max_s) plus each tail runs after it
Every function defaults to the GPU pool (run_gpu).
"""

from __future__ import annotations

from decimal import ROUND_CEILING, Decimal

from clipcart_core import pricing

from clipcart_worker.cloud import constants as c

_SIX_DP = Decimal("0.000001")
_THREE_DP = Decimal("0.001")


def mem_gib(pool: c.Pool = c.GPU_POOL) -> Decimal:
    return Decimal(pool.memory_mib) / Decimal(1024)


def rate(pool: c.Pool = c.GPU_POOL) -> Decimal:
    return pricing.expected_rate(pool.gpu, pool.cpu_request, mem_gib(pool))


def worst_rate(pool: c.Pool = c.GPU_POOL) -> Decimal:
    return pricing.worst_rate(pool.gpu, pool.cpu_limit, mem_gib(pool))


def worst_call_usd(pool: c.Pool = c.GPU_POOL) -> Decimal:
    return worst_rate(pool) * (pool.timeout_s + pool.scaledown_s)


def worst_budget_overshoot_usd() -> Decimal:
    """How far past a budget the ledger can go: one job per pool (with its tail), one real-model call of the media
    job at its cap, and one LoRA training that started just before the budget ran out."""
    pools = sum((worst_rate(p) * (p.job_max_s + p.scaledown_s) for p in c.POOLS), Decimal(0))
    remote = max((remote_call_worst_usd(s) for s in c.REMOTE_ENGINES.values()), default=Decimal(0))
    return pools + remote + train_worst_call_usd()


def seconds_3dp(seconds: float | Decimal) -> Decimal:
    """usage_events.gpu_seconds is numeric(10,3)."""
    s = Decimal(str(max(0.0, float(seconds))))
    return s.quantize(_THREE_DP, rounding=ROUND_CEILING)


def cost_of(seconds: float | Decimal, pool: c.Pool = c.GPU_POOL) -> Decimal:
    """usage_events.cost_usd (numeric(10,6)), rounded up: the ledger is an upper bound."""
    return (rate(pool) * seconds_3dp(seconds)).quantize(_SIX_DP, rounding=ROUND_CEILING)


def remote_rate(spec: dict) -> Decimal:
    """USD/s of a real-model container (constants.REMOTE_ENGINES entry)."""
    return pricing.expected_rate(str(spec["gpu"]), float(spec["cpu"]), Decimal(int(spec["memory_mib"])) / Decimal(1024))


def remote_cost_of(seconds: float | Decimal, spec: dict) -> Decimal:
    return (remote_rate(spec) * seconds_3dp(seconds)).quantize(_SIX_DP, rounding=ROUND_CEILING)


def remote_call_worst_usd(spec: dict) -> Decimal:
    """One real-model call that runs to its cap, plus the remote container's scaledown tail."""
    return remote_cost_of(float(spec.get("cap_s") or 0) + float(spec.get("tail_s") or 0), spec)


def media_reserve_usd(engine: str | None) -> Decimal:
    """What one video may still cost when the media pool claims it: the CPU job at its cap plus, for a real-model
    engine, one remote call at its cap. The drain claims a video only while this still fits under both budgets."""
    reserve = cost_of(c.MEDIA_JOB_MAX_S, c.MEDIA_POOL)
    spec = c.REMOTE_ENGINES.get((engine or "").strip())
    if spec is not None:
        reserve += remote_call_worst_usd(spec)
    return reserve


def lines() -> list[str]:
    out = [f"rates checked on {pricing.RATES_DATE} (re-check with `modal billing rates` before spending)"]
    for p in c.POOLS:
        out.append(
            f"{p.function} ({p.gpu or 'CPU only'}, cpu {p.cpu_request}-{p.cpu_limit}, {p.memory_mib} MiB): "
            f"expected {pricing.money(rate(p))} USD/s, worst {pricing.money(worst_rate(p))} USD/s; "
            f"worst single call ({p.timeout_s}s timeout + {p.scaledown_s}s idle) {pricing.money(worst_call_usd(p))} USD"
        )
    out.append(
        f"worst overshoot past the budget (one job per pool + idle tails + one real-model call + one training): "
        f"{pricing.money(worst_budget_overshoot_usd())} USD"
    )
    out.append(
        f"max containers per pool: {c.RUN_WORKER_MAX_CONTAINERS}; no keep-warm; sweep every {c.SWEEP_PERIOD_MIN} min "
        f"(CPU only); default budgets {c.DEFAULT_DAILY_BUDGET_USD} USD/day, {c.DEFAULT_MONTHLY_BUDGET_USD} USD/month"
    )
    out.extend(train_lines())
    return out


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
