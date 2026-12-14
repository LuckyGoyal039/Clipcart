"""Queue worker logic with fakes: claim -> run_job (core fakes) -> upload -> finish / fail / retry."""

from __future__ import annotations

import io
from datetime import timedelta

import pytest
from PIL import Image

import fakes
from conftest import CHAR, GEN, JOB, USER, FakeRepo
from clipcart_core.errors import ErrorCode, JobError
from clipcart_local import policy
from clipcart_local.policy import Failure, decide_retry
from clipcart_local.worker import EXIT_INTERRUPTED, EXIT_OK, EXIT_RETIRED, StopFlag, process_job, run_loop


def _claim(repo: FakeRepo) -> dict:
    job = repo.claim()
    assert job is not None
    return job


# ------------------------------------------------------------------- success path
def test_success_writes_image_thumb_rows_and_done(repo, storage, runtime):
    repo.add()
    res = process_job(runtime, _claim(repo))
    assert res.status == "succeeded"

    ikey = f"u/{USER}/c/{CHAR}/gen/{GEN}/0.webp"
    tkey = f"u/{USER}/c/{CHAR}/gen/{GEN}/0-thumb.webp"
    data, ctype = storage.objects[ikey]
    assert ctype == "image/webp" and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    with Image.open(io.BytesIO(data)) as im:
        assert im.size == (768, 768)
    thumb, tctype = storage.objects[tkey]
    assert tctype == "image/webp"
    with Image.open(io.BytesIO(thumb)) as im:
        assert im.format == "WEBP" and im.size == (256, 256)

    img = repo.images[(GEN, 0)]
    assert img["storage_key"] == ikey and img["thumb_key"] == tkey
    assert (img["width"], img["height"], img["seed"], img["position"]) == (768, 768, 42, 0)
    assert img["face_detected"] is True and isinstance(img["arcface_score"], float)

    g = repo.generations[GEN]
    assert (g["status"], g["stage"], g["progress"]) == ("succeeded", "done", 100)
    assert g["gpu_type"] == "RTX 4050 (local)" and g["cost_usd"] == 0
    assert g["cold_start_ms"] == 1234 and g["run_ms"] >= 0
    j = repo.jobs[JOB]
    assert j["status"] == "done" and j["result"]["storageKey"] == ikey and j["result"]["arcface"] == img["arcface_score"]
    # cold start is charged to the first job only
    assert runtime.cold_start_ms == 0


def test_progress_stages_in_order_and_monotonic(repo, runtime):
    repo.add(gen={"settings": {"steps": 10, "width": 768, "height": 768}})
    process_job(runtime, _claim(repo))
    stages = [s for s, _ in repo.progress]
    order = [s for s in policy.STAGES if s in stages]
    assert stages[0] == "starting_gpu"
    assert stages == sorted(stages, key=policy.STAGES.index)  # never goes back a stage
    assert order == ["starting_gpu", "loading_model", "generating", "scoring", "uploading"]
    values = [p for _, p in repo.progress]
    assert values == sorted(values) and max(values) <= 100
    assert ("generating", 90) in repo.progress  # last step -> 5 + 85


def test_request_built_from_columns_and_settings(repo, runtime, world):
    repo.add(gen={"seed": 7, "negative_prompt": "blurry",
                  "settings": {"steps": 2, "width": 832, "height": 768, "identityStrength": 1.2, "extra": "ignored"}})
    engine = fakes.FakeEngine(world)
    runtime.engine = engine
    process_job(runtime, _claim(repo))
    assert engine.calls[0]["seed"] == 7 and engine.calls[0]["size"] == (832, 768)
    assert repo.images[(GEN, 0)]["width"] == 832


# ------------------------------------------------------------------- failures
def test_final_failure_no_face(repo, storage, runtime):
    import imgutil

    storage.objects[f"u/{USER}/c/{CHAR}/photos/p1.png"] = (imgutil.uniform_png(512, 512), "image/png")
    repo.add()
    res = process_job(runtime, _claim(repo))
    assert res.status == "failed" and res.failure.code == "NO_FACE_IN_REFERENCE"
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("failed", "NO_FACE_IN_REFERENCE")
    assert "reference photo" in g["error_message"]
    assert repo.jobs[JOB]["status"] == "failed" and repo.jobs[JOB]["last_error"].startswith("NO_FACE_IN_REFERENCE/no_usable_face")
    assert not any(k.startswith(f"u/{USER}/c/{CHAR}/gen/") for k in storage.objects)


