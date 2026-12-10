"""M4 train_worker body (cloud/train.py) on fakes: no GPU, no Modal, no DB, a fake clock.

The training itself is a fake with the real train_lora signature; the core trainer is tested on the tiny CPU
pipeline in core/tests/test_lora_train_tiny.py.
"""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path

import numpy as np
import pytest
from cloud_helpers import FakeClock, FakeDict
from train_mem import CHAR, USER, MemTrain

from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.lora import presets
from clipcart_core.lora.train import TrainCanceled, TrainResult, tmp_path_for
from clipcart_core.timing import SoftDeadline
from clipcart_local.storage import StorageError
from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import train as tr
from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.settings import CloudSettings

ENV = {"DATABASE_URL": "postgresql:///t", "S3_ENDPOINT": "https://s3.test", "S3_REGION": "r",
       "S3_ACCESS_KEY_ID": "k", "S3_SECRET_ACCESS_KEY": "s", "S3_BUCKET": "b"}


class Store:
    """Photo storage with put (the deps must hide it)."""

    def __init__(self, fail: bool = False) -> None:
        self.gets: list[str] = []
        self.fail = fail
        self.puts = 0

    def get(self, key: str) -> bytes:
        self.gets.append(key)
        if self.fail:
            raise StorageError("NoSuchKey")
        return b"img:" + key.encode()

    def put(self, *a) -> None:  # pragma: no cover - must never be reachable
        self.puts += 1


class FakeTrainer:
    """train_lora's signature. Each step takes `s_per_step` on the fake clock."""

    def __init__(self, clock: FakeClock, s_per_step: float = 1.0, fault: BaseException | None = None,
                 fault_at: int = 0) -> None:
        self.clock = clock
        self.s_per_step = s_per_step
        self.fault = fault
        self.fault_at = fault_at
        self.calls: list[dict] = []

    def __call__(self, components, images, cfg, out_file, *, device, on_step, should_stop, deadline):
        self.calls.append({"images": len(images), "cfg": cfg, "out": Path(out_file), "device": device})
        tmp = tmp_path_for(Path(out_file))
        tmp.mkdir(parents=True, exist_ok=True)
        try:
            for step in range(1, cfg.steps + 1):
                self.clock.advance(self.s_per_step)
                if self.fault is not None and step == self.fault_at:
                    raise self.fault
                on_step(step, cfg.steps, 0.1)
                if should_stop():
                    raise TrainCanceled()
                try:
                    deadline.check()
                except SoftDeadline:
                    raise JobError(ErrorCode.TIMEOUT, "soft_deadline", "deadline", stage="train") from None
            Path(out_file).write_bytes(b"lora")
            return TrainResult(cfg.steps, 0.05, cfg.steps * self.s_per_step, 4, 15000)
        finally:
            import shutil

            shutil.rmtree(tmp, ignore_errors=True)


class Env:
    def __init__(self, tmp: Path, *, budget: str = "1.00", s_per_step: float = 1.0, fault=None, fault_at=0,
                 store: Store | None = None, load=None) -> None:
        self.clock = FakeClock(1000)
        self.db = MemTrain()
        self.db.clock = self.clock
        self.store = store or Store()
        self.trainer = FakeTrainer(self.clock, s_per_step, fault, fault_at)
        self.commits = 0
        self.state = FakeDict()
        self.root = tmp / "loras"
        self.root.mkdir()
        self.storages: list = []
        self.datasets: list = []
        self.settings = CloudSettings.from_environ({**ENV, "DAILY_BUDGET_USD": budget})
        self.load = load or (lambda: {"unet": "fake"})

    def make_storage(self, _s):
        st = tr.GetOnlyStorage(self.store)
        self.storages.append(st)
        return st

    def build(self, blobs, bboxes, res):
        self.datasets.append((list(blobs), list(bboxes), res))
        return [np.zeros((res, res, 3), dtype=np.uint8) for _ in blobs]

    def commit(self):
        self.commits += 1

    def deps(self) -> tr.TrainDeps:
        return tr.TrainDeps(breaker=Breaker(self.state, self.clock), settings=lambda: self.settings,
                            make_repo=lambda _s: self.db, make_storage=self.make_storage, load=self.load,
                            train=self.trainer, build_dataset=self.build, lora_root=self.root, commit=self.commit,
                            clock=self.clock, device="cpu")


@pytest.fixture(autouse=True)
def _fresh():
    tr.reset_container_state()
    yield
    tr.reset_container_state()


def run(e: Env) -> dict:
    return tr.train_once(e.deps())


def job_rows(e: Env, jid: str):
    return [u for u in e.db.usage if u["job_id"] == jid]


