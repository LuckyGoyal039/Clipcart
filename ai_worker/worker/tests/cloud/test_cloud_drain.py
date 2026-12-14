"""T4: the run_worker body (drain) with the REAL laptop worker (process_job / run_loop / run_job) on fakes.

Engine and face analyzer are the core fakes; the DB is the in-memory twin with the real CloudRepo ledger
bookkeeping; time is a fake clock (storage puts advance it to simulate GPU + upload time).
"""

from __future__ import annotations

import sys
from decimal import Decimal
from types import ModuleType

import fakes
import pytest
from cloud_helpers import FakeClock, FakeDict, FakeStorage
from cloud_mem import FakeCloudRepo, MemDB, SerialFakeFunction

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import costs, drain
from clipcart_worker.cloud.breaker import KEY, Breaker
from clipcart_worker.cloud.drain import DrainDeps, Loaded, LoadError, safe_load
from clipcart_worker.cloud.settings import CloudSettings

ENV = {"DATABASE_URL": "postgresql:///clipcart_test", "S3_ENDPOINT": "http://127.0.0.1:9", "S3_REGION": "auto",
       "S3_ACCESS_KEY_ID": "k", "S3_SECRET_ACCESS_KEY": "s", "S3_BUCKET": "b", "MODAL_WAKE_TOKEN": "t" * 40}


class FlakyEngine(fakes.FakeEngine):
    """The core fake engine, failing on the listed generate() calls (1-based) with `exc`."""

    def __init__(self, world, fail_calls, exc_factory) -> None:
        super().__init__(world)
        self.n = 0
        self.fail_calls = set(fail_calls)
        self.exc_factory = exc_factory

    def generate(self, *args, **kwargs):
        self.n += 1
        if self.n in self.fail_calls:
            raise self.exc_factory()
        return super().generate(*args, **kwargs)


class Harness:
    def __init__(self, *, load_s: float = 60.0, put_s: float = 10.0, env: dict | None = None,
                 engine_fault=None, load=None, claim_error: BaseException | None = None) -> None:
        self.clock = FakeClock(1000.0)
        self.db = MemDB(self.clock)
        self.storage = FakeStorage(self.clock, put_s=put_s)
        self.store = FakeDict()
        self.world = fakes.FakeWorld()
        self.load_calls = 0
        self.load_s = load_s
        self.engine_fault = engine_fault
        self.stop_calls = 0
        self.env = dict(ENV if env is None else env)
        self.repos: list[FakeCloudRepo] = []
        self.claims = 0
        self.claim_error = claim_error
        self.on_load = None
        self._load = load
        self.engine = None  # set to use a specific engine instead of FakeEngine(fault=engine_fault)

    def load(self):
        self.load_calls += 1
        if self.on_load:
            self.on_load()
        self.clock.advance(self.load_s)
        engine = self.engine or fakes.FakeEngine(self.world, fault=self.engine_fault)
        return Loaded(engine, fakes.FakeFaceAnalyzer(self.world), 1234)

    def make_repo(self, _settings):
        repo = FakeCloudRepo(self.db)
        if self.claim_error is not None:
            repo.fail_claim = self.claim_error
        original = repo.claim

        def counted():
            self.claims += 1
            return original()

        repo.claim = counted
        self.repos.append(repo)
        return repo

    def stop(self):
        self.stop_calls += 1

    def deps(self) -> DrainDeps:
        return DrainDeps(
            breaker=Breaker(self.store, self.clock), settings=lambda: CloudSettings.from_environ(self.env),
            make_repo=self.make_repo, make_storage=lambda _s: self.storage,
            load=self._load or self.load, stop_fetching_inputs=self.stop, clock=self.clock, sleep=self.clock.sleep,
        )

    def run(self) -> dict:
        return drain.drain(self.deps())

    # ledger helpers
    def total_seconds(self) -> Decimal:
        return sum((u["gpu_seconds"] for u in self.db.usage), Decimal(0))

    def total_cost(self) -> Decimal:
        return sum((u["cost_usd"] for u in self.db.usage), Decimal(0))


