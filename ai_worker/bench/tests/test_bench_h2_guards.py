"""Guards in the run loop (plan R5, R6, §4 run loop step 4, §7 test_guards).

  §4  "check the guards (--max-images, --max-cost, --max-minutes, the breaker, Ctrl-C). A stop leaves
       the run paused with exit code 3 and prints 'resume with: ...'."
  R5  "Cell-major order ... Stats use complete, paired cells only." / §2 "--max-images cuts whole cells"
  R6  "One OOM retry after empty_cache. The breaker stops after 3 consecutive failures."
"""

from __future__ import annotations

import io
import json

import pytest

from clipcart_bench.ledger import Ledger
from clipcart_bench.plan import build_plan
from clipcart_bench.runner import EXIT_PAUSED, Guards
from clipcart_core.errors import ErrorCode, JobError


class Scripted:
    """Executor: fails on call numbers in `fail` (1-based) with `code`, else delegates."""

    def __init__(self, inner, fail=(), code=ErrorCode.INTERNAL, cost=None, tick=None):
        self.inner, self.fail, self.code, self.n, self.cleared = inner, set(fail), code, 0, 0
        self.cost, self.tick = cost, tick
        self.gpu_type, self.cost_basis = "x", "local"
        self.est_cost_per_image_usd = float(cost or 0.0)
        self.order: list[str] = []

    def generate(self, raw, ref, rid, on_stage):
        self.n += 1
        if self.tick is not None:
            self.tick()
        self.order.append(self.cleared and "after_clear" or "before_clear")
        if self.n in self.fail:
            reason = {ErrorCode.GPU_OUT_OF_MEMORY: "cuda_oom", ErrorCode.TIMEOUT: "soft_deadline"}.get(self.code, "unexpected_remote")
            return {"status": "failed", "error": JobError(self.code, reason, "m", stage="generate").to_dict(),
                    "timings": {"runMs": 5}}
        o = self.inner.generate(raw, ref, rid, on_stage)
        if self.cost is not None and o.get("result"):
            o["result"]["costUsd"] = f"{self.cost:.4f}"
        return o

    def empty_cache(self):
        self.cleared += 1


def cells_complete(d, n_methods=2) -> bool:
    by: dict[int, int] = {}
    for r in Ledger(d).load().values():
        by[r["cell"]] = by.get(r["cell"], 0) + 1
    return all(v == n_methods for v in by.values())


def test_max_images_below_one_cell_stops_before_any_image(env, small_config, tmp_path):
    d = tmp_path / "run"
    out = env.runner(small_config(), d, guards=Guards(max_images=1)).run()
    assert out.status == "paused" and out.exit_code == EXIT_PAUSED and out.stop_reason == "max_images"
    assert out.done == 0 and Ledger(d).load() == {}


def test_max_images_is_a_total_so_resuming_with_the_same_limit_pauses_again_without_work(env, small_config, tmp_path):
    d = tmp_path / "run"
    out = env.runner(small_config(), d, guards=Guards(max_images=4)).run()
    assert out.done == 4 and out.stop_reason == "max_images"
    out2 = env.runner(small_config(), d, guards=Guards(max_images=4)).run()
    assert out2.status == "paused" and out2.new == 0 and out2.done == 4
    assert len(Ledger(d).load()) == 4


def test_breaker_not_tripped_by_two_failures_in_a_row(env, small_config, tmp_path):
    d = tmp_path / "run"
    ex = Scripted(env.executor, fail={1, 2, 4, 5, 7, 8})  # F F S F F S F F
    out = env.runner(small_config(), d, executor=ex).run()
    assert out.status == "done" and out.stop_reason is None and out.failed == 6 and out.done == 8


def test_breaker_trips_on_third_consecutive_failure_even_mid_cell(env, small_config, tmp_path):
    d = tmp_path / "run"
    ex = Scripted(env.executor, fail={2, 3, 4})
    out = env.runner(small_config(), d, executor=ex).run()
    assert out.status == "paused" and out.exit_code == 3 and out.stop_reason == "breaker" and out.done == 4
    assert out.failed == 3


def test_resume_after_breaker_does_not_redo_failed_keys_and_finishes(env, small_config, tmp_path):
    """R3 'Resume skips done keys': a failed image is recorded (status=failed) and counts as done."""
    d = tmp_path / "run"
    env.runner(small_config(), d, executor=Scripted(env.executor, fail={1, 2, 3})).run()
    failed_keys = {k for k, r in Ledger(d).load().items() if r["status"] == "failed"}
    assert len(failed_keys) == 3
    out = env.runner(small_config(), d).run()
    assert out.status == "done" and out.new == 5 and out.failed == 3
    recs = Ledger(d).load()
    assert len(recs) == 8 and {k for k, r in recs.items() if r["status"] == "failed"} == failed_keys


