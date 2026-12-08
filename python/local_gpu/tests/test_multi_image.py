"""Multi-image generations with fakes: the per-image loop, resume, partial results, progress slices
and the per-method kill switch. Real process_job + run_job, core fakes, FakeRepo, FakeStorage."""

from __future__ import annotations

import pytest

import fakes
from conftest import CHAR, GEN, JOB, USER, FakeRepo
from clipcart_core.errors import ErrorCode, reason_spec
from clipcart_local import policy
from clipcart_local.policy import STAGES, Failure, image_progress, overall_progress
from clipcart_local.progress import ProgressWriter
from clipcart_local.worker import EXIT_OK, EXIT_RETIRED, Runtime, StopFlag, build_parser, process_job, run_loop

PREFIX = f"u/{USER}/c/{CHAR}/gen/{GEN}"


def _claim(repo: FakeRepo) -> dict:
    job = repo.claim()
    assert job is not None
    return job


def _add(repo: FakeRepo, n: int = 3, **gen) -> None:
    repo.add(gen={"num_images": n, **gen})


class FaultOnCall(fakes.FakeEngine):
    """Raises `exc` (or returns a NaN image) on the k-th generate call (1-based); other calls are normal."""

    def __init__(self, world, on_call: int, exc=None, nan: bool = False):
        super().__init__(world)
        self.on_call = on_call
        self.exc = exc
        self.nan_on_call = nan

    def generate(self, *a, **kw):
        n = len(self.calls) + 1
        if n == self.on_call and self.exc is not None:
            self.calls.append({"seed": a[1], "raised": True})
            raise self.exc() if callable(self.exc) else self.exc
        self.nan = self.nan_on_call and n == self.on_call
        return super().generate(*a, **kw)


def _seeds(engine) -> list[int]:
    return [c["seed"] for c in engine.calls]


def _gen_keys(storage) -> set[str]:
    return {k for k in storage.objects if k.startswith(PREFIX)}


# ------------------------------------------------------------------- policy units
def _stream(n: int, steps: int = 4) -> list[tuple[str, int]]:
    """What the worker feeds ProgressWriter for a whole n-image job (run_job's own stage stream)."""
    out: list[tuple[str, int]] = [("starting_gpu", 0), ("loading_model", 0)]
    for k in range(n):
        out.append(image_progress("generating", 0, k, n))
        for d in range(1, steps + 1):
            out.append(image_progress("generating", int(100 * d / steps), k, n))
        out.append(image_progress("scoring", 0, k, n))
        out.append(image_progress("uploading", 0, k, n))
    return out


@pytest.mark.parametrize("n", [1, 2, 3, 4])
def test_progress_never_goes_back_in_value_or_stage(n):
    mapped = [(s, overall_progress(s, p)) for s, p in _stream(n)]
    values = [v for _, v in mapped]
    assert values == sorted(values) and all(0 <= v <= 100 for v in values)
    idx = [STAGES.index(s) for s, _ in mapped]
    assert idx == sorted(idx)
    assert mapped[-2:] == [("scoring", 92), ("uploading", 95)]  # only the last image reports these
    assert ("generating", 90) in mapped


def test_single_image_mapping_is_unchanged():
    assert [overall_progress(*image_progress(s, p, 0, 1)) for s, p in
            [("generating", 0), ("generating", 50), ("generating", 100), ("scoring", 0), ("uploading", 0)]] == [
        5, 47, 90, 92, 95]
    assert image_progress("loading_model", 0, 0, 1) == ("loading_model", 0)


def test_image_slices():
    assert image_progress("generating", 0, 1, 4) == ("generating", 25)
    assert image_progress("generating", 100, 1, 4) == ("generating", 50)
    assert image_progress("scoring", 0, 1, 4) == ("generating", 50)
    assert image_progress("uploading", 0, 2, 3) == ("uploading", 0)
    assert image_progress("generating", 50, 2, 3) == ("generating", 83)