# ---------------------------------------------------------------------------- happy path
def test_happy_path_one_ledger_row_one_commit_throttled_progress(tmp_path):
    e = Env(tmp_path, s_per_step=2.0)
    jid, lid = e.db.add(config={"steps": 70})
    out = run(e)
    assert out["status"] == "ready" and out["steps"] == 70
    lora = e.db.loras[lid]
    rel = f"u/{USER}/c/{CHAR}/{lid}.safetensors"
    assert lora["status"] == "ready" and lora["volume_path"] == rel and lora["step"] == 70
    assert (e.root / rel).read_bytes() == b"lora"
    assert e.commits == 1
    rows = job_rows(e, jid)
    assert len(rows) == 1 and rows[0]["kind"] == "train_lora" and rows[0]["gpu"] == c.TRAIN_GPU
    job = e.db.jobs[jid]
    assert job["status"] == "done" and Decimal(job["result"]["costUsd"]) == rows[0]["cost"]
    assert lora["cost_usd"] == rows[0]["cost"].quantize(Decimal("0.0001"), rounding="ROUND_CEILING")
    r = job["result"]
    assert r["pipeline"] == "modal" and r["steps"] == 70 and r["sPerStep"] == 2.0 and r["peakVramMb"] == 15000
    assert r["photoCount"] == 8
    # the ledger: wall seconds of the call + boot (first call of the container) + the scaledown tail
    assert rows[0]["secs"] == Decimal(70 * 2.0 + c.BOOT_OVERHEAD_S + c.TRAIN_SCALEDOWN_S).quantize(Decimal("0.001"))
    assert rows[0]["cost"] == tr.ledger_for(70 * 2.0 + c.BOOT_OVERHEAD_S + c.TRAIN_SCALEDOWN_S)["cost"]
    assert len(e.db.usage) == 1  # nothing else charged
    # progress at most every 5 s (+ the last step), heartbeat every 60 s
    times = [t for t, _ in e.db.progress_calls]
    assert all(b - a >= c.TRAIN_PROGRESS_MIN_S for a, b in zip(times, times[1:-1]))
    assert e.db.progress_calls[-1][1] == 70
    beats = e.db.heartbeats
    assert len(beats) == 2 and all(b - a >= c.TRAIN_HEARTBEAT_S for a, b in zip(beats, beats[1:]))
    # the storage the training saw can only read
    assert all(not hasattr(s, "put") and not hasattr(s, "delete") for s in e.storages) and e.store.puts == 0
    assert e.db.closed == 1


def test_holdout_photos_are_never_used(tmp_path):
    e = Env(tmp_path)
    jid, lid = e.db.add(n_photos=12, holdout=3)
    run(e)
    holdout_keys = {p["storage_key"] for p in e.db.photos.values() if p["role"] == "holdout"}
    assert len(e.store.gets) == 9 and not set(e.store.gets) & holdout_keys
    blobs, bboxes, res = e.datasets[0]
    assert len(blobs) == 9 and bboxes[0] == {"x": 10, "y": 10, "w": 100, "h": 100} and res == 64


def test_second_call_of_a_container_pays_no_boot(tmp_path):
    e = Env(tmp_path)
    j1, _ = e.db.add(config={"steps": 3})
    j2, _ = e.db.add(config={"steps": 3})
    run(e)
    run(e)
    assert job_rows(e, j1)[0]["secs"] - job_rows(e, j2)[0]["secs"] == c.BOOT_OVERHEAD_S


# ---------------------------------------------------------------------------- refusals before the claim
def test_over_budget_is_not_claimed(tmp_path):
    e = Env(tmp_path, budget="0.60")
    jid, lid = e.db.add(reserve="0.508011")
    e.db.spent = Decimal("0.10")
    out = run(e)
    assert out["status"] == "over_budget"
    assert e.db.jobs[jid]["status"] == "waiting" and e.db.loras[lid]["status"] == "queued"
    assert e.trainer.calls == [] and job_rows(e, jid) == []


def test_default_budget_fits_one_standard_training(tmp_path):
    """DAILY_BUDGET_USD 1.00 (the default) and nothing spent: a standard training is claimed."""
    e = Env(tmp_path, budget=str(c.DEFAULT_DAILY_BUDGET_USD))
    jid, _ = e.db.add(preset="standard", reserve=str(presets.reserve_usd("standard")), config={"steps": 2})
    assert run(e)["status"] == "ready"


