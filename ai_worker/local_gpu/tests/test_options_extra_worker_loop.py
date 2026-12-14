"""(Adopted from the hostile test round, tester 3.) Hostile tester 3: the local worker's multi-image loop (_generate_images) with real process_job/run_job,
core fakes, the product's FakeRepo/FakeStorage. Citations are to FINAL-PLAN.md."""

from __future__ import annotations

import io

import pytest
from PIL import Image

import fakes
import conftest as lg
from clipcart_core.request import SEED_MAX
from clipcart_core.timing import SoftDeadline
from clipcart_local import policy, worker
from clipcart_local.policy import STAGES, image_progress, overall_progress
from clipcart_local.worker import EXIT_INTERRUPTED, EXIT_OK, Runtime, StopFlag, process_job, run_loop

GEN, JOB, USER, CHAR = lg.GEN, lg.JOB, lg.USER, lg.CHAR
PREFIX = f"u/{USER}/c/{CHAR}/gen/{GEN}"


def claim(repo):
    j = repo.claim()
    assert j is not None
    return j


def positions(repo, gid=GEN):
    return sorted(p for (g, p) in repo.images if g == gid)


class OnCall(fakes.FakeEngine):
    """Raise `exc()` (or return NaN) on the k-th (1-based) generate call."""

    def __init__(self, world, on_call, exc=None, nan=False):
        super().__init__(world)
        self.on_call, self.exc, self.nan_on = on_call, exc, nan

    def generate(self, *a, **kw):
        n = len(self.calls) + 1
        if n == self.on_call and self.exc is not None:
            self.calls.append({"seed": a[1], "raised": True, "faceMethod": a[0].face_method})
            raise self.exc()
        self.nan = self.nan_on and n == self.on_call
        return super().generate(*a, **kw)


@pytest.fixture
def spy(monkeypatch):
    """Record every run_job call the worker makes (kwargs + outcome)."""
    calls = []
    real = worker.run_job

    def wrapped(raw, ref, **kw):
        out = real(raw, ref, **kw)
        calls.append({"raw": raw, "kw": kw, "out": out})
        return out

    monkeypatch.setattr(worker, "run_job", wrapped)
    return calls


def preload(repo, storage, pos, seed=None, arcface=0.5):
    repo.images[(GEN, pos)] = {"position": pos, "seed": 42 + pos if seed is None else seed,
                               "storage_key": f"{PREFIX}/{pos}.webp", "thumb_key": f"{PREFIX}/{pos}-thumb.webp",
                               "width": 768, "height": 768, "face_detected": True, "arcface_score": arcface}
    storage.objects[f"{PREFIX}/{pos}.webp"] = (b"old", "image/webp")
    storage.objects[f"{PREFIX}/{pos}-thumb.webp"] = (b"old", "image/webp")


# ----------------------------------------------------------------------------- progress (rule 6)
def test_four_images_progress_slices_and_labels(repo, runtime):
    repo.add(gen={"num_images": 4})
    assert process_job(runtime, claim(repo)).status == "succeeded"
    prog = repo.progress
    vals = [p for _, p in prog]
    assert vals == sorted(vals) and all(0 <= v <= 100 for v in vals)
    idx = [STAGES.index(s) for s, _ in prog]
    assert idx == sorted(idx)
    # end of each non-last image's slice is reported as generating (25/50/75 of the bar's generating span)
    for frac in (25, 50, 75):
        assert ("generating", overall_progress("generating", frac)) in prog
    assert [s for s, _ in prog].count("scoring") == 1 and [s for s, _ in prog].count("uploading") == 1
    assert prog[-2:] == [("scoring", 92), ("uploading", 95)]
    g = repo.generations[GEN]
    assert (g["stage"], g["progress"]) == ("done", 100)


def test_resume_progress_starts_in_the_resumed_slice(repo, storage, runtime):
    # Section 1 policy.py: k = images already made. With 2 of 4 saved, image 2 owns [50, 75].
    repo.add(gen={"num_images": 4})
    preload(repo, storage, 0)
    preload(repo, storage, 1)
    process_job(runtime, claim(repo))
    gen_vals = [p for s, p in repo.progress if s == "generating"]
    assert gen_vals and min(gen_vals) >= overall_progress("generating", 50)