# 1 -----------------------------------------------------------------------------------------------------
def test_empty_queue_never_loads_and_charges_overhead():
    h = Harness()
    out = h.run()
    assert out["status"] == "empty" and h.load_calls == 0 and h.claims == 0
    rows = h.db.overhead_rows()
    assert len(rows) == 1 and rows[0]["kind"] == c.LEDGER_KIND and rows[0]["user_id"] is None
    assert rows[0]["gpu_seconds"] == Decimal(c.BOOT_OVERHEAD_S + c.SCALEDOWN_WINDOW_S)
    assert h.repos[0].conn.closed


# 2 -----------------------------------------------------------------------------------------------------
def test_three_jobs_one_load_cold_start_once_and_ledger_adds_up():
    h = Harness(load_s=60, put_s=10)
    ids = [h.db.add_job() for _ in range(3)]
    start = h.clock()
    out = h.run()
    end = h.clock()
    assert out["status"] == "drained" and out["processed"] == 3 and out["loaded"] and out["stop"] == "queue_empty"
    assert h.load_calls == 1
    colds = []
    for jid, gid in ids:
        j, g = h.db.jobs[jid], h.db.generations[gid]
        assert j["status"] == "done" and g["status"] == "succeeded" and g["gpu_type"] == c.GPU
        assert j["locked_by"].startswith(c.WORKER_PREFIX)
        rows = h.db.job_rows(jid)
        assert len(rows) == 1 and rows[0]["kind"] == "generate" and rows[0]["user_id"] == "user-1"
        assert g["cost_usd"] == rows[0]["cost_usd"] > 0  # generation cost = its job's ledger rows
        assert j["result"]["pipeline"] == "modal" and j["result"]["gpuType"] == "L4"
        assert Decimal(j["result"]["costUsd"]) == g["cost_usd"]
        assert Decimal(j["result"]["gpuSeconds"]) == rows[0]["gpu_seconds"]
        colds.append(g["cold_start_ms"])
    assert colds == [1234, 0, 0]  # cold start on the first job only
    # load seconds go to the first attempt only
    assert [h.db.job_rows(j)[0]["gpu_seconds"] for j, _ in ids] == [Decimal("80.000"), Decimal("20.000"), Decimal("20.000")]
    # attempts + overhead = boot + the whole call + the scaledown tail
    assert h.total_seconds() == Decimal(c.BOOT_OVERHEAD_S) + Decimal(str(end - start)) + c.SCALEDOWN_WINDOW_S
    assert len(h.db.overhead_rows()) == 1
    assert h.storage.gets.count(h.db.photos[0]["storage_key"]) == 1  # reference photo cached across jobs


def test_warm_second_call_reuses_models_and_charges_only_its_own_time():
    h = Harness(load_s=60, put_s=10)
    h.db.add_job()
    h.run()
    first_total = h.total_seconds()
    h.clock.advance(30)  # idle inside the scaledown window
    jid, gid = h.db.add_job()
    out = h.run()
    assert out["status"] == "drained" and h.load_calls == 1 and not out["loaded"]
    assert h.db.generations[gid]["cold_start_ms"] == 0
    # second call adds exactly (its end - previous end): 30 s idle + 20 s job
    assert h.total_seconds() - first_total == Decimal("50.000")


# 3 -----------------------------------------------------------------------------------------------------
def test_backoff_job_due_soon_is_lingered_for_and_a_late_one_is_not():
    h = Harness(load_s=0, put_s=10)
    soon_j, soon_g = h.db.add_job(due_in=60)
    late_j, late_g = h.db.add_job(due_in=300)
    out = h.run()
    assert out["status"] == "drained" and out["processed"] == 1 and out["stop"] == "queue_empty"
    assert h.db.jobs[soon_j]["status"] == "done"
    assert h.db.jobs[late_j]["status"] == "waiting" and h.db.jobs[late_j]["attempts"] == 0
    assert h.clock.sleeps == [61.0]  # due in 60 s -> one sleep of due + 1


