"""run_job with no reference photo (a generation with no character: plain text-to-image).

prompt_only runs without identity inputs and without a face score; every face method refuses before any GPU work.
"""

from __future__ import annotations

import json

import fakes
from clipcart_core.job import run_job
from clipcart_core.lora.spec import LoraSpec
from clipcart_core.timing import Deadline

REQ = {"prompt": "a lighthouse on a cliff at dusk", "faceMethod": "prompt_only", "seed": 7,
       "settings": {"steps": 3, "width": 768, "height": 768}}


def run(engine, faces, raw=None, **kw):
    return run_job(raw if raw is not None else REQ, None, engine=engine, faces=faces, request_id="req_noref",
                   cold_start_ms=0, gpu_type=None, deadline=Deadline(270), **kw)


def test_prompt_only_without_reference_succeeds_with_no_score(fake_engine, fake_faces):
    out = run(fake_engine, fake_faces)
    assert out["status"] == "succeeded" and out["error"] is None
    r = out["result"]
    assert r["faceMethod"] == "prompt_only" and r["seed"] == 7
    assert r["scores"] == {"arcface": None}
    assert r["referenceFace"] is None
    assert isinstance(r["faceDetected"], bool)
    assert out["imageWebp"][:4] == b"RIFF"
    # Same stage keys as a run with a reference (the referenceFace stage is just empty).
    assert list(r["timings"]["stagesMs"]) == ["validate", "referenceFace", "generate", "encode", "outputFace", "score"]
    json.dumps({k: v for k, v in out.items() if k != "imageWebp"})
    # The engine got no identity inputs at all.
    call = fake_engine.calls[0]
    assert call["embNorm"] is None and call["kps"] is None and call["faceMethod"] == "prompt_only"


def test_output_face_is_still_detected_but_never_scored(fake_engine, fake_faces):
    with_face = run(fake_engine, fake_faces)["result"]
    assert with_face["faceDetected"] is True and with_face["outputFace"]["faceCount"] == 1
    assert with_face["scores"]["arcface"] is None
    no_face = run(fake_engine, fake_faces, raw={**REQ, "prompt": "an empty beach, no people"})["result"]
    assert no_face["faceDetected"] is False and no_face["outputFace"]["faceCount"] == 0
    assert no_face["scores"]["arcface"] is None


def test_same_seed_same_image(world):
    a = run(fakes.FakeEngine(world), fakes.FakeFaceAnalyzer(world))
    b = run(fakes.FakeEngine(world), fakes.FakeFaceAnalyzer(world))
    assert a["imageWebp"] == b["imageWebp"]


def test_face_method_without_reference_is_a_final_validation_failure(fake_engine, fake_faces):
    out = run(fake_engine, fake_faces, raw={**REQ, "faceMethod": "instantid"})
    assert out["status"] == "failed" and out["imageWebp"] is None
    e = out["error"]
    assert (e["code"], e["reason"], e["retryable"], e["stage"]) == ("VALIDATION_FAILED", "invalid_reference", False,
                                                                     "referenceFace")
    assert out["retire"] is False
    assert fake_engine.calls == []  # refused before any GPU work


def _spec(tmp_path) -> LoraSpec:
    return LoraSpec("00000000-0000-4000-8000-0000000000aa", tmp_path / "l.safetensors", "ohwx", 0.9)


def test_lora_instantid_without_reference_is_refused(fake_engine, fake_faces, tmp_path):
    out = run(fake_engine, fake_faces, raw={**REQ, "faceMethod": "lora_instantid"}, lora=_spec(tmp_path))
    assert out["status"] == "failed" and out["error"]["reason"] == "invalid_reference"
    assert fake_engine.calls == []


def test_lora_without_reference_runs_as_prompt_only(fake_engine, fake_faces, tmp_path):
    out = run(fake_engine, fake_faces, raw={**REQ, "faceMethod": "lora"}, lora=_spec(tmp_path))
    assert out["status"] == "succeeded", out["error"]
    assert fake_engine.calls[0]["faceMethod"] == "prompt_only" and fake_engine.calls[0]["embNorm"] is None
    assert out["result"]["faceMethod"] == "lora" and out["result"]["scores"] == {"arcface": None}
