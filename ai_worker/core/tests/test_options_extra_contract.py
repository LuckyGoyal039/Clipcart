"""(Adopted from the hostile test round, tester 1.) Hostile tester 1 - core request contract for numImages / faceMethod / seed span, run_job image_index,
and parity between core LIMITS, docs/api/openapi.yaml and apps/web/src/lib/schemas.ts.

Plan refs: FINAL-PLAN section 1 (request.py, job.py, schemas.ts), section 2 "Validation", section 4
test_request / test_contract / test_job_images; openapi CreateGenerationRequest + ValidationFailed.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
import yaml

import fakes
import imgutil
from clipcart_core.errors import JobError
from clipcart_core.job import run_job
from clipcart_core.request import LIMITS, RANDOM_SEED_BOUND, SEED_MAX, resolve_seed, validate_request
from clipcart_core.timing import Deadline

WT = Path(__file__).resolve().parents[3]
OPENAPI = WT / "docs" / "api" / "openapi.yaml"

BASE = {"prompt": "portrait photo in a park", "settings": {"steps": 3, "width": 768, "height": 768}}
JS_MAX = 2**53 - 1


def _err(raw) -> JobError:
    with pytest.raises(JobError) as ei:
        validate_request(raw)
    e = ei.value.to_dict()
    assert (e["code"], e["reason"], e["retryable"]) == ("VALIDATION_FAILED", "invalid_request", False)
    return ei.value


def _paths(exc: JobError) -> list[str]:
    return [x["path"] for x in exc.to_dict()["errors"]]


def _msg(exc: JobError, path: str) -> str:
    return next(x["message"] for x in exc.to_dict()["errors"] if x["path"] == path)


# ------------------------------------------------------------------ numImages
@pytest.mark.parametrize("n", [1, 2, 3, 4])
def test_num_images_in_range_ok(n):
    assert validate_request({**BASE, "numImages": n}).num_images == n


@pytest.mark.parametrize("n", [0, 5, -1, 2**63])
def test_num_images_out_of_range(n):
    e = _err({**BASE, "numImages": n})
    assert _paths(e) == ["numImages"]
    assert _msg(e, "numImages") == "Must be between 1 and 4"


@pytest.mark.parametrize("v", [True, False, 1.0, 2.5, "1", None, [2]])
def test_num_images_type_confusion(v):
    assert _paths(_err({**BASE, "numImages": v})) == ["numImages"]


def test_num_images_default_is_one():
    assert validate_request(BASE).num_images == 1


# ------------------------------------------------------------------ faceMethod
@pytest.mark.parametrize("m", ["prompt_only", "instantid"])
def test_face_method_available(m):
    assert validate_request({**BASE, "faceMethod": m}).face_method == m


@pytest.mark.parametrize("m", ["lora", "lora_instantid"])
def test_lora_methods_name_what_is_available(m):
    e = _err({**BASE, "faceMethod": m})
    assert _paths(e) == ["faceMethod"]
    assert _msg(e, "faceMethod") == "Available now: prompt_only, instantid"


@pytest.mark.parametrize("m", ["", "PROMPT_ONLY", "prompt-only", " prompt_only", None, 1, ["instantid"]])
def test_face_method_rejects_garbage(m):
    assert _paths(_err({**BASE, "faceMethod": m})) == ["faceMethod"]


@pytest.mark.parametrize(("key", "val"), [("num_images", 2), ("face_method", "prompt_only")])
def test_snake_case_keys_are_rejected(key, val):
    # Core accepts only the camelCase aliases (request.py docstring, populate_by_name=False).
    assert key in _paths(_err({**BASE, key: val}))


def test_identity_strength_still_validated_but_ignored_for_prompt_only():
    r = validate_request({**BASE, "faceMethod": "prompt_only", "settings": {**BASE["settings"], "identityStrength": 1.5}})
    assert r.settings.identity_strength == 1.5
    e = _err({**BASE, "faceMethod": "prompt_only", "settings": {**BASE["settings"], "identityStrength": 1.6}})
    assert _paths(e) == ["settings.identityStrength"]


# ------------------------------------------------------------------ seed span (int64 in core)
@pytest.mark.parametrize(("seed", "n"), [(SEED_MAX, 1), (SEED_MAX - 3, 4), (SEED_MAX - 1, 2), (0, 4)])
def test_seed_span_ok(seed, n):
    r = validate_request({**BASE, "seed": seed, "numImages": n})
    assert r.seed == seed and r.seed + n - 1 <= SEED_MAX


@pytest.mark.parametrize(("seed", "n"), [(SEED_MAX, 2), (SEED_MAX - 2, 4), (SEED_MAX - 1, 3), (SEED_MAX, 4)])
def test_seed_span_violation_is_one_error_at_seed(seed, n):
    e = _err({**BASE, "seed": seed, "numImages": n})
    assert e.to_dict()["errors"] == [{"path": "seed", "message": f"Must be at most {SEED_MAX - n + 1} when numImages is {n}"}]
    assert e.to_dict()["message"] == "1 field is invalid."


def test_seed_span_not_reported_when_num_images_invalid():
    e = _err({**BASE, "seed": SEED_MAX, "numImages": 5})
    assert _paths(e) == ["numImages"]


def test_seed_above_int64_is_a_range_error_not_a_span_error():
    e = _err({**BASE, "seed": SEED_MAX + 1, "numImages": 1})
    assert _paths(e) == ["seed"]
    assert "when numImages" not in _msg(e, "seed")


def test_everything_the_web_accepts_core_accepts():
    # web MAX_SEED = 2^53-1; the largest span the web lets through must pass core validation too.
    for n in range(1, 5):
        r = validate_request({**BASE, "seed": JS_MAX - (n - 1), "numImages": n})
        assert r.seed + n - 1 == JS_MAX


@pytest.mark.parametrize("n", [1, 2, 3, 4])
def test_resolve_seed_leaves_room_for_the_span(n):
    for _ in range(300):
        s = resolve_seed(None, n)
        assert 0 <= s and s + n - 1 < RANDOM_SEED_BOUND


def test_resolve_seed_keeps_a_user_seed():
    assert resolve_seed(7, 4) == 7
    assert resolve_seed(SEED_MAX - 3, 4) == SEED_MAX - 3


# ------------------------------------------------------------------ contract parity
@pytest.fixture(scope="module")
def schemas():
    return yaml.safe_load(OPENAPI.read_text(encoding="utf-8"))["components"]["schemas"]


def test_limits_allowed_vs_openapi(schemas):
    assert LIMITS["faceMethod"]["allowed"] == ["prompt_only", "instantid"]
    assert LIMITS["numImages"]["allowed"] == [1, 2, 3, 4]
    assert "m0Allowed" not in str(LIMITS)
    props = schemas["CreateGenerationRequest"]["properties"]["numImages"]
    assert (props["minimum"], props["maximum"], props["default"]) == (1, 4, 1)
    assert set(LIMITS["faceMethod"]["allowed"]) <= set(schemas["FaceMethod"]["enum"])
    desc = schemas["FaceMethod"]["description"]
    assert "prompt_only" in desc and "instantid" in desc and "422" in desc


def test_openapi_documents_the_seed_span_and_partial_error(schemas):
    seed_desc = schemas["CreateGenerationRequest"]["properties"]["seed"]["description"]
    assert "seed + numImages - 1" in seed_desc
    err_desc = schemas["Generation"]["properties"]["error"]["description"]
    assert "succeeded" in err_desc and "Made k of n images." in err_desc


def test_openapi_422_example_message_matches_core():
    spec = yaml.safe_load(OPENAPI.read_text(encoding="utf-8"))
    ex = spec["components"]["responses"]["ValidationFailed"]["content"]["application/problem+json"]["example"]
    msgs = {e["path"]: e["message"] for e in ex["errors"]}
    e = _err({**BASE, "numImages": 9})
    assert _msg(e, "numImages") == msgs["numImages"]


def test_web_and_core_agree_on_methods_and_max_images():
    src = (WT / "apps" / "web" / "src" / "lib" / "schemas.ts").read_text(encoding="utf-8")
    m = re.search(r"FACE_METHODS_AVAILABLE\s*=\s*\[([^\]]*)\]", src)
    assert m, "FACE_METHODS_AVAILABLE not found"
    web_methods = sorted(re.findall(r'"([a-z_]+)"', m.group(1)))
    assert web_methods == sorted(LIMITS["faceMethod"]["allowed"])
    mx = re.search(r"MAX_IMAGES\s*=\s*(\d+)", src)
    assert mx and int(mx.group(1)) == LIMITS["numImages"]["maximum"]


# ------------------------------------------------------------------ run_job image_index (fakes)
def _run(world, raw, **kw):
    engine = fakes.FakeEngine(world)
    out = run_job(raw, imgutil.face_png(512, 512, seed=3), engine=engine, faces=fakes.FakeFaceAnalyzer(world),
                  request_id="req_h1", cold_start_ms=0, gpu_type=None, deadline=Deadline(270), **kw)
    return out, engine


def test_run_job_last_index_uses_seed_plus_three(world):
    out, engine = _run(world, {**BASE, "seed": 1000, "numImages": 4}, image_index=3)
    assert out["status"] == "succeeded"
    assert (out["result"]["seed"], out["result"]["position"], out["result"]["numImages"]) == (1003, 3, 4)
    assert [c["seed"] for c in engine.calls] == [1003]


def test_run_job_js_max_span_last_image_seed_is_js_max(world):
    out, _ = _run(world, {**BASE, "seed": JS_MAX - 3, "numImages": 4}, image_index=3)
    assert out["status"] == "succeeded" and out["result"]["seed"] == JS_MAX


@pytest.mark.parametrize("i", [4, 5, -1])
def test_run_job_index_out_of_range_is_final_validation(world, i):
    out, engine = _run(world, {**BASE, "seed": 1, "numImages": 4}, image_index=i)
    assert out["status"] == "failed" and out["retire"] is False and engine.calls == []
    e = out["error"]
    assert (e["code"], e["reason"], e["retryable"]) == ("VALIDATION_FAILED", "invalid_request", False)
    assert [x["path"] for x in e["errors"]] == ["imageIndex"]


def test_run_job_seed_span_error_is_reported_at_seed(world):
    out, engine = _run(world, {**BASE, "seed": SEED_MAX, "numImages": 2})
    assert out["status"] == "failed" and engine.calls == []
    assert [x["path"] for x in out["error"]["errors"]] == ["seed"]


def test_run_job_index_above_zero_without_seed_fails(world):
    raw = {**BASE, "numImages": 2}
    out, engine = _run(world, raw, image_index=1)
    assert out["status"] == "failed" and engine.calls == []
    assert [x["path"] for x in out["error"]["errors"]] == ["imageIndex"]


def test_run_job_prompt_only_outcome_is_camel_case_and_scored(world):
    out, engine = _run(world, {**BASE, "seed": 5, "numImages": 2, "faceMethod": "prompt_only"}, image_index=1)
    assert out["status"] == "succeeded"
    r = out["result"]
    assert r["faceMethod"] == "prompt_only" and r["position"] == 1 and "arcface" in r["scores"]
    assert [c.get("faceMethod") for c in engine.calls] == ["prompt_only"]

    def keys(v):
        if isinstance(v, dict):
            for k, x in v.items():
                yield k
                yield from keys(x)
        elif isinstance(v, list):
            for x in v:
                yield from keys(x)

    assert [k for k in keys({k: v for k, v in out.items() if k != "imageWebp"}) if "_" in k] == []