def test_linger_is_capped_by_the_drain_budget():
    used = c.DRAIN_STOP_S - 50
    h = Harness(load_s=0, put_s=used / 2)  # job A ends 50 s before DRAIN_STOP_S
    a_j, _ = h.db.add_job()
    b_j, _ = h.db.add_job(due_in=used + 100)  # due 100 s after A ends: only 50 s of drain budget left
    out = h.run()
    assert h.db.jobs[a_j]["status"] == "done" and h.db.jobs[b_j]["status"] == "waiting"
    assert h.clock.sleeps == [50.0] and out["stop"] == "queue_empty" and out["processed"] == 1


# 4 -----------------------------------------------------------------------------------------------------
def test_budget_hit_mid_drain_leaves_the_rest_waiting():
    h = Harness(load_s=60, put_s=10, env={**ENV, "DAILY_BUDGET_USD": "0.022"})
    ids = [h.db.add_job() for _ in range(3)]
    out = h.run()
    assert out["status"] == "drained" and out["stop"] == "over_budget" and out["processed"] == 2
    assert [h.db.jobs[j]["status"] for j, _ in ids] == ["done", "done", "waiting"]
    assert h.db.jobs[ids[2][0]]["attempts"] == 0
    # the overshoot past the budget is bounded by one job
    attempts_cost = sum((u["cost_usd"] for u in h.db.usage if u["job_id"]), Decimal(0))
    assert attempts_cost - Decimal("0.03") < costs.worst_budget_overshoot_usd()


def test_over_budget_at_start_does_not_load():
    h = Harness(env={**ENV, "DAILY_BUDGET_USD": "0"})
    h.db.add_job()
    out = h.run()
    assert out["status"] == "over_budget" and h.load_calls == 0 and h.claims == 0


def test_drain_stop_is_respected():
    h = Harness(load_s=0, put_s=250)  # each job takes 500 s
    ids = [h.db.add_job() for _ in range(5)]
    out = h.run()
    assert out["stop"] == "drain_stop" and out["processed"] == 3  # started at 0, 500, 1000 (< DRAIN_STOP_S)
    assert [h.db.jobs[j]["status"] for j, _ in ids] == ["done", "done", "done", "waiting", "waiting"]


# 5 -----------------------------------------------------------------------------------------------------
def test_cuda_error_retires_the_container():
    import torch

    h = Harness(load_s=0, engine_fault=lambda: torch.AcceleratorError("illegal address"))
    h.db.add_job()
    h.db.add_job()
    out = h.run()
    assert out["stop"] == "retired" and out["processed"] == 1 and h.stop_calls == 1
    assert drain._WARM is None
    statuses = sorted(j["status"] for j in h.db.jobs.values())
    assert statuses == ["failed", "waiting"]  # cuda_error is final; the second job was never claimed
    assert h.claims == 1


# 6 -----------------------------------------------------------------------------------------------------
def test_default_safe_load_with_empty_models_dir_returns_weights_missing(monkeypatch, tmp_path):
    monkeypatch.setenv("CLIPCART_MODELS_DIR", str(tmp_path))
    monkeypatch.setitem(sys.modules, "torch", ModuleType("torch"))
    h = Harness(load=safe_load)
    jid, _ = h.db.add_job()
    out = h.run()  # no exception escapes
    assert out["status"] == "load_failed" and out["reason"] == "weights_missing"
    assert h.claims == 0 and h.db.jobs[jid]["status"] == "waiting" and h.db.jobs[jid]["attempts"] == 0
    assert h.store[KEY]["until"] - h.clock() == c.BREAKER_WEIGHTS_S
    # the next input sees the breaker and does nothing
    assert h.run()["status"] == "breaker_open" and h.claims == 0