def test_partial_failure_message():
    f = Failure("GPU_OUT_OF_MEMORY", "cuda_oom", "The GPU ran out of memory.", True)
    p = policy.partial_failure(f, 1, 3)
    assert (p.code, p.reason, p.retryable) == ("GPU_OUT_OF_MEMORY", "cuda_oom", False)
    assert p.message == "Made 1 of 3 images. The GPU ran out of memory."
    assert len(policy.partial_failure(Failure("X", "y", "m" * 600, True), 2, 4).message) == 500


def test_method_disabled_failure_is_catalogued():
    f = policy.method_disabled_failure("prompt_only")
    assert (f.code, f.reason, f.retryable) == ("VALIDATION_FAILED", "invalid_request", False)
    assert f.message.startswith("Prompt only is switched off")
    assert reason_spec(ErrorCode(f.code), f.reason) is not None


# ------------------------------------------------------------------- success
def test_three_images_succeed(repo, storage, runtime, world):
    _add(repo, 3)
    engine = fakes.FakeEngine(world)
    runtime.engine = engine
    res = process_job(runtime, _claim(repo))
    assert res.status == "succeeded" and res.failure is None

    assert _seeds(engine) == [42, 43, 44]
    assert sorted(p for (g, p) in repo.images) == [0, 1, 2]
    assert [repo.images[(GEN, i)]["seed"] for i in range(3)] == [42, 43, 44]
    assert _gen_keys(storage) == {f"{PREFIX}/{i}.webp" for i in range(3)} | {f"{PREFIX}/{i}-thumb.webp" for i in range(3)}
    assert repo.heartbeats == 3

    g = repo.generations[GEN]
    assert (g["status"], g["stage"], g["progress"], g["error_code"]) == ("succeeded", "done", 100, None)
    assert g["cold_start_ms"] == 1234 and runtime.cold_start_ms == 0
    r = repo.jobs[JOB]["result"]
    assert repo.jobs[JOB]["status"] == "done"
    assert r["storageKey"] == f"{PREFIX}/0.webp" and r["thumbKey"] == f"{PREFIX}/0-thumb.webp" and r["seed"] == 42
    assert [i["position"] for i in r["images"]] == [0, 1, 2] and r["failed"] is None
    assert [i["seed"] for i in r["images"]] == [42, 43, 44]
    assert r["arcface"] == repo.images[(GEN, 0)]["arcface_score"]

    stages = [s for s, _ in repo.progress]
    assert stages[0] == "starting_gpu"
    assert [s for s in STAGES if s in stages] == ["starting_gpu", "loading_model", "generating", "scoring", "uploading"]
    assert [STAGES.index(s) for s in stages] == sorted(STAGES.index(s) for s in stages)
    values = [p for _, p in repo.progress]
    assert values == sorted(values)
    assert ("generating", 90) in repo.progress


def test_prompt_only_reaches_the_engine_for_every_image(repo, runtime, world):
    _add(repo, 2, face_method="prompt_only")
    engine = fakes.FakeEngine(world)
    runtime.engine = engine
    assert process_job(runtime, _claim(repo)).status == "succeeded"
    assert [c["faceMethod"] for c in engine.calls] == ["prompt_only", "prompt_only"]
    assert all(repo.images[(GEN, i)]["arcface_score"] is not None for i in range(2))


def test_build_request_passes_face_method_and_count():
    req = policy.build_request({"base_model": "sdxl", "face_method": "prompt_only", "prompt": "p", "num_images": 3,
                                "seed": 1, "settings": {}})
    assert (req["faceMethod"], req["numImages"]) == ("prompt_only", 3)


