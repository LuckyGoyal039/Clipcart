"""run_job `image_index` (one image per call, seed + index) and the prompt_only path, with the fakes."""

from __future__ import annotations

import pytest

import fakes
import imgutil
from clipcart_core.job import run_job
from clipcart_core.timing import Deadline

REQ = {"prompt": "portrait photo in a park", "seed": 42, "numImages": 4, "settings": {"steps": 3, "width": 768, "height": 768}}


def run(engine, faces, raw=None, ref=None, **kw):
    return run_job(
        raw if raw is not None else REQ,
        ref if ref is not None else imgutil.face_png(512, 512, seed=3),
        engine=engine,
        faces=faces,
        request_id="req_images",
        cold_start_ms=0,
        gpu_type=None,
        deadline=Deadline(270),
        **kw,
    )


def _invalid_index(out, message):
    assert out["status"] == "failed" and out["retire"] is False and out["imageWebp"] is None
    e = out["error"]
    assert (e["code"], e["reason"], e["retryable"]) == ("VALIDATION_FAILED", "invalid_request", False)
    assert e["errors"] == [{"path": "imageIndex", "message": message}]


@pytest.mark.parametrize("i", [0, 1, 2, 3])
def test_image_index_uses_seed_plus_index(world, i):
    engine = fakes.FakeEngine(world)
    out = run(engine, fakes.FakeFaceAnalyzer(world), image_index=i)
    assert out["status"] == "succeeded"
    r = out["result"]
    assert r["seed"] == 42 + i and r["position"] == i and r["numImages"] == 4
    assert [c["seed"] for c in engine.calls] == [42 + i]


def test_each_index_is_a_different_image_and_repeatable(world):
    faces = fakes.FakeFaceAnalyzer(world)
    a = [run(fakes.FakeEngine(world), faces, image_index=i)["imageWebp"] for i in range(4)]
    assert len(set(a)) == 4
    assert run(fakes.FakeEngine(world), faces, image_index=2)["imageWebp"] == a[2]


@pytest.mark.parametrize(("i", "msg"), [(4, "Must be between 0 and 3"), (-1, "Must be between 0 and 3"),
                                        (True, "Must be an integer"), (1.0, "Must be an integer")])
def test_bad_image_index(world, i, msg):
    engine = fakes.FakeEngine(world)
    _invalid_index(run(engine, fakes.FakeFaceAnalyzer(world), image_index=i), msg)
    assert engine.calls == []


def test_image_index_above_zero_needs_a_seed(world):
    engine = fakes.FakeEngine(world)
    raw = {k: v for k, v in REQ.items() if k != "seed"}
    _invalid_index(run(engine, fakes.FakeFaceAnalyzer(world), raw=raw, image_index=1), "Needs a fixed seed when above 0")
    assert engine.calls == []
    ok = run(engine, fakes.FakeFaceAnalyzer(world), raw=raw, image_index=0)
    assert ok["status"] == "succeeded" and 0 <= ok["result"]["seed"] and ok["result"]["seed"] + 3 < 2**53


def test_index_one_with_one_image_is_invalid(world):
    engine = fakes.FakeEngine(world)
    raw = {**REQ, "numImages": 1}
    _invalid_index(run(engine, fakes.FakeFaceAnalyzer(world), raw=raw, image_index=1), "Must be between 0 and 0")


def test_prompt_only_is_scored(world):
    engine = fakes.FakeEngine(world)
    out = run(engine, fakes.FakeFaceAnalyzer(world), raw={**REQ, "faceMethod": "prompt_only"}, image_index=1)
    assert out["status"] == "succeeded"
    assert [c["faceMethod"] for c in engine.calls] == ["prompt_only"]
    r = out["result"]
    assert r["faceMethod"] == "prompt_only" and r["seed"] == 43
    assert "arcface" in r["scores"]
    assert {"referenceFace", "outputFace", "score"} <= set(r["timings"]["stagesMs"])


def test_prompt_only_with_no_face_reference(world):
    engine = fakes.FakeEngine(world)
    out = run(engine, fakes.FakeFaceAnalyzer(world), raw={**REQ, "faceMethod": "prompt_only"},
              ref=imgutil.uniform_png())
    assert out["status"] == "failed"
    assert (out["error"]["code"], out["error"]["reason"]) == ("NO_FACE_IN_REFERENCE", "no_usable_face")
    assert engine.calls == []


def test_prompt_only_accepts_any_identity_strength(world):
    raw = {**REQ, "faceMethod": "prompt_only", "settings": {**REQ["settings"], "identityStrength": 1.5}}
    out = run(fakes.FakeEngine(world), fakes.FakeFaceAnalyzer(world), raw=raw)
    assert out["status"] == "succeeded" and out["result"]["settings"]["identityStrength"] == 1.5


def test_default_call_keeps_todays_keys_plus_position(world):
    raw = {"prompt": "portrait photo in a park", "seed": 7, "settings": {"steps": 2, "width": 768, "height": 768}}
    out = run(fakes.FakeEngine(world), fakes.FakeFaceAnalyzer(world), raw=raw)
    assert set(out) == {"status", "requestId", "result", "error", "imageWebp", "retire", "timings"}
    assert set(out["result"]) == {
        "seed", "prompt", "negativePrompt", "baseModel", "faceMethod", "numImages", "position", "settings",
        "faceDetected", "scores", "referenceFace", "outputFace", "image", "timings", "gpuType", "costUsd",
        "pipeline", "warnings", "diagnostics",
    }
    assert out["result"]["position"] == 0 and out["result"]["seed"] == 7 and out["result"]["numImages"] == 1