def _stub_heavy(monkeypatch):
    monkeypatch.setitem(sys.modules, "torch", ModuleType("torch"))
    eng = ModuleType("clipcart_core.engine")
    eng.SdxlInstantIdEngine = object
    face = ModuleType("clipcart_core.face")
    face.InsightFaceAnalyzer = object
    monkeypatch.setitem(sys.modules, "clipcart_core.engine", eng)
    monkeypatch.setitem(sys.modules, "clipcart_core.face", face)


def test_system_exit_from_real_load_models_is_caught(monkeypatch, tmp_path):
    monkeypatch.setenv("CLIPCART_MODELS_DIR", str(tmp_path))
    _stub_heavy(monkeypatch)
    from clipcart_local.worker import load_models

    with pytest.raises(SystemExit, match="models not ready"):
        load_models("none")  # what safe_load has to survive
    res = safe_load(precheck=False)
    assert isinstance(res, LoadError) and res.kind == "weights_missing"
    h = Harness(load=lambda: safe_load(precheck=False))
    h.db.add_job()
    out = h.run()
    assert out["status"] == "load_failed" and h.claims == 0


# 7 -----------------------------------------------------------------------------------------------------
def test_runtime_error_in_load_opens_15_min_breaker_and_fails_no_job(monkeypatch):
    import clipcart_local.worker as lw

    def boom(_offload):
        raise RuntimeError("CUDA driver too old")

    monkeypatch.setattr(lw, "load_models", boom)
    h = Harness(load=lambda: safe_load(precheck=False))
    ids = [h.db.add_job() for _ in range(2)]
    out = h.run()
    assert out == {**out, "status": "load_failed", "reason": "load_failed"}
    assert h.store[KEY]["until"] - h.clock() == c.BREAKER_S and h.store[KEY]["reason"] == "load_failed"
    assert all(h.db.jobs[j]["status"] == "waiting" and h.db.jobs[j]["attempts"] == 0 for j, _ in ids)
    assert all(g["status"] == "queued" for g in h.db.generations.values())


def test_safe_load_maps_other_system_exits_and_exceptions(monkeypatch):
    import clipcart_local.worker as lw

    def other_exit(_o):
        raise SystemExit(2)

    monkeypatch.setattr(lw, "load_models", other_exit)
    assert safe_load(precheck=False) == LoadError("load_failed", "2")


# 8 -----------------------------------------------------------------------------------------------------
class FakeCancel(BaseException):
    """Like modal's InputCancellation: a BaseException, not an Exception."""


def test_base_exception_releases_charges_and_reraises():
    h = Harness(load_s=60, put_s=10, engine_fault=FakeCancel())
    jid, gid = h.db.add_job()
    with pytest.raises(FakeCancel):
        h.run()
    j, g = h.db.jobs[jid], h.db.generations[gid]
    assert j["status"] == "waiting" and j["attempts"] == 0 and j["locked_by"] is None  # given back, not failed
    assert g["status"] == "queued"
    rows = h.db.job_rows(jid)
    assert len(rows) == 1 and rows[0]["gpu_seconds"] >= Decimal(60)  # attempt (+ load) charged
    assert len(h.db.overhead_rows()) == 1
    assert h.repos[0].conn.closed


def test_keyboard_interrupt_inside_a_job_is_released_by_run_loop_and_charged():
    h = Harness(load_s=0, engine_fault=KeyboardInterrupt())
    jid, _ = h.db.add_job()
    out = h.run()
    assert out["stop"] == "interrupted"
    assert h.db.jobs[jid]["status"] == "waiting" and h.db.jobs[jid]["attempts"] == 0
    assert len(h.db.job_rows(jid)) == 1


# 9 -----------------------------------------------------------------------------------------------------
@pytest.mark.parametrize("missing", ["DATABASE_URL", "S3_BUCKET"])
def test_missing_settings_is_config_error(missing):
    env = {k: v for k, v in ENV.items() if k != missing}
    h = Harness(env=env)
    h.db.add_job()
    out = h.run()
    assert out["status"] == "config_error" and h.repos == [] and h.load_calls == 0


