"""(Adopted from the hostile test round, tester 3.) Hostile tester 3: core validation (request.py) and run_job image_index / prompt_only (job.py).

Every assertion cites FINAL-PLAN.md (section 1 ai_worker/core table, section 2, section 4).
"""

from __future__ import annotations

import inspect
from pathlib import Path

import pytest
import yaml

import fakes
import imgutil
from clipcart_core import request as rq
from clipcart_core.errors import JobError
from clipcart_core.job import run_job
from clipcart_core.request import LIMITS, SEED_MAX, resolve_seed, validate_request
from clipcart_core.timing import Deadline

OPENAPI = Path(__file__).resolve().parents[3] / "docs" / "api" / "openapi.yaml"
BASE = {"prompt": "portrait photo in a park"}


def _err(raw) -> JobError:
    with pytest.raises(JobError) as ei:
        validate_request(raw)
    e = ei.value.to_dict()
    assert (e["code"], e["reason"]) == ("VALIDATION_FAILED", "invalid_request")
    return ei.value


def _paths(exc: JobError) -> list[str]:
    return [x["path"] for x in exc.to_dict()["errors"]]


# ------------------------------------------------------------------ numImages (plan 1: _num_images = _range(1,4))
@pytest.mark.parametrize("n", [1, 2, 3, 4])
def test_num_images_1_to_4_accepted(n):
    assert validate_request({**BASE, "numImages": n}).num_images == n


@pytest.mark.parametrize("n", [0, 5, -1, 100])
def test_num_images_out_of_range_message(n):
    e = _err({**BASE, "numImages": n}).to_dict()
    assert e["errors"] == [{"path": "numImages", "message": "Must be between 1 and 4"}]


@pytest.mark.parametrize("v", [True, 2.0, "2", None])
def test_num_images_strict_types_rejected_at_num_images(v):
    # Plan section 2: strict types stay; `numImages: true`, `2.0` and `"2"` rejected at numImages.
    assert _paths(_err({**BASE, "numImages": v})) == ["numImages"]


# ------------------------------------------------------------------ faceMethod
@pytest.mark.parametrize("m", ["prompt_only", "instantid"])
def test_face_method_available(m):
    assert validate_request({**BASE, "faceMethod": m}).face_method == m


@pytest.mark.parametrize("m", ["lora", "lora_instantid"])
def test_lora_methods_message(m):
    # Plan: the lora methods get "Available now: prompt_only, instantid".
    e = _err({**BASE, "faceMethod": m}).to_dict()
    assert e["errors"] == [{"path": "faceMethod", "message": "Available now: prompt_only, instantid"}]


@pytest.mark.parametrize("m", ["foo", "", "PROMPT_ONLY", " prompt_only", "prompt-only", 1, None])
def test_bogus_face_method_rejected_at_face_method(m):
    assert _paths(_err({**BASE, "faceMethod": m})) == ["faceMethod"]


def test_default_face_method_and_count_unchanged():
    r = validate_request(BASE)
    assert (r.face_method, r.num_images) == ("instantid", 1)


# ------------------------------------------------------------------ seed span (plan section 1 + 2)
@pytest.mark.parametrize(("seed", "n"), [(SEED_MAX, 1), (SEED_MAX - 3, 4), (SEED_MAX - 1, 2), (SEED_MAX - 2, 3), (0, 4)])
def test_seed_span_ok(seed, n):
    r = validate_request({**BASE, "seed": seed, "numImages": n})
    assert r.seed + r.num_images - 1 <= SEED_MAX


@pytest.mark.parametrize(("seed", "n"), [(SEED_MAX, 2), (SEED_MAX - 2, 4), (SEED_MAX, 4), (SEED_MAX - 1, 3)])
def test_seed_span_rejected_at_seed_with_exact_message(seed, n):
    exc = _err({**BASE, "seed": seed, "numImages": n})
    d = exc.to_dict()
    assert d["message"] == "1 field is invalid."
    assert d["errors"] == [{"path": "seed", "message": f"Must be at most {SEED_MAX - n + 1} when numImages is {n}"}]
    assert d["retryable"] is False


def test_seed_span_not_reported_when_model_is_invalid():
    # Plan section 2: the span check runs only after model_validate succeeds, so its path is always seed (never "").
    exc = _err({**BASE, "seed": SEED_MAX, "numImages": 2, "prompt": ""})
    assert _paths(exc) == ["prompt"]


def test_seed_above_max_is_a_field_error_not_a_span_error():
    exc = _err({**BASE, "seed": SEED_MAX + 1, "numImages": 1})
    assert _paths(exc) == ["seed"]
    assert "when numImages" not in exc.to_dict()["errors"][0]["message"]