def test_failed_rows_record_error_code_and_no_image(env, small_config, tmp_path):
    d = tmp_path / "run"
    env.runner(small_config(), d, executor=Scripted(env.executor, fail={2}, code=ErrorCode.TIMEOUT)).run()
    rec = Ledger(d).load()[build_plan(small_config())[1].key]
    assert rec["status"] == "failed" and rec["errorCode"] == ErrorCode.TIMEOUT.value
    assert rec["image"] is None and rec["thumb"] is None and rec["identityPass"] is False


def test_no_guard_ever_leaves_half_a_cell(env, small_config, tmp_path):
    t = {"now": 0.0}

    def tick():
        t["now"] += 61.0

    d = tmp_path / "run"
    out = env.runner(small_config(), d, executor=Scripted(env.executor, tick=tick), guards=Guards(max_minutes=3),
                     clock=lambda: t["now"]).run()
    assert out.stop_reason == "max_minutes" and out.done % 2 == 0 and out.done < 8
    assert cells_complete(d)


def test_max_minutes_zero_stops_before_the_first_cell(env, small_config, tmp_path):
    out = env.runner(small_config(), tmp_path / "run", guards=Guards(max_minutes=0)).run()
    assert out.status == "paused" and out.stop_reason == "max_minutes" and out.done == 0


def test_max_cost_counts_spend_from_earlier_sessions(env, small_config, tmp_path):
    d = tmp_path / "run"
    out = env.runner(small_config(), d, executor=Scripted(env.executor, cost=0.01), guards=Guards(max_cost_usd=0.05)).run()
    assert out.stop_reason == "max_cost" and out.done == 4
    again = env.runner(small_config(), d, executor=Scripted(env.executor, cost=0.01), guards=Guards(max_cost_usd=0.05)).run()
    assert again.stop_reason == "max_cost" and again.new == 0  # already $0.04 spent; next cell would be $0.06
    done = env.runner(small_config(), d, executor=Scripted(env.executor, cost=0.01), guards=Guards(max_cost_usd=0.08)).run()
    assert done.status == "done" and done.done == 8
    assert sum(r["costUsd"] for r in Ledger(d).load().values()) == pytest.approx(0.08)


def test_oom_is_retried_once_after_empty_cache_and_recorded_as_success(env, small_config, tmp_path):
    d = tmp_path / "run"
    ex = Scripted(env.executor, fail={3}, code=ErrorCode.GPU_OUT_OF_MEMORY)
    out = env.runner(small_config(), d, executor=ex).run()
    assert out.status == "done" and out.failed == 0 and ex.cleared == 1
    assert ex.order[3] == "after_clear"  # the retry ran after empty_cache
    rec = Ledger(d).load()[build_plan(small_config())[2].key]
    assert rec["status"] == "succeeded" and rec["oomRetried"] is True
    assert sum(1 for r in Ledger(d).load().values() if r["oomRetried"]) == 1


def test_non_oom_failure_is_not_retried(env, small_config, tmp_path):
    ex = Scripted(env.executor, fail={1}, code=ErrorCode.INTERNAL)
    env.runner(small_config(), tmp_path / "run", executor=ex).run()
    assert ex.cleared == 0 and ex.n == 8


def test_pause_message_prints_the_resume_command(env, small_config, tmp_path):
    buf = io.StringIO()
    out = env.runner(small_config(), tmp_path / "run", guards=Guards(max_images=2), out=buf,
                     resume_hint="clipcart-bench resume test-run").run()
    assert out.resume_hint == "clipcart-bench resume test-run"
    assert "resume with: clipcart-bench resume test-run" in buf.getvalue()
    st = json.loads((tmp_path / "run" / "run.json").read_text())
    assert st["status"] == "paused" and st["sessions"][-1]["stopReason"] == "max_images"


def test_progress_lines_one_per_image_with_rate_and_eta(env, small_config, tmp_path):
    """§4 Output: 'stderr gets one line per image (k/N, s/img, ETA)'."""
    buf = io.StringIO()
    env.runner(small_config(), tmp_path / "run", out=buf).run()
    lines = [x for x in buf.getvalue().splitlines() if x.startswith("[")]
    assert len(lines) == 8
    for i, x in enumerate(lines, start=1):
        assert x.startswith(f"[{i}/8]") and "s/img" in x and "ETA" in x