def test_invalid_budget_is_config_error():
    h = Harness(env={**ENV, "DAILY_BUDGET_USD": "lots"})
    assert h.run()["status"] == "config_error"


def test_claim_db_error_returns_error_and_still_charges_overhead():
    h = Harness(load_s=5, claim_error=RuntimeError("server closed the connection"))
    jid, _ = h.db.add_job()
    out = h.run()
    assert out["status"] == "error" and h.db.jobs[jid]["status"] == "waiting"
    assert len(h.db.overhead_rows()) == 1


def test_make_repo_error_returns_error():
    h = Harness()

    def bad(_s):
        raise OSError("connection refused")

    deps = h.deps()
    deps.make_repo = bad
    assert drain.drain(deps)["status"] == "error"


def test_stale_modal_jobs_are_reset_at_start_and_reset_errors_do_not_stop_the_drain():
    h = Harness(load_s=0)
    jid, _ = h.db.add_job(job={"status": "running", "locked_by": "modal:old:1", "attempts": 1})
    h.db.jobs[jid]["locked_at"] = h.clock() - c.STALE_AFTER_S - 1
    laptop, _ = h.db.add_job(job={"status": "running", "locked_by": "LAPTOP-1:42", "attempts": 1})
    h.db.jobs[laptop]["locked_at"] = h.clock() - 99999
    out = h.run()
    assert out["status"] == "drained" and h.db.jobs[jid]["status"] == "done"
    assert h.db.jobs[laptop]["status"] == "running"

    h2 = Harness(load_s=0)
    h2.db.add_job()
    deps = h2.deps()
    orig = deps.make_repo

    def mk(s):
        r = orig(s)
        r.reset_modal_stale = lambda: (_ for _ in ()).throw(RuntimeError("x"))
        return r

    deps.make_repo = mk
    assert drain.drain(deps)["status"] == "drained"


def test_return_value_has_no_secrets():
    h = Harness()
    h.db.add_job()
    out = h.run()
    text = repr(out)
    for k in ("DATABASE_URL", "MODAL_WAKE_TOKEN", "S3_ENDPOINT"):
        assert ENV[k] not in text


# 10 ----------------------------------------------------------------------------------------------------
def test_three_wakes_during_a_cold_boot_give_one_container_one_load_one_run():
    h = Harness(load_s=90, put_s=10)
    jid, gid = h.db.add_job()
    fn = SerialFakeFunction(h.deps)
    fn.spawn()  # POST wake

    def during_load():
        if h.load_calls == 1:
            fn.spawn()  # 60 s re-wake from the web poll
            fn.spawn()  # the sweep

    h.on_load = during_load
    start = h.clock()
    results = fn.run_all()
    end = h.clock()
    assert fn.containers == 1 and fn.max_concurrent == 1
    assert h.load_calls == 1
    assert [r["status"] for r in results] == ["drained", "empty", "empty"]
    assert results[0]["processed"] == 1
    j = h.db.jobs[jid]
    assert j["status"] == "done" and j["attempts"] == 1 and len(h.db.job_rows(jid)) == 1
    # one boot, one tail: the extra inputs add no idle cost of their own
    assert len(h.db.overhead_rows()) == 1
    assert h.total_seconds() == Decimal(c.BOOT_OVERHEAD_S) + Decimal(str(end - start)) + c.SCALEDOWN_WINDOW_S


def test_overhead_seconds_rules():
    assert drain.overhead_seconds(start=0, end=100, last_end=None, charged=40) == c.BOOT_OVERHEAD_S + 60 + c.SCALEDOWN_WINDOW_S
    assert drain.overhead_seconds(start=50, end=100, last_end=20, charged=30) == 50
    assert drain.overhead_seconds(start=50, end=60, last_end=20, charged=999) == 0