def test_validation_failure_is_final(repo, runtime):
    repo.add(gen={"settings": {"steps": 99}})
    res = process_job(runtime, _claim(repo))
    assert res.status == "failed" and res.failure.code == "VALIDATION_FAILED"
    assert repo.generations[GEN]["error_code"] == "VALIDATION_FAILED"


def test_retryable_oom_goes_back_to_waiting_with_backoff(repo, runtime, world):
    import torch

    runtime.engine = fakes.FakeEngine(world, fault=lambda: torch.OutOfMemoryError("boom"))
    repo.add()
    res = process_job(runtime, _claim(repo))
    assert res.status == "waiting" and res.failure.code == "GPU_OUT_OF_MEMORY" and res.retire is False
    j = repo.jobs[JOB]
    assert j["status"] == "waiting" and j["delay"] == timedelta(seconds=60)  # attempts=1 -> 30 * 2^1
    assert repo.generations[GEN]["status"] == "queued" and repo.generations[GEN].get("error_code") is None


def test_retryable_on_last_attempt_is_final(repo, runtime, world):
    runtime.engine = fakes.FakeEngine(
        world, fault=JobError(ErrorCode.TIMEOUT, "soft_deadline", "Generation stopped.", stage="generate")
    )
    repo.add(job={"attempts": 2, "max_attempts": 3})
    res = process_job(runtime, _claim(repo))  # this is attempt 3 of 3
    assert res.status == "failed"
    assert repo.generations[GEN]["error_code"] == "TIMEOUT" and repo.jobs[JOB]["status"] == "failed"


def test_cuda_error_retires_the_worker(repo, runtime, world):
    import torch

    runtime.engine = fakes.FakeEngine(world, fault=lambda: torch.AcceleratorError("illegal address"))
    repo.add()
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_RETIRED
    assert repo.generations[GEN]["error_code"] == "INTERNAL" and repo.jobs[JOB]["status"] == "failed"


def test_storage_download_failure_is_retryable(repo, storage, runtime):
    storage.fail_get = True
    repo.add()
    res = process_job(runtime, _claim(repo))
    assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR"
    assert repo.jobs[JOB]["delay"] == timedelta(seconds=60)


def test_upload_failure_is_retryable_and_writes_no_image_row(repo, storage, runtime):
    storage.fail_put = True
    repo.add()
    res = process_job(runtime, _claim(repo))
    assert res.status == "waiting" and res.failure.reason == "upload_failed"
    assert repo.images == {}


def test_missing_reference_photo_is_final(repo, runtime):
    repo.add(photo=False)
    res = process_job(runtime, _claim(repo))
    assert res.status == "failed" and res.failure.reason == "no_reference_photo"
    assert repo.generations[GEN]["error_code"] == "VALIDATION_FAILED"


def test_missing_generation_fails_job_only(repo, runtime):
    repo.add()
    del repo.generations[GEN]
    res = process_job(runtime, _claim(repo))
    assert res.status == "failed" and repo.jobs[JOB]["status"] == "failed"


def test_canceled_generation_is_skipped(repo, runtime):
    repo.add(gen={"status": "canceled"})
    res = process_job(runtime, _claim(repo))
    assert res.status == "skipped" and repo.jobs[JOB]["status"] == "done"
    assert repo.generations[GEN]["status"] == "canceled"


# ------------------------------------------------------------------- loop
def test_loop_once_with_empty_queue_returns_ok(repo, runtime):
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    assert repo.calls == ["claim"]


def test_loop_polls_while_idle_and_stops_on_flag(repo, runtime):
    stop = StopFlag()
    sleeps: list[float] = []

    def fake_sleep(s: float) -> None:
        sleeps.append(s)
        if len(repo.calls) >= 3:
            stop.requested = True

    assert run_loop(runtime, stop, poll_s=0.01, sleep=fake_sleep) == EXIT_OK
    assert repo.calls.count("claim") >= 3


def test_loop_ctrl_c_mid_job_releases_it(repo, runtime, world):
    runtime.engine = fakes.FakeEngine(world, fault=KeyboardInterrupt())
    repo.add()
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_INTERRUPTED
    j = repo.jobs[JOB]
    assert j["status"] == "waiting" and j["attempts"] == 0 and j["locked_by"] is None
    assert repo.generations[GEN]["status"] == "queued"


