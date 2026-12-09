"""QA (hostile round 4): the idle sweeper's timers when the clocks jump or the saved stamp is corrupt."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import pytest

from clipcart_local.sweeper import IdleSweeper, SweepResult


# ------------------------------------------------------------------ sweeper timers vs. clock jumps
class FakeRun:
    def __init__(self) -> None:
        self.calls: list[tuple[str, ...]] = []

    def __call__(self, connect: Any, storage: Any, **kw: Any) -> SweepResult:
        self.calls.append(tuple(kw["steps"]))
        return SweepResult()


def _sweeper(tmp_path: Path, mono: list[float], wall: list[float]) -> tuple[IdleSweeper, FakeRun]:
    run = FakeRun()
    sw = IdleSweeper(lambda: None, None, me="host:1", every_s=600, clock=lambda: mono[0], wall=lambda: wall[0],
                     state_path=tmp_path / "sweeper-state.json", run=run)
    return sw, run


@pytest.mark.parametrize("stamp", ["NaN", "Infinity", "-Infinity"])
def test_a_corrupt_orphan_stamp_never_blocks_the_backstop(tmp_path, stamp):
    """json reads NaN / Infinity; NaN compares False with everything, so the old check never found the daily
    orphan pass due again (deleted users' files kept forever)."""
    mono, wall = [0.0], [1_800_000_000.0]
    sw, run = _sweeper(tmp_path, mono, wall)
    (tmp_path / "sweeper-state.json").write_text('{"lastOrphanSweep": %s}' % stamp, encoding="utf-8")
    mono[0] += 601
    sw.tick()
    assert run.calls and "orphans" in run.calls[-1]
    assert math.isfinite(json.loads((tmp_path / "sweeper-state.json").read_text(encoding="utf-8"))["lastOrphanSweep"])


def test_wall_clock_jumps_never_flood_or_stop_the_10_minute_sweep(tmp_path):
    mono, wall = [0.0], [1_800_000_000.0]
    sw, run = _sweeper(tmp_path, mono, wall)
    for _ in range(5):  # the wall clock jumps around; the 10-minute cadence follows the monotonic clock only
        wall[0] += 86_400 * 3
        sw.tick()
        wall[0] -= 86_400 * 7
        sw.tick()
    assert run.calls == []
    mono[0] += 600
    sw.tick()
    assert len(run.calls) == 1


def test_a_long_suspend_runs_one_sweep_not_a_backlog(tmp_path):
    mono, wall = [0.0], [1_800_000_000.0]
    sw, run = _sweeper(tmp_path, mono, wall)
    mono[0] += 8 * 3600  # GetTickCount64 counts the night asleep
    for _ in range(10):
        sw.tick()
    assert len(run.calls) == 1