# 11 ----------------------------------------------------------------------------------------------------
# Track B's multi-image jobs (numImages 1-4): each image is saved (and heartbeats the lock) as it is made.
def test_four_image_job_is_one_attempt_one_ledger_row_with_heartbeats():
    h = Harness(load_s=60, put_s=10)  # 2 puts per image -> 20 s per image
    jid, gid = h.db.add_job(gen={"num_images": 4, "seed": 100})
    out = h.run()
    assert out["status"] == "drained" and out["processed"] == 1
    j, g = h.db.jobs[jid], h.db.generations[gid]
    assert j["status"] == "done" and g["status"] == "succeeded" and g["error_code"] is None
    assert sorted(p for (gg, p) in h.db.images if gg == gid) == [0, 1, 2, 3]
    assert [h.db.images[(gid, p)]["seed"] for p in range(4)] == [100, 101, 102, 103]
    assert j["heartbeats"] == 4
    rows = h.db.job_rows(jid)
    assert len(rows) == 1 and rows[0]["gpu_seconds"] == Decimal("140.000")  # 4 x 20 s + 60 s load, once
    assert g["cost_usd"] == rows[0]["cost_usd"] and j["result"]["pipeline"] == "modal"
    assert len(j["result"]["images"]) == 4  # B's jobs.result is kept; the cost fields are merged in
    assert h.total_seconds() == Decimal(c.BOOT_OVERHEAD_S) + Decimal("140") + c.SCALEDOWN_WINDOW_S


def test_partial_generation_is_terminal_and_costed():
    h = Harness(load_s=0, put_s=10)
    h.engine = FlakyEngine(h.world, {3}, lambda: RuntimeError("boom"))  # image 2 fails, final (not retryable)
    jid, gid = h.db.add_job(gen={"num_images": 4})
    out = h.run()
    j, g = h.db.jobs[jid], h.db.generations[gid]
    assert out["processed"] == 1 and j["status"] == "done"
    assert g["status"] == "succeeded" and g["error_code"] == "INTERNAL"  # "Made 2 of 4" (B's partial rule)
    assert sorted(p for (gg, p) in h.db.images if gg == gid) == [0, 1]
    rows = h.db.job_rows(jid)
    assert len(rows) == 1 and g["cost_usd"] == rows[0]["cost_usd"] > 0


def test_retryable_failure_mid_job_resumes_in_the_same_call_and_charges_each_attempt_once():
    import torch

    h = Harness(load_s=60, put_s=10)
    h.engine = FlakyEngine(h.world, {2}, lambda: torch.OutOfMemoryError("oom"))  # image 1 of attempt 1
    jid, gid = h.db.add_job(gen={"num_images": 3})
    out = h.run()
    j, g = h.db.jobs[jid], h.db.generations[gid]
    assert out["status"] == "drained" and out["stop"] == "queue_empty" and h.load_calls == 1
    assert h.clock.sleeps == [61.0]  # backoff 30 s * 2^1, lingered for in the same call
    assert j["status"] == "done" and j["attempts"] == 2 and g["status"] == "succeeded" and g["error_code"] is None
    assert sorted(p for (gg, p) in h.db.images if gg == gid) == [0, 1, 2]  # image 0 kept, 1-2 made on retry
    rows = h.db.job_rows(jid)
    assert [r["gpu_seconds"] for r in rows] == [Decimal("80.000"), Decimal("40.000")]  # load on attempt 1 only
    assert g["cost_usd"] == sum((r["cost_usd"] for r in rows), Decimal(0))
    assert Decimal(j["result"]["costUsd"]) == g["cost_usd"]