def test_images_are_saved_as_they_finish(repo, runtime, world):
    """Image 0's row exists while image 1 is being generated (the UI can show it)."""
    _add(repo, 2)
    seen: list[list[int]] = []

    class Spy(fakes.FakeEngine):
        def generate(self, *a, **kw):
            seen.append(sorted(p for (g, p) in repo.images))
            return super().generate(*a, **kw)

    runtime.engine = Spy(world)
    process_job(runtime, _claim(repo))
    assert seen == [[], [0]]


# ------------------------------------------------------------------- resume
def _preload_position_0(repo, storage):
    repo.images[(GEN, 0)] = {"position": 0, "seed": 42, "storage_key": f"{PREFIX}/0.webp",
                             "thumb_key": f"{PREFIX}/0-thumb.webp", "width": 768, "height": 768,
                             "face_detected": True, "arcface_score": 0.5}
    storage.objects[f"{PREFIX}/0.webp"] = (b"old", "image/webp")
    storage.objects[f"{PREFIX}/0-thumb.webp"] = (b"old", "image/webp")


def test_resume_makes_only_missing_positions(repo, storage, runtime, world):
    _add(repo, 3)
    _preload_position_0(repo, storage)
    engine = fakes.FakeEngine(world)
    runtime.engine = engine
    assert process_job(runtime, _claim(repo)).status == "succeeded"
    assert _seeds(engine) == [43, 44]
    r = repo.jobs[JOB]["result"]
    assert len(r["images"]) == 3 and r["storageKey"] == f"{PREFIX}/0.webp" and r["arcface"] == 0.5
    assert storage.objects[f"{PREFIX}/0.webp"][0] == b"old"  # not regenerated
    assert repo.heartbeats == 2


def test_resume_with_nothing_left_succeeds_without_gpu(repo, storage, runtime, world):
    _add(repo, 1)
    _preload_position_0(repo, storage)
    engine = fakes.FakeEngine(world)
    runtime.engine = engine
    assert process_job(runtime, _claim(repo)).status == "succeeded"
    assert engine.calls == [] and repo.generations[GEN]["status"] == "succeeded"
    assert repo.generations[GEN]["run_ms"] == 0 and repo.jobs[JOB]["result"]["images"][0]["seed"] == 42


# ------------------------------------------------------------------- partial failure
def _oom():
    import torch

    return torch.OutOfMemoryError("boom")


def test_retryable_mid_loop_keeps_images_and_resumes(repo, runtime, world):
    _add(repo, 3)
    engine = FaultOnCall(world, on_call=2, exc=_oom)
    runtime.engine = engine
    res = process_job(runtime, _claim(repo))  # attempt 1 of 3
    assert res.status == "waiting" and res.failure.code == "GPU_OUT_OF_MEMORY"
    assert repo.jobs[JOB]["status"] == "waiting" and repo.generations[GEN]["status"] == "queued"
    assert sorted(p for (g, p) in repo.images) == [0]

    repo.jobs[JOB]["delay"] = None  # the backoff has passed
    engine2 = fakes.FakeEngine(world)
    runtime.engine = engine2
    assert process_job(runtime, _claim(repo)).status == "succeeded"
    assert _seeds(engine2) == [43, 44]
    assert sorted(p for (g, p) in repo.images) == [0, 1, 2]
    assert repo.generations[GEN]["error_code"] is None and len(repo.jobs[JOB]["result"]["images"]) == 3


def test_retryable_on_last_attempt_is_a_partial_success(repo, runtime, world):
    _add(repo, 3)
    repo.jobs[JOB].update(attempts=2, max_attempts=3)
    runtime.engine = FaultOnCall(world, on_call=2, exc=_oom)
    res = process_job(runtime, _claim(repo))  # attempt 3 of 3
    assert res.status == "succeeded" and res.failure.code == "GPU_OUT_OF_MEMORY"
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("succeeded", "GPU_OUT_OF_MEMORY")
    assert g["error_message"].startswith("Made 1 of 3 images.")
    j = repo.jobs[JOB]
    assert j["status"] == "done" and j["result"]["failed"] == {"position": 1, "code": "GPU_OUT_OF_MEMORY", "reason": "cuda_oom"}
    assert len(j["result"]["images"]) == 1 and runtime.cold_start_ms == 0


