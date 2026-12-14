"""Should wake/sweep spawn the GPU worker? Pure.

With max_containers=1 on run_worker there is no saturation math: an extra spawn only queues an input
on the one container, and that input returns `empty` when the queue is already drained.
"""

from __future__ import annotations

from dataclasses import dataclass

REASONS: tuple[str, ...] = ("no_runnable", "paused", "breaker_open", "over_budget", "ok")


@dataclass(frozen=True)
class SpawnDecision:
    spawn: bool
    reason: str


def decide_spawn(runnable: int, breaker_open: bool, over_budget: bool, paused: bool = False) -> SpawnDecision:
    """`over_budget` is True when today's OR this month's budget is used up (both gates, one answer)."""
    if int(runnable) <= 0:
        return SpawnDecision(False, "no_runnable")
    if paused:
        return SpawnDecision(False, "paused")
    if breaker_open:
        return SpawnDecision(False, "breaker_open")
    if over_budget:
        return SpawnDecision(False, "over_budget")
    return SpawnDecision(True, "ok")