@pytest.mark.parametrize("n", [1, 2, 3, 4])
def test_image_progress_passes_other_stages_through(n):
    for k in range(n):
        for st in ("starting_gpu", "loading_model", "queued", "done"):
            assert image_progress(st, 0, k, n) == (st, 0)


def test_image_progress_bounded_for_hostile_inputs():
    for args in [("generating", 250, 0, 2), ("generating", -50, 1, 2), ("generating", 100, 9, 4),
                 ("scoring", 0, 7, 3), ("uploading", 0, -1, 2)]:
        s, p = image_progress(*args)
        assert s in STAGES and 0 <= overall_progress(s, p) <= 100


# ----------------------------------------------------------------------------- loop bookkeeping (section 3)
def test_cold_start_first_image_only_and_index_passed(repo, runtime, spy):
    repo.add(gen={"num_images": 3})
    process_job(runtime, claim(repo))
    assert [c["kw"]["cold_start_ms"] for c in spy] == [1234, 0, 0]
    assert [c["kw"]["image_index"] for c in spy] == [0, 1, 2]
    assert all(c["raw"]["numImages"] == 3 and c["raw"]["seed"] == 42 for c in spy)
    g = repo.generations[GEN]
    assert g["cold_start_ms"] == 1234
    assert g["run_ms"] == sum(c["out"]["result"]["timings"]["runMs"] for c in spy)


def test_resume_run_ms_counts_only_this_attempt(repo, storage, runtime, spy):
    repo.add(gen={"num_images": 3})
    preload(repo, storage, 0)
    process_job(runtime, claim(repo))
    assert [c["kw"]["image_index"] for c in spy] == [1, 2]
    assert repo.generations[GEN]["run_ms"] == sum(c["out"]["result"]["timings"]["runMs"] for c in spy)
    assert repo.heartbeats == 2


def test_noncontiguous_resume(repo, storage, runtime, world):
    repo.add(gen={"num_images": 4})
    preload(repo, storage, 0)
    preload(repo, storage, 2)
    eng = fakes.FakeEngine(world)
    runtime.engine = eng
    assert process_job(runtime, claim(repo)).status == "succeeded"
    assert [c["seed"] for c in eng.calls] == [43, 45]
    r = repo.jobs[JOB]["result"]
    assert [i["position"] for i in r["images"]] == [0, 1, 2, 3]
    assert [i["seed"] for i in r["images"]] == [42, 43, 44, 45]
    assert storage.objects[f"{PREFIX}/2.webp"][0] == b"old"


def test_resume_without_position_0_then_final_failure_is_partial_with_lowest_saved(repo, storage, runtime, world):
    # Rule 5: a final failure with >= 1 saved image -> succeeded + error. Top-level = lowest-position image.
    repo.add(gen={"num_images": 3})
    preload(repo, storage, 1, arcface=0.33)
    runtime.engine = OnCall(world, on_call=1, nan=True)  # image 0 -> INTERNAL/non_finite_output
    res = process_job(runtime, claim(repo))
    assert res.status == "succeeded"
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("succeeded", "INTERNAL")
    assert g["error_message"].startswith("Made 1 of 3 images.")
    r = repo.jobs[JOB]["result"]
    assert r["storageKey"] == f"{PREFIX}/1.webp" and r["seed"] == 43 and r["arcface"] == 0.33
    assert r["failed"] == {"position": 0, "code": "INTERNAL", "reason": "non_finite_output"}
    assert len(runtime.engine.calls) == 1  # stopped at the first failure; image 2 never ran


def test_all_saved_is_a_success_with_no_gpu_work(repo, storage, runtime, world):
    repo.add(gen={"num_images": 3})
    for p in range(3):
        preload(repo, storage, p)
    eng = fakes.FakeEngine(world)
    runtime.engine = eng
    assert process_job(runtime, claim(repo)).status == "succeeded"
    g = repo.generations[GEN]
    assert eng.calls == [] and repo.heartbeats == 0
    assert (g["status"], g["error_code"], g["run_ms"], g["progress"]) == ("succeeded", None, 0, 100)
    assert len(repo.jobs[JOB]["result"]["images"]) == 3