def test_idle_and_breaker_open(tmp_path):
    e = Env(tmp_path)
    assert run(e)["status"] == "idle"
    e.db.add()
    Breaker(e.state, e.clock).open("load_failed", 60)  # the GPU pool's breaker never stops a training
    assert run(e)["status"] != "breaker_open"
    (tmp_path / "second").mkdir()
    e2 = Env(tmp_path / "second")
    e2.db.add()
    Breaker(e2.state, e2.clock).for_pool("train").open("load_failed", 60)
    assert run(e2)["status"] == "breaker_open" and e2.trainer.calls == []
    assert all(u["job_id"] is None for u in e2.db.usage)  # only container overhead was charged


def test_load_failure_opens_the_breaker_and_claims_nothing(tmp_path):
    e = Env(tmp_path, load=lambda: tr.LoadFailed("weights_missing", "x"))
    jid, _ = e.db.add()
    out = run(e)
    assert out == {"status": "load_failed", "reason": "weights_missing"}
    assert e.db.jobs[jid]["status"] == "waiting"
    assert Breaker(e.state, e.clock).for_pool("train").is_open()[0]
    # a training problem never stops image generation (the GPU pool keeps its own breaker closed)
    assert not Breaker(e.state, e.clock).is_open()[0]


def test_config_error_touches_nothing(tmp_path):
    e = Env(tmp_path)
    e.settings = CloudSettings.from_environ({"DATABASE_URL": "postgresql:///t"})
    assert run(e)["status"] == "config_error" and e.db.usage == []


# ---------------------------------------------------------------------------- after the claim
def test_start_finding_no_queued_lora_skips_the_job(tmp_path):
    e = Env(tmp_path)
    jid, lid = e.db.add()
    real_start = e.db.start
    e.db.start = lambda lora_id: (e.db.loras.pop(lora_id), real_start(lora_id))[1]  # deleted right after the peek
    out = run(e)
    assert out["status"] == "skipped"
    assert e.db.jobs[jid]["status"] == "done" and e.db.jobs[jid]["result"] == {"skipped": "lora_gone"}
    assert len(job_rows(e, jid)) == 1 and e.trainer.calls == []


def test_photos_removed_is_not_enough_photos(tmp_path):
    e = Env(tmp_path)
    jid, lid = e.db.add()
    for p in list(e.db.photos.values())[2:5]:
        p["status"] = "rejected"
    out = run(e)
    assert (out["status"], out["code"], out["reason"]) == ("failed", "NOT_ENOUGH_PHOTOS", "photos_removed")
    assert e.db.loras[lid]["status"] == "failed" and e.db.loras[lid]["error_code"] == "NOT_ENOUGH_PHOTOS"
    assert e.db.jobs[jid]["status"] == "failed" and len(job_rows(e, jid)) == 1 and e.trainer.calls == []


def test_storage_error_fails_final(tmp_path):
    e = Env(tmp_path, store=Store(fail=True))
    jid, lid = e.db.add()
    out = run(e)
    assert (out["code"], out["reason"]) == ("STORAGE_ERROR", "photo_download_failed")
    assert e.db.jobs[jid]["status"] == "failed" and len(job_rows(e, jid)) == 1


def test_oom_is_final_and_partials_are_deleted(tmp_path):
    oom = JobError(ErrorCode.GPU_OUT_OF_MEMORY, "cuda_oom", "oom", stage="train")
    e = Env(tmp_path, fault=oom, fault_at=2)
    jid, lid = e.db.add()
    out = run(e)
    assert (out["status"], out["code"]) == ("failed", "GPU_OUT_OF_MEMORY")
    assert e.db.jobs[jid]["status"] == "failed" and e.db.jobs[jid]["attempts"] == 1  # never retried
    assert e.db.loras[lid]["status"] == "failed"
    assert list(e.root.rglob("*.safetensors*")) == [] and len(job_rows(e, jid)) == 1


def test_unexpected_exception_is_internal(tmp_path):
    e = Env(tmp_path, fault=RuntimeError("bug"), fault_at=1)
    jid, lid = e.db.add()
    out = run(e)
    assert (out["code"], out["reason"]) == ("INTERNAL", "unexpected_remote")
    assert e.db.loras[lid]["status"] == "failed" and len(job_rows(e, jid)) == 1


def test_soft_deadline(tmp_path):
    e = Env(tmp_path, s_per_step=100.0)
    jid, lid = e.db.add(config={"steps": 20, "softDeadlineS": 450})
    out = run(e)
    assert (out["code"], out["reason"]) == ("TIMEOUT", "soft_deadline")
    assert e.db.loras[lid]["status"] == "failed" and len(e.trainer.calls) == 1
    assert list(e.root.rglob("*.safetensors*")) == []