def test_generation_deleted_mid_job_is_a_lost_lock_charged_once():
    h = Harness(load_s=0, put_s=10)
    jid, gid = h.db.add_job(gen={"num_images": 2})
    original = h.storage.put
    puts = {"n": 0}

    def put(key, data, ctype):
        original(key, data, ctype)
        puts["n"] += 1
        if puts["n"] == 2:  # after image 0's upload, before its save_image: the user deletes the generation
            h.db.generations.pop(gid)

    h.storage.put = put
    out = h.run()
    assert out["status"] == "drained" and out["processed"] == 1
    assert h.db.jobs[jid]["status"] == "running"  # nothing of ours to write (run_loop: lost)
    rows = h.db.job_rows(jid)
    assert len(rows) == 1 and rows[0]["user_id"] is None  # the generation is gone, the GPU time is still charged


# cloud-first ------------------------------------------------------------------------------------------
class AnalyzeHarness(Harness):
    """The analyze pool: same drain, CPU pool constants, a stand-in analyze handler (the real one is
    clipcart_local.analyze, covered by the local_gpu suite)."""

    def make_repo(self, _settings):
        repo = FakeCloudRepo(self.db, worker_id="modal-cpu:ta-1:1", pool=c.ANALYZE_POOL)
        self.repos.append(repo)
        return repo

    def deps(self) -> DrainDeps:
        d = super().deps()
        d.pool = c.ANALYZE_POOL
        return d


def _analyze_job(h: Harness) -> str:
    jid, _ = h.db.add_job(job={"type": "analyze_photos", "payload": {"characterId": fakes.__name__}})
    return jid


def test_analyze_pool_claims_only_photo_checks_and_charges_cpu_rows(monkeypatch):
    from clipcart_local import worker as lw

    seen: list[str] = []

    def fake_analyze(rt, job):
        seen.append(job["type"])
        rt.repo.finish_skipped(job, "test")  # a terminal write: charges the attempt like finalize does
        return lw.JobResult("skipped")

    monkeypatch.setitem(lw.HANDLERS, "analyze_photos", fake_analyze)
    h = AnalyzeHarness(load_s=3)
    gen_j, _ = h.db.add_job()  # a generate job: never touched by the CPU pool
    a1, a2 = _analyze_job(h), _analyze_job(h)
    out = h.run()
    assert out["pool"] == "analyze" and out["status"] == "drained" and out["processed"] == 2 and seen == ["analyze_photos"] * 2
    assert h.db.jobs[gen_j]["status"] == "waiting" and h.db.jobs[gen_j]["attempts"] == 0
    assert all(h.db.jobs[j]["status"] == "done" for j in (a1, a2))
    assert {u["kind"] for u in h.db.usage} == {"analyze_photos"} and {u["gpu_type"] for u in h.db.usage} == {"cpu"}
    assert len(h.db.job_rows(a1)) == len(h.db.job_rows(a2)) == 1
    # CPU price: a whole call costs a fraction of a cent
    assert h.total_cost() < Decimal("0.01")
    assert h.total_cost() == sum((costs.cost_of(u["gpu_seconds"], c.ANALYZE_POOL) for u in h.db.usage), Decimal(0))


def test_analyze_pool_default_load_is_the_face_only_loader():
    d = DrainDeps(breaker=Breaker(FakeDict()), pool=c.ANALYZE_POOL)
    assert d.load is drain.safe_load_faces
    assert DrainDeps(breaker=Breaker(FakeDict())).load is drain.safe_load


def test_kill_switch_stops_a_drain_before_loading():
    h = Harness()
    h.db.add_job()
    Breaker(h.store, h.clock).set_paused(True)
    out = h.run()
    assert out["status"] == "paused" and h.load_calls == 0 and h.claims == 0


def test_monthly_budget_stops_the_drain():
    h = Harness(env={**ENV, "MONTHLY_BUDGET_USD": "0"})
    h.db.add_job()
    out = h.run()
    assert out["status"] == "over_budget" and h.load_calls == 0