def test_loop_worker_bug_fails_job_instead_of_leaving_it_running(repo, runtime):
    repo.add()
    runtime.storage = None  # AttributeError inside process_job
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    assert repo.jobs[JOB]["status"] == "failed" and repo.generations[GEN]["error_code"] == "INTERNAL"


def test_loop_reconnects_after_db_error(repo, runtime):
    repo.fail_claim = ConnectionError("pooler dropped")
    fresh = FakeRepo()
    stop = StopFlag()

    def reconnect():
        stop.requested = True
        return fresh

    run_loop(runtime, stop, sleep=lambda s: None, reconnect=reconnect)
    assert runtime.repo is fresh


def test_stop_flag_second_signal_raises():
    stop = StopFlag()
    stop.handler(2, None)
    assert stop.requested
    with pytest.raises(KeyboardInterrupt):
        stop.handler(2, None)


# ------------------------------------------------------------------- policy
@pytest.mark.parametrize(("attempts", "seconds"), [(1, 60), (2, 120)])
def test_backoff(attempts, seconds):
    d = decide_retry(Failure("TIMEOUT", "soft_deadline", "x", True), attempts, 3)
    assert d.retry and d.delay == timedelta(seconds=seconds)


def test_no_retry_when_final_or_exhausted():
    assert not decide_retry(Failure("VALIDATION_FAILED", "invalid_request", "x", False), 1, 3).retry
    assert not decide_retry(Failure("TIMEOUT", "soft_deadline", "x", True), 3, 3).retry


def test_failure_from_core_error_dict_keeps_safe_message():
    err = JobError(ErrorCode.GPU_OUT_OF_MEMORY, "cuda_oom", "The GPU ran out of memory.", stage="generate").to_dict()
    f = Failure.from_outcome_error(err)
    assert (f.code, f.reason, f.retryable) == ("GPU_OUT_OF_MEMORY", "cuda_oom", True)
    assert f.last_error == "GPU_OUT_OF_MEMORY/cuda_oom: The GPU ran out of memory."


def test_key_layout():
    assert policy.image_key("u1", "c1", "g1") == "u/u1/c/c1/gen/g1/0.webp"
    assert policy.thumb_key("u1", "c1", "g1", 2) == "u/u1/c/c1/gen/g1/2-thumb.webp"


def test_build_request_maps_columns_to_camel_case():
    req = policy.build_request({
        "base_model": "sdxl", "face_method": "instantid", "prompt": "p", "negative_prompt": None, "num_images": 1,
        "seed": 5, "settings": {"steps": 20, "guidanceScale": 4.5, "width": 768, "height": 768,
                                "identityStrength": 0.8, "loraStrength": 0.9, "unknown": 1},
    })
    assert req == {"baseModel": "sdxl", "faceMethod": "instantid", "prompt": "p", "numImages": 1, "seed": 5,
                   "settings": {"steps": 20, "guidanceScale": 4.5, "width": 768, "height": 768,
                                "identityStrength": 0.8, "loraStrength": 0.9}}


def test_overall_progress_mapping():
    assert policy.overall_progress("starting_gpu") == 0
    assert policy.overall_progress("generating", 0) == 5
    assert policy.overall_progress("generating", 50) == 47
    assert policy.overall_progress("generating", 100) == 90
    assert policy.overall_progress("done") == 100
    with pytest.raises(ValueError):
        policy.overall_progress("nope")


def test_loop_job_canceled_while_running_is_left_alone(repo, runtime, world):
    repo.add()

    def cancel_during_generate():
        repo.jobs[JOB].update(status="failed", last_error="canceled by user")
        repo.generations[GEN].update(status="canceled")
        return RuntimeError("never raised")

    class CancelingEngine(fakes.FakeEngine):
        def generate(self, *a, **kw):
            cancel_during_generate()
            return super().generate(*a, **kw)

    runtime.engine = CancelingEngine(world)
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    assert repo.jobs[JOB]["status"] == "failed" and repo.jobs[JOB]["last_error"] == "canceled by user"
    assert repo.generations[GEN]["status"] == "canceled" and repo.images == {}
