"""M4 LoRA generations in the queue worker (fakes): the spec reaches the engine, the laptop fails final with no
retry and no GPU work, and the other methods are unchanged."""

from __future__ import annotations

from pathlib import Path

import pytest

from conftest import CHAR, GEN, JOB
from clipcart_core.lora.spec import LoraSpec
from clipcart_local.loras import NoLoraStore
from clipcart_local.worker import process_job

LORA = "33333333-3333-4333-8333-333333333333"


class SpecStore:
    def __init__(self, tmp: Path) -> None:
        self.calls: list[tuple[str, float]] = []
        self.tmp = tmp

    def resolve(self, gen, strength):
        self.calls.append((gen["lora_id"], strength))
        return LoraSpec(gen["lora_id"], self.tmp / "l.safetensors", "ohwx", strength)


def _claim(repo):
    job = repo.claim()
    assert job is not None
    return job


@pytest.mark.parametrize(("method", "base"), [("lora", "prompt_only"), ("lora_instantid", "instantid")])
def test_spec_reaches_the_engine(repo, runtime, tmp_path, method, base):
    store = SpecStore(tmp_path)
    runtime.loras = store
    repo.add(gen={"face_method": method, "lora_id": LORA, "num_images": 2,
                  "settings": {"steps": 2, "width": 768, "height": 768, "loraStrength": 1.2}})
    res = process_job(runtime, _claim(repo))
    assert res.status == "succeeded"
    assert store.calls == [(LORA, 1.2)]  # resolved once per job, not per image
    calls = runtime.engine.calls
    assert len(calls) == 2 and all(c["lora"].lora_id == LORA for c in calls)
    assert all(c["faceMethod"] == base and c["prompt"].startswith("ohwx person, ") for c in calls)
    assert repo.generations[GEN]["status"] == "succeeded"


def test_laptop_fails_final_without_retry_or_gpu_work(repo, runtime):
    assert isinstance(runtime.loras, NoLoraStore)  # the default
    repo.add(gen={"face_method": "lora_instantid", "lora_id": LORA})
    res = process_job(runtime, _claim(repo))
    assert res.status == "failed" and res.failure.retryable is False
    assert (res.failure.code, res.failure.reason) == ("LORA_FILE_MISSING", "lora_not_on_this_worker")
    assert runtime.engine.calls == []
    j = repo.jobs[JOB]
    assert j["status"] == "failed" and not j.get("delay")
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("failed", "LORA_FILE_MISSING")


@pytest.mark.parametrize("method", ["instantid", "prompt_only"])
def test_other_methods_never_touch_the_store(repo, runtime, method):
    class Boom:
        def resolve(self, *a):
            raise AssertionError("resolve must not be called")

    runtime.loras = Boom()
    repo.add(gen={"face_method": method})
    res = process_job(runtime, _claim(repo))
    assert res.status == "succeeded"
    assert runtime.engine.calls[0]["lora"] is None


def test_generation_row_has_lora_id_column():
    from clipcart_local.db import PgRepo

    import inspect

    assert "lora_id" in inspect.getsource(PgRepo.load_generation)
    assert CHAR


# ------------------------------------------------------------------ retirement (hostile round H1-F1/F2)
def _unload_failed_runtime(repo, runtime, world, tmp_path):
    import fakes
    from clipcart_core.errors import ErrorCode, JobError

    runtime.loras = SpecStore(tmp_path)
    runtime.engine = fakes.FakeEngine(world, fault=JobError(ErrorCode.INTERNAL, "lora_unload_failed", "x", stage="generate"))
    repo.add(gen={"face_method": "lora_instantid", "lora_id": LORA})


def test_lora_unload_failed_retires_the_worker(repo, runtime, world, tmp_path):
    """A LoRA that could not be taken out of the shared UNet must never meet the next job (maybe another user's)."""
    _unload_failed_runtime(repo, runtime, world, tmp_path)
    res = process_job(runtime, _claim(repo))
    assert res.status == "failed" and res.failure.reason == "lora_unload_failed"
    assert res.retire is True


def test_run_loop_stops_with_the_retired_exit_after_lora_unload_failed(repo, runtime, world, tmp_path):
    from clipcart_local.worker import EXIT_RETIRED, StopFlag, run_loop

    _unload_failed_runtime(repo, runtime, world, tmp_path)
    assert run_loop(runtime, StopFlag(), once=True, sleep=lambda s: None) == EXIT_RETIRED


def test_only_cuda_error_and_lora_unload_failed_retire_the_worker():
    from clipcart_core.errors import REASONS
    from clipcart_local import policy

    assert policy.WORKER_RETIRE_REASONS == {"cuda_error", "lora_unload_failed"}
    flagged = {s.reason for s in REASONS if s.retire}
    assert policy.WORKER_RETIRE_REASONS <= flagged  # both are retire=True in the catalogue
    f = policy.Failure("GPU_OUT_OF_MEMORY", "cuda_oom", "m", True)
    assert policy.must_retire(f, True) is False  # OOM keeps the long-lived worker running (per-job failure)
    assert policy.must_retire(policy.Failure("INTERNAL", "lora_unload_failed", "m", False), False) is False