def test_no_face_output_is_not_a_failure(repo, runtime):
    repo.add(gen={"num_images": 2, "prompt": "a landscape with no people"})
    assert process_job(runtime, claim(repo)).status == "succeeded"
    g = repo.generations[GEN]
    assert g["error_code"] is None
    assert [(repo.images[(GEN, i)]["face_detected"], repo.images[(GEN, i)]["arcface_score"]) for i in range(2)] == [
        (False, None), (False, None)]
    r = repo.jobs[JOB]["result"]
    assert r["faceDetected"] is False and r["arcface"] is None
    assert all(i["arcface"] is None and i["faceDetected"] is False for i in r["images"])


def test_job_result_shape(repo, runtime):
    repo.add(gen={"num_images": 2})
    process_job(runtime, claim(repo))
    r = repo.jobs[JOB]["result"]
    assert set(r) == {"generationId", "storageKey", "thumbKey", "seed", "faceDetected", "arcface", "runMs",
                      "stagesMs", "warnings", "diagnostics", "images", "failed"}
    for img in r["images"]:
        assert set(img) == {"position", "seed", "storageKey", "thumbKey", "faceDetected", "arcface"}
    assert r["generationId"] == GEN and r["failed"] is None


def test_uploaded_objects_and_rows(repo, storage, runtime):
    repo.add(gen={"num_images": 2})
    process_job(runtime, claim(repo))
    for i in range(2):
        data, ctype = storage.objects[f"{PREFIX}/{i}.webp"]
        tdata, tctype = storage.objects[f"{PREFIX}/{i}-thumb.webp"]
        assert ctype == tctype == "image/webp"
        assert max(Image.open(io.BytesIO(tdata)).size) <= policy.THUMB_SIDE
        assert Image.open(io.BytesIO(data)).size == (768, 768)
        row = repo.images[(GEN, i)]
        assert (row["width"], row["height"], row["storage_key"], row["thumb_key"]) == (
            768, 768, f"{PREFIX}/{i}.webp", f"{PREFIX}/{i}-thumb.webp")


# ----------------------------------------------------------------------------- failures (rule 5)
def test_thumb_upload_failure_saves_no_row_for_that_image(repo, storage, runtime):
    repo.add(gen={"num_images": 3})
    storage.fail_put_suffix = "/1-thumb.webp"
    res = process_job(runtime, claim(repo))
    assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR"
    assert positions(repo) == [0]
    assert repo.generations[GEN]["status"] == "queued"


def test_storage_failure_on_last_attempt_is_partial(repo, storage, runtime):
    repo.add(gen={"num_images": 3})
    repo.jobs[JOB].update(attempts=2, max_attempts=3)
    storage.fail_put_suffix = "/2.webp"
    res = process_job(runtime, claim(repo))
    assert res.status == "succeeded"
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("succeeded", "STORAGE_ERROR")
    assert g["error_message"].startswith("Made 2 of 3 images. ")
    j = repo.jobs[JOB]
    assert j["status"] == "done"
    assert j["result"]["failed"] == {"position": 2, "code": "STORAGE_ERROR", "reason": "upload_failed"}
    assert j["last_error"].startswith("STORAGE_ERROR/upload_failed: Made 2 of 3 images.")
    assert positions(repo) == [0, 1]


def test_storage_failure_on_image_0_last_attempt_fails_like_today(repo, storage, runtime):
    repo.add(gen={"num_images": 3})
    repo.jobs[JOB].update(attempts=2, max_attempts=3)
    storage.fail_put_suffix = "/0.webp"
    res = process_job(runtime, claim(repo))
    assert res.status == "failed"
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("failed", "STORAGE_ERROR")
    assert not g["error_message"].startswith("Made ")
    assert positions(repo) == [] and repo.jobs[JOB]["status"] == "failed"


def test_soft_deadline_mid_loop_is_retried_and_keeps_rows(repo, runtime, world):
    repo.add(gen={"num_images": 3})
    runtime.engine = OnCall(world, on_call=2, exc=lambda: SoftDeadline("late"))
    res = process_job(runtime, claim(repo))
    assert res.status == "waiting" and res.failure.code == "TIMEOUT" and res.retire is False
    assert positions(repo) == [0] and runtime.stats["retried"] == 1