def test_lost_lock_deletes_the_file_and_keeps_the_ledger_row(tmp_path):
    e = Env(tmp_path, s_per_step=6.0)
    jid, lid = e.db.add(config={"steps": 10})
    orig = e.db.progress

    def progress(job, lora_id, step):
        if step >= 3:
            e.db.jobs[jid].update(status="waiting", locked_by=None)  # reset by someone else
        return orig(job, lora_id, step)

    e.db.progress = progress
    out = run(e)
    assert out["status"] == "lost"
    assert list(e.root.rglob("*.safetensors*")) == []
    assert len(job_rows(e, jid)) == 1 and e.db.loras[lid]["status"] == "training"  # the sweep fails it


def test_finish_finding_no_lora_deletes_the_file(tmp_path):
    e = Env(tmp_path)
    jid, lid = e.db.add(config={"steps": 2})
    orig = e.db.finish_ok

    def finish_ok(job, lora_id, **kw):
        e.db.loras.pop(lora_id)  # the character was deleted while it trained
        return orig(job, lora_id, **kw)

    e.db.finish_ok = finish_ok
    out = run(e)
    assert out["status"] == "lost"
    assert list(e.root.rglob("*.safetensors*")) == [] and e.commits == 2  # after training, again after the delete
    assert len(job_rows(e, jid)) == 1


def test_base_exception_propagates_after_cleanup(tmp_path):
    e = Env(tmp_path, fault=KeyboardInterrupt(), fault_at=1)
    jid, _ = e.db.add()
    with pytest.raises(KeyboardInterrupt):
        run(e)
    assert len(job_rows(e, jid)) == 1 and e.db.closed == 1


# ---------------------------------------------------------------------------- constants and money
def test_train_constants_match_core_presets():
    assert c.TRAIN_GPU == presets.TRAIN_GPU and c.TRAIN_CPU_LIMIT == presets.TRAIN_CPU_LIMIT
    assert c.TRAIN_CPU_REQUEST == presets.TRAIN_CPU_REQUEST
    assert c.TRAIN_MEMORY_MIB == presets.TRAIN_MEMORY_GIB * 1024
    assert c.BOOT_OVERHEAD_S == presets.BOOT_OVERHEAD_S and c.TRAIN_CLEANUP_S == presets.TRAIN_CLEANUP_S
    assert c.TRAIN_MAX_SOFT_DEADLINE_S == max(p["soft_deadline_s"] for p in presets.PRESETS.values())
    assert c.TRAIN_TIMEOUT_S >= c.TRAIN_MAX_SOFT_DEADLINE_S + 300
    assert c.TRAIN_RESERVE_FALLBACK_USD == max(presets.reserve_usd(n) for n in presets.PRESET_NAMES)
    assert not c.TRAIN_PREFIX.startswith(c.WORKER_PREFIX)  # the generate sweep never resets a training
    assert c.TRAIN_STALE_AFTER_S > c.TRAIN_HEARTBEAT_S * 5 and c.TRAIN_MAX_CONTAINERS == 1
    assert c.TRAIN_QUEUE_TIMEOUT_MIN > c.SWEEP_PERIOD_MIN


def test_every_reserve_fits_the_default_budget_on_both_sides():
    """The app (env.ts DAILY_BUDGET_USD default) and the worker (DEFAULT_DAILY_BUDGET_USD) agree, and a fresh day
    at that default can always start one training of either preset."""
    import re

    env_ts = (Path(c.PYTHON_DIR).parent / "apps" / "web" / "src" / "server" / "env.ts").read_text(encoding="utf-8")
    m = re.search(r"DAILY_BUDGET_USD: z\.coerce\.number\(\)\.nonnegative\(\)\.default\(([\d.]+)\)", env_ts)
    assert m and Decimal(m.group(1)) == c.DEFAULT_DAILY_BUDGET_USD == Decimal("1.00")
    for name in presets.PRESET_NAMES:
        assert presets.reserve_usd(name) < c.DEFAULT_DAILY_BUDGET_USD


def test_ledger_rate_is_the_train_worker_rate():
    from clipcart_core import pricing

    from clipcart_worker.cloud import costs

    # cloud-first moved run_gpu to an L4; training stays on its own A10 shape
    assert tr.rate() == pricing.expected_rate(c.TRAIN_GPU, c.TRAIN_CPU_REQUEST, Decimal(c.TRAIN_MEMORY_MIB) / 1024)
    assert tr.ledger_for(1)["cost"] == Decimal("0.000337")
    assert costs.train_worst_call_usd() < Decimal("1.15")
    assert any("preset standard" in ln for ln in costs.lines())
