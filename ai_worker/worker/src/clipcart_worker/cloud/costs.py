"""Cost math for the cloud worker (GPU and ops side only: imports clipcart_core.pricing).

rate(pool)                  what one second of a pool's container costs (billed at the request)
worst_rate(pool)            CPU at its limit, memory at 2x the request
worst_call_usd(pool)        one drain input that hits its timeout, plus the scaledown tail
worst_budget_overshoot_usd() how far past the budget the ledger can go: the budget is checked before every
                            claim, so at most one job per pool container (job_max_s) plus each tail runs after it
Every function defaults to the GPU pool (run_gpu).
"""

from __future__ import annotations

from decimal import ROUND_CEILING, Decimal

from clipcart_core import pricing
from clipcart_core.video.script import SCENE_PARALLEL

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
    """How far past a budget the ledger can go: one job per pool container (with its tail; the media pool runs up
    to MEDIA_MAX_CONTAINERS), the dearest real-model call at its cap once per scene a story video renders at the
    same time (SCENE_PARALLEL), and one LoRA training that started just before the budget ran out.

    The budget is checked between jobs only. The media part counts the CPU container of a whole long story but only
    its in-flight remote calls: a 36-scene LTX story or a 160-scene story video that starts just under the budget
    can still spend its own clips (several dollars) past it. The web's enqueue reserve (a story is priced per scene)
    is the real guard for that."""
    pools = sum((worst_rate(p) * (p.job_max_s + p.scaledown_s) * p.max_containers for p in c.POOLS), Decimal(0))
    remote = max((remote_call_worst_usd(s) for s in c.REMOTE_ENGINES.values()), default=Decimal(0)) * SCENE_PARALLEL
    return pools + remote + train_worst_call_usd()


def seconds_3dp(seconds: float | Decimal) -> Decimal:
    """usage_events.gpu_seconds is numeric(10,3)."""
    s = Decimal(str(max(0.0, float(seconds))))
    return s.quantize(_THREE_DP, rounding=ROUND_CEILING)


def cost_of(seconds: float | Decimal, pool: c.Pool = c.GPU_POOL) -> Decimal:
    """usage_events.cost_usd (numeric(10,6)), rounded up: the ledger is an upper bound."""
    return (rate(pool) * seconds_3dp(seconds)).quantize(_SIX_DP, rounding=ROUND_CEILING)


def remote_rate(spec: dict) -> Decimal:
    """USD/s of a real-model container (constants.REMOTE_ENGINES entry; "gpu" None = CPU only)."""
    gpu = spec.get("gpu")
    return pricing.expected_rate(str(gpu) if gpu else None, float(spec["cpu"]), Decimal(int(spec["memory_mib"])) / Decimal(1024))


def remote_label(spec: dict) -> str:
    """usage_events.gpu_type of a real-model row: "L4" for a GPU container, "cpu" for Kokoro."""
    return str(spec.get("label") or spec.get("gpu") or c.CPU_LABEL)


def remote_cost_of(seconds: float | Decimal, spec: dict) -> Decimal:
    return (remote_rate(spec) * seconds_3dp(seconds)).quantize(_SIX_DP, rounding=ROUND_CEILING)


def remote_call_worst_usd(spec: dict) -> Decimal:
    """One real-model call that runs to its cap, plus the remote container's scaledown tail."""
    return remote_cost_of(float(spec.get("cap_s") or 0) + float(spec.get("tail_s") or 0), spec)


def _remote_worst(engine: str | None) -> Decimal:
    spec = c.REMOTE_ENGINES.get((engine or "").strip())
    return remote_call_worst_usd(spec) if spec is not None else Decimal(0)


def media_reserve_usd(engine: str | None, tts_engine: str | None = None, talking_engine: str | None = None) -> Decimal:
    """What one media job may still cost when the media pool claims it: the CPU job at its cap plus the larger of
    a video (one remote call of the video engine at its cap) and a talking video (one voice call plus one talking
    call, each at its cap). The drain claims a job only while this still fits under both budgets. A story (2-36
    clips, up to 3 per scene with retries) is not held back for its whole worst case here, or no story would ever
    start under a $1 day: the web's enqueue reserve prices it per scene (apps/web capacity-rule storyReserveUsd: the
    first clip at the video reserve, every further scene at a warm-clip share, plus a voice reserve)."""
    video = _remote_worst(engine)
    talking = _remote_worst(tts_engine) + _remote_worst(talking_engine)
    return cost_of(c.MEDIA_CLIP_JOB_S, c.MEDIA_POOL) + max(video, talking)


def lines() -> list[str]:
    out = [f"rates checked on {pricing.RATES_DATE} (re-check with `modal billing rates` before spending)"]
    for p in c.POOLS:
        out.append(
            f"{p.function} ({p.gpu or 'CPU only'}, cpu {p.cpu_request}-{p.cpu_limit}, {p.memory_mib} MiB): "
            f"expected {pricing.money(rate(p))} USD/s, worst {pricing.money(worst_rate(p))} USD/s; "
            f"worst single call ({p.timeout_s}s timeout + {p.scaledown_s}s idle) {pricing.money(worst_call_usd(p))} USD"
        )
    out.append(
        f"worst overshoot past the budget (one job per pool container + idle tails + {SCENE_PARALLEL} parallel "
        f"real-model calls + one training): "
        f"{pricing.money(worst_budget_overshoot_usd())} USD"
    )
    containers = ", ".join(f"{p.name} {p.max_containers}" for p in c.POOLS)
    out.append(
        f"max containers per pool: {containers}; no keep-warm; sweep every {c.SWEEP_PERIOD_MIN} min "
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