def test_heartbeat_follows_the_drain_and_is_detached_not_stopped():
    class Hb:
        def __init__(self):
            self.states, self.started, self.detached = [], False, False

        def set(self, state, job=None):
            self.states.append(state)

        def touch(self):
            pass

        def start(self):
            self.started = True

        def detach(self):
            self.detached = True

    hb = Hb()
    h = Harness()
    h.db.add_job()
    d = h.deps()
    d.make_heartbeat = lambda _s, pool: hb
    out = drain.drain(d)
    assert out["processed"] == 1 and hb.started and hb.detached
    assert hb.states[:2] == ["starting", "idle"] and "busy" in hb.states and hb.states[-1] == "idle"


def test_stage_mismatch_is_a_config_error():
    h = Harness(env={**ENV, "CLIPCART_ENV": "prod", "CLIPCART_MODAL_ENV": "dev"})
    h.db.add_job()
    assert h.run()["status"] == "config_error" and h.claims == 0
    h2 = Harness(env={**ENV, "CLIPCART_MODAL_ENV": "dev"})  # no CLIPCART_ENV in the Secret at all
    h2.db.add_job()
    assert h2.run()["status"] == "config_error"


# stage B: the media pool -------------------------------------------------------------------------------
class MediaHarness(Harness):
    def make_repo(self, _settings):
        repo = FakeCloudRepo(self.db, worker_id="modal-media:ta-1:1", pool=c.MEDIA_POOL)
        self.repos.append(repo)
        return repo

    def deps(self) -> DrainDeps:
        d = super().deps()
        d.pool = c.MEDIA_POOL
        return d


class FakeVideoEngine:
    name, version, needs_gpu = "fake", "1", False

    def __init__(self, clock, secs):
        self.clock, self.secs, self.calls = clock, secs, 0

    def make_video(self, *a, **k):
        self.calls += 1
        self.clock.advance(self.secs)
        return "ok"


def test_media_pool_default_load_is_the_video_engine_loader():
    assert DrainDeps(breaker=Breaker(FakeDict()), pool=c.MEDIA_POOL).load is drain.safe_load_media


def test_safe_load_media_reports_an_unknown_engine_as_load_failed():
    res = drain.safe_load_media({"CLIPCART_VIDEO_ENGINE": "no-such-engine"})
    assert isinstance(res, LoadError) and res.kind == "load_failed" and "no-such-engine" in res.msg


def test_media_pool_charges_the_remote_gpu_row_with_the_attempt(monkeypatch):
    from clipcart_local import worker as lw

    def fake_video(rt, job):
        rt.video_engine.make_video()  # the metered real-model call (wall time -> repo.add_remote)
        rt.repo.finish_skipped(job, "test")
        return lw.JobResult("skipped")

    monkeypatch.setitem(lw.HANDLERS, "generate_video", fake_video)
    h = MediaHarness(load_s=1)
    inner = FakeVideoEngine(h.clock, 40)
    metered = drain.MeteredEngine(inner, c.REMOTE_ENGINES["ltx_modal"])
    monkeypatch.setattr(drain.time, "monotonic", h.clock)  # the meter's own clock
    h._load = lambda: Loaded(metered, None, 5)
    gen_j, _ = h.db.add_job()  # generate: not for this pool
    vid_j, _ = h.db.add_job(job={"type": "generate_video", "payload": {"videoId": "00000000-0000-4000-8000-000000000001"}})
    out = h.run()
    assert out["pool"] == "media" and out["processed"] == 1 and inner.calls == 1
    assert h.db.jobs[gen_j]["status"] == "waiting"
    rows = h.db.job_rows(vid_j)
    assert sorted(r["gpu_type"] for r in rows) == ["L4", "cpu"] and {r["kind"] for r in rows} == {"generate_video"}
    remote = next(r for r in rows if r["gpu_type"] == "L4")
    assert remote["gpu_seconds"] == Decimal(40 + 60)  # wall time + one scaledown tail
    assert remote["cost_usd"] == costs.remote_cost_of(100, c.REMOTE_ENGINES["ltx_modal"])
    # a second attempt never re-charges the first call
    assert h.repos[0].pending_remote == []