def test_seed_none_with_four_images_is_valid():
    assert validate_request({**BASE, "numImages": 4}).seed is None


# ------------------------------------------------------------------ resolve_seed
def test_resolve_seed_random_leaves_room_for_span():
    for n in (1, 2, 3, 4):
        for _ in range(200):
            s = resolve_seed(None, n)
            assert 0 <= s and s + n - 1 < 2**53


@pytest.mark.parametrize("n", [1, 2, 3, 4])
def test_resolve_seed_bound_is_exact(monkeypatch, n):
    # Plan: resolve_seed draws below RANDOM_SEED_BOUND - (num_images - 1).
    seen = []
    monkeypatch.setattr(rq.secrets, "randbelow", lambda b: seen.append(b) or b - 1)
    s = resolve_seed(None, n)
    assert seen == [2**53 - (n - 1)]
    assert s + n - 1 == 2**53 - 1


def test_resolve_seed_fixed_is_identity():
    assert resolve_seed(7, 4) == 7 and resolve_seed(SEED_MAX, 1) == SEED_MAX and resolve_seed(0) == 0


def test_identity_strength_still_validated_with_prompt_only():
    # Plan rule 3: identityStrength is still validated and stored, but prompt_only ignores it.
    ok = validate_request({**BASE, "faceMethod": "prompt_only", "settings": {"identityStrength": 1.5}})
    assert ok.settings.identity_strength == 1.5
    assert _paths(_err({**BASE, "faceMethod": "prompt_only", "settings": {"identityStrength": 1.6}})) == [
        "settings.identityStrength"]


# ------------------------------------------------------------------ LIMITS / contract
def test_limits_renamed_allowed_and_no_m0allowed():
    for k, v in LIMITS.items():
        assert "m0Allowed" not in v, k
    assert LIMITS["faceMethod"]["allowed"] == ["prompt_only", "instantid"]
    assert LIMITS["numImages"]["allowed"] == [1, 2, 3, 4]
    assert LIMITS["baseModel"]["allowed"] == ["sdxl"]
    assert not any(m.startswith("lora") for m in LIMITS["faceMethod"]["allowed"])


def test_limits_match_openapi():
    spec = yaml.safe_load(OPENAPI.read_text(encoding="utf-8"))
    schemas = spec["components"]["schemas"]
    ni = schemas["CreateGenerationRequest"]["properties"]["numImages"]
    assert (ni["minimum"], ni["maximum"], ni["default"]) == (1, 4, 1)
    assert (LIMITS["numImages"]["minimum"], LIMITS["numImages"]["maximum"], LIMITS["numImages"]["default"]) == (1, 4, 1)
    fm_enum = schemas["FaceMethod"]["enum"]
    assert set(LIMITS["faceMethod"]["allowed"]) <= set(fm_enum)
    assert set(LIMITS["numImages"]["allowed"]) == set(range(ni["minimum"], ni["maximum"] + 1))


# ------------------------------------------------------------------ run_job
REQ = {"prompt": "portrait photo in a park", "seed": 42, "numImages": 4, "settings": {"steps": 2, "width": 768, "height": 768}}


def run(world, raw=None, ref=None, engine=None, faces=None, **kw):
    engine = engine if engine is not None else fakes.FakeEngine(world)
    faces = faces if faces is not None else fakes.FakeFaceAnalyzer(world)
    out = run_job(raw if raw is not None else REQ, ref if ref is not None else imgutil.face_png(512, 512, seed=3),
                  engine=engine, faces=faces, request_id="h3", cold_start_ms=0, gpu_type=None,
                  deadline=Deadline(270), **kw)
    return out, engine, faces


def test_image_index_is_keyword_only_default_zero():
    p = inspect.signature(run_job).parameters["image_index"]
    assert p.kind is inspect.Parameter.KEYWORD_ONLY and p.default == 0


def test_default_call_keys_are_todays_plus_position(world):
    out, _, _ = run(world, raw={**REQ, "numImages": 1})
    old = {"seed", "prompt", "negativePrompt", "baseModel", "faceMethod", "numImages", "settings", "faceDetected",
           "scores", "referenceFace", "outputFace", "image", "timings", "gpuType", "costUsd", "pipeline", "warnings",
           "diagnostics"}
    assert set(out["result"]) == old | {"position"}
    assert out["result"]["position"] == 0 and out["result"]["seed"] == 42


