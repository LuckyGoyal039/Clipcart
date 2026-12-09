"""The run loop with fakes: end to end, resumability, guards, GPU lock, watchdog."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

import benchfakes as bf
from clipcart_bench import gpu, ledger
from clipcart_bench.ledger import Ledger, LedgerError
from clipcart_bench.plan import build_plan
from clipcart_bench.runner import EXIT_PAUSED, ConfigMismatch, Guards, LocalExecutor, available_methods
from clipcart_bench.summary import build_summary
from clipcart_core.errors import ErrorCode, JobError

THRESHOLD = {"arcface": 0.30, "nImpostor": 3968, "nGenuine": 32, "nIdentities": 32, "far": 0.01, "provisional": True}


def keys(run_dir: Path) -> list[str]:
    return [json.loads(line)["key"] for line in (run_dir / "ledger.jsonl").read_text().splitlines()]


def comparable(rec: dict) -> dict:
    return {k: v for k, v in rec.items() if k not in ("at", "session", "runMs")}


# ------------------------------------------------------------------ end to end
def test_fake_smoke_run_end_to_end_instantid_beats_prompt_only(env, tmp_path):
    from benchutil import make_config

    conf = make_config("smoke", subjects=("S01",))
    out = env.runner(conf, tmp_path / "run").run()
    assert out.status == "done" and out.exit_code == 0 and out.done == 4 and out.failed == 0
    recs = Ledger(tmp_path / "run").load()
    assert len(recs) == 4
    for r in recs.values():
        assert (tmp_path / "run" / r["image"]).is_file() and (tmp_path / "run" / r["thumb"]).is_file()
        assert r["otherScores"] and r["clipEmb"]
    by = {r["faceMethod"]: [] for r in recs.values()}
    for r in recs.values():
        by[r["faceMethod"]].append(r)
    inst = sum(r["arcface"] for r in by["instantid"]) / 2
    po = [r["arcface"] for r in by["prompt_only"] if r["arcface"] is not None]
    assert inst > 0.3 and all(inst > p for p in po)
    # the prompt text is the same for both methods, descriptor included
    assert {m for m in env.engine.methods_seen} == {"prompt_only", "instantid"}
    # InstantID copies the reference pose in the fake engine; prompt_only does not
    assert all(r["poseCopy"] for r in by["instantid"])
    assert not any(r["poseCopy"] for r in by["prompt_only"])
    state = json.loads((tmp_path / "run" / "run.json").read_text())
    assert state["status"] == "done" and state["finishedAt"]
    s = build_summary(recs, conf, subjects={"S01": {"kind": "synthetic", "scope": "public-images", "ceiling": 0.7}},
                      threshold=THRESHOLD, state=state, b=200)
    rows = {m.face_method: m for m in s.leaderboard}
    assert rows["instantid"].identity_pass_rate == 1.0 and rows["prompt_only"].identity_pass_rate == 0.0
    assert rows["instantid"].copies_reference is True
    assert rows["instantid"].identity_pass_rate_no_copy is None  # every instantid image copied the pose
    assert s.ci_warning == "too_few_subjects" and rows["instantid"].identity_pass_rate_ci95 is None
    assert "smoke_never_published" in s.flags


def test_the_raw_request_is_what_run_job_validates(env, small_config, tmp_path):
    r = env.runner(small_config(), tmp_path / "run")
    item = build_plan(r.config)[0]
    raw = r.raw_request(item)
    assert raw["prompt"].startswith("a test person number")
    assert raw["seed"] == 1001 and raw["numImages"] == 1 and raw["settings"]["steps"] == 8
    assert set(raw) == {"baseModel", "faceMethod", "prompt", "negativePrompt", "numImages", "seed", "settings"}


def test_local_executor_passes_every_keyword_and_image_index_only_when_supported(env):
    seen = {}

    def fake_run_job(raw, ref, *, engine, faces, request_id, cold_start_ms, gpu_type, deadline, on_stage=None,
                     rate_usd_s=None, image_index=0):
        seen.update(raw=raw, request_id=request_id, cold=cold_start_ms, gpu=gpu_type, index=image_index,
                    rate=rate_usd_s, deadline=deadline.seconds)
        return {"status": "failed", "error": {"code": "INTERNAL"}}

    ex = LocalExecutor(env.engine, env.faces, run_job_fn=fake_run_job, gpu_type="g")
    ex.generate({"a": 1}, b"x", "rid", None)
    assert seen["index"] == 0 and seen["cold"] == 0 and seen["rate"] == 0 and seen["deadline"] == 300.0

    def old_run_job(raw, ref, *, engine, faces, request_id, cold_start_ms, gpu_type, deadline, on_stage=None,
                    rate_usd_s=None):
        return {"status": "failed", "error": {"code": "INTERNAL"}}

    LocalExecutor(env.engine, env.faces, run_job_fn=old_run_job).generate({}, b"x", "rid", None)  # no TypeError


def test_available_methods_reflect_the_installed_core():
    m = available_methods()
    assert "instantid" in m
    assert ("prompt_only" in m) == bf.native_prompt_only()


# ------------------------------------------------------------------ resumability
class Interrupt:
    """Executor wrapper: raises KeyboardInterrupt on call number `at` (1-based)."""

    def __init__(self, inner, at: int):
        self.inner, self.at, self.n = inner, at, 0
        self.gpu_type, self.cost_basis, self.est_cost_per_image_usd = inner.gpu_type, inner.cost_basis, 0.0

    def generate(self, *a, **kw):
        self.n += 1
        if self.n == self.at:
            raise KeyboardInterrupt
        return self.inner.generate(*a, **kw)

    def empty_cache(self):
        pass


def test_ctrl_c_pauses_with_exit_3_and_resume_matches_an_uninterrupted_run(env, small_config, tmp_path):
    conf = small_config()
    ref_dir, dir_ = tmp_path / "ref", tmp_path / "run"
    env.runner(conf, ref_dir).run()
    out = env.runner(conf, dir_, executor=Interrupt(env.executor, 6)).run()
    assert out.status == "paused" and out.exit_code == EXIT_PAUSED and out.stop_reason == "interrupted"
    assert out.done == 5 and "resume" in out.resume_hint
    assert json.loads((dir_ / "run.json").read_text())["status"] == "paused"
    out2 = env.runner(conf, dir_).run()
    assert out2.status == "done" and out2.new == 3
    k = keys(dir_)
    assert len(k) == len(set(k)) == 8
    a, b = Ledger(ref_dir).load(), Ledger(dir_).load()
    assert {x: comparable(v) for x, v in a.items()} == {x: comparable(v) for x, v in b.items()}
    assert len(json.loads((dir_ / "run.json").read_text())["sessions"]) == 2


def test_a_torn_last_line_is_cut_off_and_redone(env, small_config, tmp_path):
    conf = small_config()
    d = tmp_path / "run"
    env.runner(conf, d, executor=Interrupt(env.executor, 4)).run()
    lines = (d / "ledger.jsonl").read_bytes().splitlines(keepends=True)
    torn_key = json.loads(lines[-1])["key"]
    (d / "ledger.jsonl").write_bytes(b"".join(lines[:-1]) + lines[-1][:25])  # crash mid-write
    lg = Ledger(d)
    recs = lg.load()
    assert torn_key not in recs and lg.repaired == 1 and len(recs) == 2
    assert (d / "ledger.jsonl").read_bytes().endswith(b"\n")
    env.runner(conf, d).run()
    k = keys(d)
    assert len(k) == len(set(k)) == 8 and torn_key in k


def test_an_orphan_image_or_tmp_without_a_ledger_line_is_redone(env, small_config, tmp_path):
    conf = small_config()
    d = tmp_path / "run"
    env.runner(conf, d, executor=Interrupt(env.executor, 3)).run()
    plan = build_plan(conf)
    orphan_key = plan[2].key  # the image that was in flight
    (d / "images").mkdir(exist_ok=True)
    (d / "images" / (ledger.image_name(orphan_key) + ".tmp")).write_bytes(b"half")
    (d / "images" / ledger.image_name(orphan_key)).write_bytes(b"not a webp")
    env.runner(conf, d).run()
    recs = Ledger(d).load()
    assert len(recs) == 8 and not list((d / "images").glob("*.tmp"))
    assert (d / "images" / ledger.image_name(orphan_key)).read_bytes()[:4] == b"RIFF"


def test_a_corrupt_middle_line_or_a_duplicate_key_is_refused(tmp_path):
    p = tmp_path / "ledger.jsonl"
    p.write_text('{"key":"a"}\nGARBAGE\n{"key":"b"}\n')
    with pytest.raises(LedgerError, match="line 2"):
        Ledger(tmp_path).load()
    p.write_text('{"key":"a"}\n{"key":"a"}\n')
    with pytest.raises(LedgerError, match="twice"):
        Ledger(tmp_path).load()


def test_resume_with_another_config_is_refused(env, small_config, tmp_path):
    d = tmp_path / "run"
    env.runner(small_config(), d, executor=Interrupt(env.executor, 2)).run()
    with pytest.raises(ConfigMismatch):
        env.runner(small_config(git_commit="other"), d).run()
    with pytest.raises(ConfigMismatch):
        env.runner(small_config(seeds=(1001, 2002)), d).run()


def test_ledger_lines_from_another_config_are_refused_even_without_run_json(env, small_config, tmp_path):
    d = tmp_path / "run"
    env.runner(small_config(), d, executor=Interrupt(env.executor, 3)).run()
    (d / "run.json").unlink()  # the state file is gone, the ledger is not
    with pytest.raises(ConfigMismatch, match="ledger lines"):
        env.runner(small_config(git_commit="other"), d).run()


def test_a_finished_run_does_nothing_on_resume(env, small_config, tmp_path):
    d = tmp_path / "run"
    env.runner(small_config(), d).run()
    out = env.runner(small_config(), d).run()
    assert out.status == "done" and out.new == 0 and len(keys(d)) == 8


KILL_SCRIPT = textwrap.dedent(
    """
    import sys, time, pickle
    sys.path[:0] = {paths!r}
    import conftest, benchutil
    from clipcart_bench.runner import Guards
    bench_set = pickle.loads(bytes.fromhex({bs!r}))
    env = conftest.make_env(bench_set)
    conf = benchutil.make_config("smoke", subjects=("S01", "S02"), prompt_ids=("closeup-1", "profile-1"),
                                 seeds=(1001,))
    inner = env.executor.generate
    def slow(*a, **kw):
        time.sleep(0.3)
        return inner(*a, **kw)
    env.executor.generate = slow
    env.runner(conf, {run!r}).run()
    """
)


def test_kill_9_mid_run_then_resume_gives_no_duplicates(env, small_config, tmp_path, bench_set):
    """A real hard kill (TerminateProcess / SIGKILL) of a running bench process, then resume."""
    import pickle

    d = tmp_path / "run"
    here = Path(__file__).resolve().parent
    paths = [str(here), str(here.parents[1] / "core" / "tests")]
    script = KILL_SCRIPT.format(paths=paths, bs=pickle.dumps(bench_set).hex(), run=str(d))
    env_vars = {**os.environ, "PYTHONPATH": os.pathsep.join(paths)}
    proc = subprocess.Popen([sys.executable, "-c", script], env=env_vars, stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE)
    import time

    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        p = d / "ledger.jsonl"
        if p.exists() and p.read_bytes().count(b"\n") >= 3:
            break
        if proc.poll() is not None:
            pytest.fail(f"child exited early: {proc.stderr.read().decode()[-2000:]}")
        time.sleep(0.05)
    proc.kill()
    proc.wait(timeout=30)
    before = Ledger(d).load()
    assert 3 <= len(before) < 8
    out = env.runner(small_config(), d).run()
    assert out.status == "done"
    k = keys(d)
    assert len(k) == len(set(k)) == 8


# ------------------------------------------------------------------ guards
def test_max_images_stops_at_a_whole_cell(env, small_config, tmp_path):
    d = tmp_path / "run"
    out = env.runner(small_config(), d, guards=Guards(max_images=7)).run()
    assert out.status == "paused" and out.stop_reason == "max_images" and out.done == 6
    out = env.runner(small_config(), d, guards=Guards(max_images=8)).run()  # raising a guard is allowed
    assert out.status == "done" and out.done == 8


def test_max_cost_is_checked_before_each_cell(env, small_config, tmp_path):
    class Paid:
        def __init__(self, inner):
            self.inner = inner
            self.gpu_type, self.cost_basis, self.est_cost_per_image_usd = "x", "modal", 0.01

        def generate(self, *a, **kw):
            o = self.inner.generate(*a, **kw)
            if o.get("result"):
                o["result"]["costUsd"] = "0.0100"
            return o

        def empty_cache(self):
            pass

    out = env.runner(small_config(), tmp_path / "run", executor=Paid(env.executor), guards=Guards(max_cost_usd=0.05)).run()
    assert out.stop_reason == "max_cost" and out.done == 4  # 4 images = $0.04; the next cell would pass $0.05


def test_max_minutes_with_a_fake_clock(env, small_config, tmp_path):
    t = {"now": 0.0}

    class Ticking:
        def __init__(self, inner):
            self.inner = inner
            self.gpu_type, self.cost_basis, self.est_cost_per_image_usd = "x", "local", 0.0

        def generate(self, *a, **kw):
            t["now"] += 60.0  # one "minute" per image
            return self.inner.generate(*a, **kw)

        def empty_cache(self):
            pass

    out = env.runner(small_config(), tmp_path / "run", executor=Ticking(env.executor), guards=Guards(max_minutes=5),
                     clock=lambda: t["now"]).run()
    assert out.stop_reason == "max_minutes" and out.done == 6  # checked between cells


def _failing_executor(env, code=ErrorCode.INTERNAL, fail_first=None):
    calls = {"n": 0}

    class Failing:
        gpu_type, cost_basis, est_cost_per_image_usd = "x", "local", 0.0

        def __init__(self):
            self.cleared = 0

        def generate(self, raw, ref, rid, on_stage):
            calls["n"] += 1
            if fail_first is None or calls["n"] <= fail_first:
                reason = "cuda_oom" if code == ErrorCode.GPU_OUT_OF_MEMORY else "unexpected_remote"
                return {"status": "failed", "error": JobError(code, reason, "m", stage="generate").to_dict(),
                        "timings": {"runMs": 5}}
            return env.executor.generate(raw, ref, rid, on_stage)

        def empty_cache(self):
            self.cleared += 1

    return Failing(), calls


def test_breaker_stops_after_3_consecutive_failures(env, small_config, tmp_path):
    ex, _ = _failing_executor(env)
    out = env.runner(small_config(), tmp_path / "run", executor=ex).run()
    assert out.stop_reason == "breaker" and out.done == 3 and out.failed == 3
    recs = Ledger(tmp_path / "run").load()
    assert all(r["status"] == "failed" and r["errorCode"] == "INTERNAL" and r["image"] is None for r in recs.values())


def test_one_oom_retry_after_empty_cache(env, small_config, tmp_path):
    ex, calls = _failing_executor(env, ErrorCode.GPU_OUT_OF_MEMORY, fail_first=1)
    out = env.runner(small_config(), tmp_path / "run", executor=ex).run()
    assert out.status == "done" and out.failed == 0 and ex.cleared == 1
    recs = Ledger(tmp_path / "run").load()
    assert sum(r["oomRetried"] for r in recs.values()) == 1
    # two OOMs in a row: recorded as a failure, no third try
    ex2, calls2 = _failing_executor(env, ErrorCode.GPU_OUT_OF_MEMORY, fail_first=2)
    env.runner(small_config(), tmp_path / "run2", executor=ex2, guards=Guards(max_images=2)).run()
    first = Ledger(tmp_path / "run2").load()[build_plan(small_config())[0].key]
    assert first["status"] == "failed" and first["errorCode"] == "GPU_OUT_OF_MEMORY"
    assert calls2["n"] == 2 + 1


def test_warm_up_is_not_recorded(env, small_config, tmp_path):
    n = {"c": 0}
    inner = env.executor.generate

    def count(*a, **kw):
        n["c"] += 1
        return inner(*a, **kw)

    env.executor.generate = count
    env.runner(small_config(), tmp_path / "run", warm_up=True).run()
    assert n["c"] == 9 and len(keys(tmp_path / "run")) == 8


# ------------------------------------------------------------------ GPU lock, VRAM, watchdog
def test_a_held_gpu_lock_refuses(tmp_path):
    p = tmp_path / "gpu.lock"
    with gpu.GpuLock(p):
        with pytest.raises(gpu.GpuLockHeld):
            gpu.GpuLock(p).acquire()
    with gpu.GpuLock(p):  # released
        pass


def test_vram_preflight():
    assert gpu.vram_preflight(lambda: (6 * 1024**3, 6 * 1024**3)) == pytest.approx(6.0)
    with pytest.raises(gpu.GpuBusy, match="Stop the local worker"):
        gpu.vram_preflight(lambda: (2 * 1024**3, 6 * 1024**3))


def test_watchdog_fires_on_a_fake_clock():
    t = {"now": 0.0}
    exits = []
    w = gpu.Watchdog(600, clock=lambda: t["now"], exit_fn=exits.append)
    t["now"] = 599
    assert not w.check()
    w.beat()
    t["now"] = 1199
    assert not w.check()
    t["now"] = 1200.5
    assert w.check() and exits == [75]
    assert w.check() and exits == [75]  # fires once


def test_keep_awake_never_raises():
    with gpu.keep_awake() as ok:
        assert ok in (True, False)
