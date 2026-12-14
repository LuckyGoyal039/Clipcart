"""(Adopted from the hostile test round, tester 1.) Hostile tester 1 - worker side of the generation-options contract (fakes only, no GPU).

Plan refs: FINAL-PLAN section 0 rules 4-6, section 1 policy.py / worker.py, section 3 (jobResult shape),
section 7 (kill switch). Contract: openapi CreateGenerationRequest.seed ("int64 in the worker").
"""

from __future__ import annotations

import pytest

import fakes
from conftest import CHAR, GEN, JOB, USER
from clipcart_core.errors import ErrorCode, reason_spec
from clipcart_core.request import SEED_MAX
from clipcart_local import policy
from clipcart_local.policy import STAGES, Failure, image_progress, overall_progress
from clipcart_local.worker import Runtime, build_parser, process_job

PREFIX = f"u/{USER}/c/{CHAR}/gen/{GEN}"
JS_MAX = 2**53 - 1


def _rt(repo, storage, world, engine=None, **kw):
    return Runtime(repo=repo, storage=storage, engine=engine or fakes.FakeEngine(world),
                   faces=fakes.FakeFaceAnalyzer(world), cold_start_ms=0, progress_interval=0.0, **kw)


def _run(repo, storage, world, gen, engine=None, **kw):
    repo.add(gen=gen)
    eng = engine or fakes.FakeEngine(world)
    rt = _rt(repo, storage, world, eng, **kw)
    job = repo.claim()
    assert job is not None
    return process_job(rt, job), eng


# ------------------------------------------------------------------ build_request
def test_build_request_carries_the_options():
    g = {"base_model": "sdxl", "face_method": "prompt_only", "prompt": "p", "num_images": 3, "seed": 7,
         "settings": {"steps": 2, "width": 768, "height": 768, "junk": 1}, "negative_prompt": None}
    r = policy.build_request(g)
    assert (r["faceMethod"], r["numImages"], r["seed"]) == ("prompt_only", 3, 7)
    assert "junk" not in r["settings"] and "negativePrompt" not in r


def test_build_request_missing_num_images_defaults_to_one():
    g = {"base_model": "sdxl", "face_method": "instantid", "prompt": "p", "seed": None, "settings": {}}
    assert policy.build_request(g)["numImages"] == 1


# ------------------------------------------------------------------ seed span in the worker (int64)
def test_worker_js_max_span_makes_four_images_with_exact_seeds(repo, storage, world):
    res, eng = _run(repo, storage, world, {"num_images": 4, "seed": JS_MAX - 3})
    assert res.status == "succeeded"
    assert [c["seed"] for c in eng.calls] == [JS_MAX - 3, JS_MAX - 2, JS_MAX - 1, JS_MAX]
    assert [repo.images[(GEN, i)]["seed"] for i in range(4)] == [JS_MAX - 3 + i for i in range(4)]


def test_worker_int64_span_overflow_is_a_final_validation_failure(repo, storage, world):
    res, eng = _run(repo, storage, world, {"num_images": 2, "seed": SEED_MAX})
    assert eng.calls == []
    g = repo.generations[GEN]
    assert g["status"] == "failed" and g["error_code"] == "VALIDATION_FAILED"
    assert repo.jobs[JOB]["status"] == "failed"  # not retried
    assert repo.images == {}


def test_worker_int64_max_with_one_image_is_fine(repo, storage, world):
    res, eng = _run(repo, storage, world, {"num_images": 1, "seed": SEED_MAX})
    assert res.status == "succeeded" and [c["seed"] for c in eng.calls] == [SEED_MAX]


# ------------------------------------------------------------------ jobResult shape (section 3)
def test_job_result_shape_for_four_prompt_only_images(repo, storage, world):
    res, eng = _run(repo, storage, world, {"num_images": 4, "seed": 100, "face_method": "prompt_only"})
    assert res.status == "succeeded"
    assert [c.get("faceMethod") for c in eng.calls] == ["prompt_only"] * 4
    r = repo.jobs[JOB]["result"]
    for k in ("generationId", "storageKey", "thumbKey", "seed", "faceDetected", "arcface", "runMs", "stagesMs",
              "warnings", "images", "failed"):
        assert k in r, k
    assert r["failed"] is None and r["seed"] == 100 and r["storageKey"] == f"{PREFIX}/0.webp"
    assert [i["position"] for i in r["images"]] == [0, 1, 2, 3]
    assert [set(i) >= {"position", "seed", "storageKey", "thumbKey", "faceDetected", "arcface"} for i in r["images"]] == [True] * 4

    def keys(v):
        if isinstance(v, dict):
            for k, x in v.items():
                yield k
                yield from keys(x)
        elif isinstance(v, list):
            for x in v:
                yield from keys(x)

    assert [k for k in keys(r) if "_" in k] == []
    g = repo.generations[GEN]
    assert (g["status"], g["error_code"], g["error_message"]) == ("succeeded", None, None)


