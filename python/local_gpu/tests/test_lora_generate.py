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