def test_final_failure_mid_loop_is_a_partial(repo, runtime, world):
    _add(repo, 3)
    runtime.engine = FaultOnCall(world, on_call=2, nan=True)  # INTERNAL/non_finite_output: final
    res = process_job(runtime, _claim(repo))
    assert res.status == "succeeded"
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("succeeded", "INTERNAL")
    assert g["error_message"].startswith("Made 1 of 3 images.")
    assert sorted(p for (gid, p) in repo.images) == [0] and repo.jobs[JOB]["status"] == "done"
    assert len(runtime.engine.calls) == 2  # stopped at the first failure


def test_final_failure_on_first_image_fails_like_before(repo, storage, runtime, world):
    _add(repo, 3)
    runtime.engine = FaultOnCall(world, on_call=1, nan=True)
    res = process_job(runtime, _claim(repo))
    assert res.status == "failed"
    assert repo.generations[GEN]["status"] == "failed" and repo.generations[GEN]["error_code"] == "INTERNAL"
    assert repo.images == {} and _gen_keys(storage) == set() and repo.jobs[JOB]["status"] == "failed"


def test_storage_failure_on_image_1_is_retryable(repo, storage, runtime, world):
    _add(repo, 3)
    storage.fail_put_suffix = "/1.webp"
    res = process_job(runtime, _claim(repo))
    assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR"
    assert sorted(p for (g, p) in repo.images) == [0]
    assert repo.jobs[JOB]["status"] == "waiting"


def test_lost_lock_in_save_image_stops_the_loop(repo, runtime, world):
    _add(repo, 3)

    class CancelDuringImage1(fakes.FakeEngine):
        def generate(self, *a, **kw):
            if len(self.calls) == 1:  # image 1: the user cancels (the web app fails the job)
                repo.jobs[JOB].update(status="failed", last_error="canceled by user")
                repo.generations[GEN].update(status="canceled")
            return super().generate(*a, **kw)

    engine = CancelDuringImage1(world)
    runtime.engine = engine
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    assert sorted(p for (g, p) in repo.images) == [0]  # no row 1
    assert len(engine.calls) == 2  # image 2 never started
    assert repo.jobs[JOB]["status"] == "failed" and repo.generations[GEN]["status"] == "canceled"


class SaveFailsOn(FakeRepo):
    """save_image raises a plain DB error (not LostLock) for one position."""

    def __init__(self, position: int) -> None:
        super().__init__()
        self.fail_position = position

    def save_image(self, job, gid, image) -> None:
        if image["position"] == self.fail_position:
            self._own(job)
            raise ConnectionError("server closed the connection unexpectedly")
        super().save_image(job, gid, image)


def test_db_error_saving_image_1_is_a_partial(storage, world):
    repo = SaveFailsOn(1)
    _add(repo, 3)
    engine = fakes.FakeEngine(world)
    rt = Runtime(repo=repo, storage=storage, engine=engine, faces=fakes.FakeFaceAnalyzer(world), progress_interval=0.0)
    assert run_loop(rt, StopFlag(), once=True) == EXIT_OK
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("succeeded", "INTERNAL")
    assert g["error_message"].startswith("Made 1 of 3 images.")
    assert sorted(p for (gid, p) in repo.images) == [0] and len(engine.calls) == 2  # stopped at image 1
    j = repo.jobs[JOB]
    assert j["status"] == "done" and j["result"]["failed"] == {"position": 1, "code": "INTERNAL", "reason": "unexpected_local"}