def test_partial_on_last_attempt_sets_made_k_of_n(repo, storage, world):
    class OomOnSecond(fakes.FakeEngine):
        def generate(self, *a, **kw):
            if len(self.calls) == 1:
                self.calls.append({"seed": a[1]})
                import torch  # noqa: F401  - core classifies by torch type

                raise torch.OutOfMemoryError("x")
            return super().generate(*a, **kw)

    pytest.importorskip("torch")
    repo.add(gen={"num_images": 3, "seed": 9}, job={"attempts": 2, "max_attempts": 3})
    rt = _rt(repo, storage, world, OomOnSecond(world))
    process_job(rt, repo.claim())
    g = repo.generations[GEN]
    assert g["status"] == "succeeded" and g["error_code"] == "GPU_OUT_OF_MEMORY"
    assert g["error_message"].startswith("Made 1 of 3 images.")
    r = repo.jobs[JOB]["result"]
    assert r["failed"]["position"] == 1 and len(r["images"]) == 1


# ------------------------------------------------------------------ kill switch
def test_kill_switch_message_and_pair(repo, storage, world):
    res, eng = _run(repo, storage, world, {"num_images": 4, "face_method": "prompt_only"},
                    disabled_face_methods=frozenset({"prompt_only"}))
    assert eng.calls == []
    g = repo.generations[GEN]
    assert g["status"] == "failed" and g["error_code"] == "VALIDATION_FAILED"
    assert g["error_message"] == "Prompt only is switched off on this worker right now. Use InstantID."
    assert repo.jobs[JOB]["status"] == "failed"
    assert reason_spec(ErrorCode.VALIDATION_FAILED, "invalid_request") is not None


def test_kill_switch_does_not_touch_instantid(repo, storage, world):
    res, eng = _run(repo, storage, world, {"num_images": 2, "face_method": "instantid"},
                    disabled_face_methods=frozenset({"prompt_only"}))
    assert res.status == "succeeded" and len(eng.calls) == 2


def test_kill_switch_env_comma_list_with_spaces(monkeypatch):
    monkeypatch.setenv("CLIPCART_DISABLED_FACE_METHODS", " prompt_only , ")
    assert build_parser().parse_args([]).disabled_face_methods == ["prompt_only"]
    monkeypatch.delenv("CLIPCART_DISABLED_FACE_METHODS")
    assert build_parser().parse_args([]).disabled_face_methods == []


def test_kill_switch_flag_rejects_unknown_method(monkeypatch):
    monkeypatch.delenv("CLIPCART_DISABLED_FACE_METHODS", raising=False)
    with pytest.raises(SystemExit):
        build_parser().parse_args(["--disable-face-method", "lora"])


# ------------------------------------------------------------------ policy units
@pytest.mark.parametrize("n", [1, 2, 3, 4])
def test_image_progress_clamps_and_stays_in_range(n):
    for k in range(n):
        for p in (-50, 0, 37, 100, 250):
            s, v = image_progress("generating", p, k, n)
            assert s == "generating" and 0 <= overall_progress(s, v) <= 100
        lo = overall_progress(*image_progress("generating", 0, k, n))
        hi = overall_progress(*image_progress("generating", 100, k, n))
        assert lo <= hi


@pytest.mark.parametrize("n", [2, 3, 4])
def test_non_last_images_never_report_scoring_or_uploading(n):
    for k in range(n - 1):
        for st in ("scoring", "uploading"):
            assert image_progress(st, 0, k, n)[0] == "generating"
    assert image_progress("scoring", 0, n - 1, n) == ("scoring", 0)
    assert image_progress("uploading", 0, n - 1, n) == ("uploading", 0)


def test_partial_failure_is_final_and_capped():
    f = policy.partial_failure(Failure("STORAGE_ERROR", "upload_failed", "x" * 1000, True), 3, 4)
    assert f.retryable is False and f.message.startswith("Made 3 of 4 images. ") and len(f.message) == 500
    assert (f.code, f.reason) == ("STORAGE_ERROR", "upload_failed")


def test_stage_labels_exist():
    assert set(STAGES) == {"queued", "starting_gpu", "loading_model", "generating", "scoring", "uploading", "done"}