def test_seed_span_top_index_reaches_seed_max_exactly(world):
    out, engine, _ = run(world, raw={**REQ, "seed": SEED_MAX - 3}, image_index=3)
    assert out["status"] == "succeeded", out["error"]
    assert out["result"]["seed"] == SEED_MAX and engine.calls[0]["seed"] == SEED_MAX


@pytest.mark.parametrize(("raw", "idx"), [(REQ, 4), (REQ, -1), (REQ, 99), ({**REQ, "numImages": 1}, 1),
                                          ({k: v for k, v in REQ.items() if k != "seed"}, 3)])
def test_bad_image_index_is_final_validation_before_any_work(world, raw, idx):
    # Plan section 1 job.py: JobError(VALIDATION_FAILED, invalid_request) at path imageIndex, recorded final, no retire.
    out, engine, faces = run(world, raw=raw, image_index=idx)
    assert out["status"] == "failed" and out["retire"] is False
    e = out["error"]
    assert (e["code"], e["reason"], e["retryable"]) == ("VALIDATION_FAILED", "invalid_request", False)
    assert [x["path"] for x in e["errors"]] == ["imageIndex"]
    assert engine.calls == [] and faces.detect_calls == 0  # raised right after validate_request


def test_request_errors_win_over_image_index(world):
    out, _, _ = run(world, raw={**REQ, "numImages": 9}, image_index=7)
    assert [x["path"] for x in out["error"]["errors"]] == ["numImages"]


def test_resumed_image_is_identical_regardless_of_history(world):
    # Plan rule 4: seeds are fixed (seed + position), so a resumed image comes out the same.
    faces = fakes.FakeFaceAnalyzer(world)
    shared = fakes.FakeEngine(world)
    seq = [run(world, engine=shared, faces=faces, image_index=i)[0] for i in range(4)]
    fresh, _, _ = run(world, engine=fakes.FakeEngine(world), faces=fakes.FakeFaceAnalyzer(world), image_index=2)
    assert fresh["imageWebp"] == seq[2]["imageWebp"]
    assert fresh["result"]["image"]["sha256"] == seq[2]["result"]["image"]["sha256"]
    assert [r["result"]["position"] for r in seq] == [0, 1, 2, 3]


def test_prompt_only_runs_the_full_scoring_path(world):
    # Plan rule 3: every image is scored; prompt_only goes through prepare_reference ... score.
    raw = {**REQ, "faceMethod": "prompt_only", "settings": {**REQ["settings"], "identityStrength": 1.5}}
    out, engine, faces = run(world, raw=raw, image_index=1)
    assert out["status"] == "succeeded", out["error"]
    r = out["result"]
    assert r["faceMethod"] == "prompt_only" and r["position"] == 1 and r["seed"] == 43
    assert "arcface" in r["scores"] and r["referenceFace"]["faceCount"] >= 1
    assert {"referenceFace", "generate", "outputFace", "score"} <= set(r["timings"]["stagesMs"])
    assert r["settings"]["identityStrength"] == 1.5  # stored even though prompt_only ignores it
    assert [c["faceMethod"] for c in engine.calls] == ["prompt_only"]
    assert faces.detect_calls == 2  # reference + output


def test_prompt_only_no_face_reference_fails_before_generate(world):
    blank = imgutil.uniform_png(512, 512, 128)
    out, engine, _ = run(world, raw={**REQ, "faceMethod": "prompt_only"}, ref=blank, image_index=2)
    assert out["status"] == "failed" and out["error"]["code"] == "NO_FACE_IN_REFERENCE"
    assert engine.calls == []


def test_image_index_progress_stream_unchanged(world):
    # run_job still makes one image per call and reports its own generating -> scoring -> done stream.
    seen = []
    out, _, _ = run(world, image_index=3, on_stage=lambda s, p: seen.append((s, p)))
    assert out["status"] == "succeeded"
    assert seen[0] == ("generating", 0) and seen[-1] == ("done", 100)
    assert ("scoring", 0) in seen
    gen = [p for s, p in seen if s == "generating"]
    assert gen == sorted(gen) and gen[-1] == 100


def test_base_model_message_unchanged():
    # Plan section 1 request.py: `_base_model` and its message are unchanged.
    e = _err({**BASE, "baseModel": "sd15"}).to_dict()
    assert e["errors"] == [{"path": "baseModel", "message": "M0 supports sdxl only"}]


def test_span_error_with_prompt_only_and_four_images_is_still_seed():
    exc = _err({**BASE, "faceMethod": "prompt_only", "numImages": 4, "seed": SEED_MAX - 2})
    assert exc.to_dict()["errors"] == [{"path": "seed", "message": f"Must be at most {SEED_MAX - 3} when numImages is 4"}]