def test_oom_partial_on_last_attempt_does_not_retire(repo, runtime, world):
    # Section 3: retire only when the reason is cuda_error (OOM's catalogue retire flag is ignored here).
    import torch

    repo.add(gen={"num_images": 2})
    repo.jobs[JOB].update(attempts=2, max_attempts=3)
    runtime.engine = OnCall(world, on_call=2, exc=lambda: torch.OutOfMemoryError("x"))
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("succeeded", "GPU_OUT_OF_MEMORY")
    assert g["error_message"].startswith("Made 1 of 2 images.")
    assert runtime.stats["succeeded"] == 1 and runtime.stats["failed"] == 0


def test_missing_seed_makes_image_0_then_final_imageindex_partial(repo, runtime):
    # Section 1 job.py: image_index > 0 with no seed -> VALIDATION_FAILED/invalid_request, final, not retired.
    repo.add(gen={"num_images": 2, "seed": None})
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("succeeded", "VALIDATION_FAILED")
    assert g["error_message"].startswith("Made 1 of 2 images.")
    assert positions(repo) == [0] and repo.jobs[JOB]["status"] == "done"


def test_seed_span_violation_fails_before_any_image(repo, storage, runtime, world):
    repo.add(gen={"num_images": 3, "seed": SEED_MAX - 1})
    eng = fakes.FakeEngine(world)
    runtime.engine = eng
    res = process_job(runtime, claim(repo))
    assert res.status == "failed" and eng.calls == []
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"]) == ("failed", "VALIDATION_FAILED")
    assert positions(repo) == [] and not any(k.startswith(PREFIX) for k in storage.objects)
    assert repo.jobs[JOB]["status"] == "failed"


# ----------------------------------------------------------------------------- interrupts and lost locks
def test_ctrl_c_mid_loop_releases_and_next_attempt_resumes(repo, runtime, world):
    # Section 3: Ctrl-C twice mid-loop calls release(); saved rows stay; the next attempt resumes.
    repo.add(gen={"num_images": 3})
    runtime.engine = OnCall(world, on_call=2, exc=KeyboardInterrupt)
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_INTERRUPTED
    j = repo.jobs[JOB]
    assert (j["status"], j["attempts"], j["locked_by"]) == ("waiting", 0, None)
    assert repo.generations[GEN]["status"] == "queued" and positions(repo) == [0]
    eng = fakes.FakeEngine(world)
    runtime.engine = eng
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    assert [c["seed"] for c in eng.calls] == [43, 44]
    assert positions(repo) == [0, 1, 2] and repo.generations[GEN]["status"] == "succeeded"


def test_cancel_during_image_0_writes_nothing(repo, runtime, world):
    repo.add(gen={"num_images": 3})

    class Cancel(fakes.FakeEngine):
        def generate(self, *a, **kw):
            repo.jobs[JOB].update(status="failed")
            repo.generations[GEN].update(status="canceled")
            return super().generate(*a, **kw)

    eng = Cancel(world)
    runtime.engine = eng
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    assert positions(repo) == [] and len(eng.calls) == 1
    assert repo.generations[GEN]["status"] == "canceled" and repo.jobs[JOB]["status"] == "failed"


def test_lock_lost_after_last_save_leaves_generation_untouched(repo, runtime):
    repo.add(gen={"num_images": 2})
    real_save = repo.save_image

    def save_then_cancel(job, gid, image):
        real_save(job, gid, image)
        if image["position"] == 1:
            repo.jobs[JOB].update(status="failed")
            repo.generations[GEN].update(status="canceled")

    repo.save_image = save_then_cancel
    assert run_loop(runtime, StopFlag(), once=True) == EXIT_OK
    assert repo.generations[GEN]["status"] == "canceled" and repo.jobs[JOB]["status"] == "failed"
    assert runtime.cold_start_ms == 1234  # not a success, so the cold start is not consumed


def test_progress_write_errors_never_fail_a_multi_image_job(repo, runtime):
    def broken(*a, **k):
        raise RuntimeError("db hiccup")

    repo.write_progress = broken
    repo.add(gen={"num_images": 3})
    assert process_job(runtime, claim(repo)).status == "succeeded"
    assert positions(repo) == [0, 1, 2] and repo.generations[GEN]["status"] == "succeeded"