def test_db_error_saving_the_first_image_fails_like_before(storage, world):
    repo = SaveFailsOn(0)
    _add(repo, 3)
    rt = Runtime(repo=repo, storage=storage, engine=fakes.FakeEngine(world), faces=fakes.FakeFaceAnalyzer(world),
                 progress_interval=0.0)
    assert run_loop(rt, StopFlag(), once=True) == EXIT_OK
    assert repo.generations[GEN]["status"] == "failed" and repo.generations[GEN]["error_code"] == "INTERNAL"
    assert repo.images == {} and repo.jobs[JOB]["status"] == "failed"


def test_cuda_error_on_image_2_is_partial_and_retires(repo, runtime, world):
    import torch

    _add(repo, 3)
    runtime.engine = FaultOnCall(world, on_call=3, exc=lambda: torch.AcceleratorError("illegal address"))
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_RETIRED
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("succeeded", "INTERNAL")
    assert g["error_message"].startswith("Made 2 of 3 images.")
    assert sorted(p for (gid, p) in repo.images) == [0, 1]


def test_soft_deadline_is_per_image(repo, runtime, world):
    """Each image gets a fresh Deadline(rt.deadline_s)."""
    _add(repo, 2)
    deadlines = []

    class Spy(fakes.FakeEngine):
        def generate(self, req, seed, emb, kps, deadline, on_step=None):
            deadlines.append(deadline)
            return super().generate(req, seed, emb, kps, deadline, on_step)

    runtime.engine = Spy(world)
    process_job(runtime, _claim(repo))
    assert len(deadlines) == 2 and deadlines[0] is not deadlines[1]


# ------------------------------------------------------------------- kill switch
def test_disabled_method_fails_before_any_gpu_work(repo, storage, world):
    engine = fakes.FakeEngine(world)
    rt = Runtime(repo=repo, storage=storage, engine=engine, faces=fakes.FakeFaceAnalyzer(world),
                 progress_interval=0.0, disabled_face_methods=frozenset({"prompt_only"}))
    _add(repo, 2, face_method="prompt_only")
    res = process_job(rt, _claim(repo))
    assert res.status == "failed" and engine.calls == []
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("failed", "VALIDATION_FAILED")
    assert "switched off" in g["error_message"] and repo.jobs[JOB]["status"] == "failed"

    # The same runtime still runs InstantID.
    other = FakeRepo()
    other.add(gen={"num_images": 1})
    rt.repo = other
    assert process_job(rt, _claim(other)).status == "succeeded" and len(engine.calls) == 1


def test_disable_flag_reads_the_env(monkeypatch):
    monkeypatch.setenv("CLIPCART_DISABLED_FACE_METHODS", "prompt_only")
    assert build_parser().parse_args([]).disabled_face_methods == ["prompt_only"]
    monkeypatch.setenv("CLIPCART_DISABLED_FACE_METHODS", "")
    assert build_parser().parse_args([]).disabled_face_methods == []
    assert build_parser().parse_args(["--disable-face-method", "prompt_only"]).disabled_face_methods == ["prompt_only"]
    with pytest.raises(SystemExit):
        build_parser().parse_args(["--disable-face-method", "instantid"])
    monkeypatch.setenv("CLIPCART_DISABLED_FACE_METHODS", "bogus")
    with pytest.raises(SystemExit):
        build_parser()


def test_runtime_default_disables_nothing(repo, storage, world):
    rt = Runtime(repo=repo, storage=storage, engine=None, faces=None)
    assert rt.disabled_face_methods == frozenset()


# ------------------------------------------------------------------- progress writer integration
def test_progress_writer_sees_no_step_back_for_four_images():
    writes: list[tuple[str, int]] = []
    w = ProgressWriter(lambda s, p: writes.append((s, p)), min_interval=0.0)
    for s, p in _stream(4, steps=3):
        w.update(s, p)
    assert [STAGES.index(s) for s, _ in writes] == sorted(STAGES.index(s) for s, _ in writes)
    assert [p for _, p in writes] == sorted(p for _, p in writes)