# ----------------------------------------------------------------------------- kill switch (rule 7 risk table / section 3)
def test_kill_switch_in_run_loop_fails_then_next_job_runs(repo, storage, world):
    eng = fakes.FakeEngine(world)
    rt = Runtime(repo=repo, storage=storage, engine=eng, faces=fakes.FakeFaceAnalyzer(world), progress_interval=0.0,
                 disabled_face_methods=frozenset({"prompt_only"}))
    repo.add(gen={"num_images": 4, "face_method": "prompt_only"})
    repo.add(job={"id": "job-2", "payload": {"generationId": "gen-2"}}, gen={"id": "gen-2", "num_images": 2})
    assert run_loop(rt, StopFlag(), max_jobs=2) == EXIT_OK
    g1, g2 = repo.generations[GEN], repo.generations["gen-2"]
    assert (g1["status"], g1["error_code"]) == ("failed", "VALIDATION_FAILED")
    assert g1["error_message"] == "Prompt only is switched off on this worker right now. Use InstantID."
    assert repo.jobs[JOB]["status"] == "failed" and rt.stats["retried"] == 0
    assert g2["status"] == "succeeded" and [c["faceMethod"] for c in eng.calls] == ["instantid", "instantid"]
    assert not any(k.startswith(PREFIX) for k in storage.objects)
    assert (g1["stage"], g1["progress"]) == ("starting_gpu", 0)  # never reached loading_model/generating


def test_kill_switch_beats_a_resume(repo, storage, world):
    # The switch runs before saved_images: no GPU work even when rows exist; generation fails as catalogued.
    eng = fakes.FakeEngine(world)
    rt = Runtime(repo=repo, storage=storage, engine=eng, faces=fakes.FakeFaceAnalyzer(world), progress_interval=0.0,
                 disabled_face_methods=frozenset({"prompt_only"}))
    repo.add(gen={"num_images": 3, "face_method": "prompt_only"})
    preload(repo, storage, 0)
    res = process_job(rt, claim(repo))
    assert res.status == "failed" and eng.calls == []
    assert repo.generations[GEN]["error_code"] == "VALIDATION_FAILED"


def test_env_list_parsing_tolerates_spaces(monkeypatch):
    monkeypatch.setenv("CLIPCART_DISABLED_FACE_METHODS", " prompt_only , ")
    assert worker.build_parser().parse_args([]).disabled_face_methods == ["prompt_only"]


def test_partial_stats_come_from_the_last_image_made(repo, runtime, world, spy):
    # Section 3: stagesMs and diagnostics come from the last image made.
    repo.add(gen={"num_images": 3})
    repo.jobs[JOB].update(attempts=3, max_attempts=3)
    runtime.engine = OnCall(world, on_call=3, nan=True)
    res = process_job(runtime, claim(repo))
    assert res.status == "succeeded" and res.failure.message.startswith("Made 2 of 3 images.")
    r = repo.jobs[JOB]["result"]
    made = [c["out"] for c in spy if c["out"]["status"] == "succeeded"]
    assert len(made) == 2
    assert r["stagesMs"] == made[-1]["result"]["timings"]["stagesMs"]
    assert r["diagnostics"] == made[-1]["result"]["diagnostics"] == {"engine": "fake"}
    assert r["runMs"] == repo.generations[GEN]["run_ms"] == sum(o["result"]["timings"]["runMs"] for o in made)


def test_throttled_writer_still_ends_done_100(repo, storage, world):
    # Real throttle (1 s) with a frozen clock: almost nothing is written mid-job, finish still lands at 100.
    rt = Runtime(repo=repo, storage=storage, engine=fakes.FakeEngine(world), faces=fakes.FakeFaceAnalyzer(world),
                 progress_interval=1.0, clock=lambda: 0.0)
    repo.add(gen={"num_images": 4})
    assert process_job(rt, claim(repo)).status == "succeeded"
    assert repo.progress == [("starting_gpu", 0)]
    g = repo.generations[GEN]
    assert (g["stage"], g["progress"]) == ("done", 100)
