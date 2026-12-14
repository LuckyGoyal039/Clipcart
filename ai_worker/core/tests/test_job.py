"""A6: run_job and prepare_reference with fakes: every remote code path, plain types, determinism."""

from __future__ import annotations

import json
import re
import sys
from decimal import Decimal

import numpy as np
import pytest

import fakes
import imgutil
from clipcart_core.errors import REASONS, ErrorCode, JobError
from clipcart_core.job import classify_exception, load_error_outcome, prepare_reference, run_job
from clipcart_core.timing import Deadline

REQ = {"prompt": "portrait photo in a park", "seed": 42, "settings": {"steps": 4, "width": 768, "height": 832}}


def run(engine, faces, raw=None, ref=None, **kw):
    kw.setdefault("deadline", Deadline(270))
    return run_job(
        raw if raw is not None else REQ,
        ref if ref is not None else imgutil.face_png(512, 512, seed=3),
        engine=engine,
        faces=faces,
        request_id="req_test",
        cold_start_ms=kw.pop("cold_start_ms", 0),
        gpu_type=kw.pop("gpu_type", None),
        **kw,
    )


def _assert_plain(obj, path="$"):
    """Only JSON-safe builtins (plus `bytes` for imageWebp): no numpy scalars/arrays anywhere."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            assert isinstance(k, str), path
            _assert_plain(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            _assert_plain(v, f"{path}[{i}]")
    else:
        assert obj is None or type(obj) in (str, int, float, bool, bytes), f"{path}: {type(obj)!r}"


def _assert_error(out, code, reason, retryable, retire):
    assert out["status"] == "failed" and out["result"] is None and out["imageWebp"] is None
    e = out["error"]
    assert (e["code"], e["reason"], e["retryable"], out["retire"]) == (code, reason, retryable, retire)
    assert set(e) == {"code", "reason", "message", "retryable", "stage", "errors", "details"}
    assert "Traceback" not in e["message"]
    _assert_plain(out)
    json.dumps({k: v for k, v in out.items() if k != "imageWebp"})


# ------------------------------------------------------------------ success
def test_success_schema_plain_types(fake_engine, fake_faces):
    out = run(fake_engine, fake_faces, rate_usd_s=Decimal("0.00033672"), cold_start_ms=1500, gpu_type="A10")
    assert out["status"] == "succeeded" and out["error"] is None and out["retire"] is False
    _assert_plain(out)
    r = out["result"]
    assert r["seed"] == 42 and r["prompt"] == REQ["prompt"] and r["negativePrompt"] is None
    assert r["settings"] == {"steps": 4, "guidanceScale": 5.0, "width": 768, "height": 832, "identityStrength": 0.8, "loraStrength": 0.9}
    assert r["faceDetected"] is True and isinstance(r["scores"]["arcface"], float)
    assert set(r["scores"]) == {"arcface"}  # other score keys omitted, not null
    assert -1 <= r["scores"]["arcface"] <= 1
    assert r["referenceFace"]["faceCount"] == 1 and r["outputFace"]["faceCount"] == 1
    assert r["image"]["width"] == 768 and r["image"]["height"] == 832
    assert r["image"]["bytes"] == len(out["imageWebp"]) and len(r["image"]["sha256"]) == 64
    t = r["timings"]
    assert t["coldStartMs"] == 1500 and t["runMs"] >= 0 and t["totalMs"] is None
    assert list(t["stagesMs"]) == ["validate", "referenceFace", "generate", "encode", "outputFace", "score"]
    assert all(isinstance(v, int) and v >= 0 for v in t["stagesMs"].values())
    assert sum(t["stagesMs"].values()) <= t["runMs"] + 6
    assert re.fullmatch(r"\d+\.\d{6}", r["costUsd"])
    expected = Decimal("0.00033672") * Decimal(1500 + t["runMs"]) / 1000
    assert Decimal(r["costUsd"]) >= expected and Decimal(r["costUsd"]) - expected < Decimal("0.000001")
    assert r["gpuType"] == "A10" and r["pipeline"] == "real" and r["warnings"] == []
    assert out["timings"] == t


def test_fake_pipeline_marked_and_zero_cost(fake_engine, fake_faces):
    out = run(fake_engine, fake_faces, pipeline="fake")
    r = out["result"]
    assert r["pipeline"] == "fake" and r["gpuType"] is None and r["costUsd"] == "0.000000"


def test_determinism_identical_decoded_pixels():
    outs = []
    for _ in range(2):
        world = fakes.FakeWorld()
        outs.append(run(fakes.FakeEngine(world), fakes.FakeFaceAnalyzer(world)))
    assert outs[0]["imageWebp"] == outs[1]["imageWebp"]
    assert outs[0]["result"]["scores"] == outs[1]["result"]["scores"]


def test_identity_strength_raises_score():
    def score(s):
        world = fakes.FakeWorld()
        raw = {**REQ, "settings": {**REQ["settings"], "identityStrength": s}}
        return run(fakes.FakeEngine(world), fakes.FakeFaceAnalyzer(world), raw=raw)["result"]["scores"]["arcface"]

    assert score(1.0) > score(0.4) > score(0.0)


def test_random_seed_is_resolved_and_echoed(fake_engine, fake_faces):
    raw = {k: v for k, v in REQ.items() if k != "seed"}
    out = run(fake_engine, fake_faces, raw=raw)
    assert 0 <= out["result"]["seed"] < 2**53
    assert fake_engine.calls[0]["seed"] == out["result"]["seed"]


def test_score_uses_decoded_webp(fake_engine, fake_faces, monkeypatch):
    import clipcart_core.job as job

    seen = {}
    real = job.decode_rgb

    def spy(b):
        seen["bytes"] = b
        arr = real(b)
        seen["arr"] = arr
        return arr

    monkeypatch.setattr(job, "decode_rgb", spy)
    analysed = []
    real_detect, real_score = fake_faces.detect, fake_faces.score_embedding_norm
    monkeypatch.setattr(fake_faces, "detect", lambda rgb: (analysed.append(rgb), real_detect(rgb))[1])
    monkeypatch.setattr(fake_faces, "score_embedding_norm", lambda rgb, f: (analysed.append(rgb), real_score(rgb, f))[1])
    out = run(fake_engine, fake_faces)
    assert seen["bytes"] == out["imageWebp"]
    # Output detection and output scoring both ran on exactly the decoded WebP array.
    assert analysed[-2] is seen["arr"] and analysed[-1] is seen["arr"]


def test_c8_raw_reaches_engine_normalized_reaches_cosine(fake_engine, fake_faces):
    run(fake_engine, fake_faces)
    assert fake_engine.calls[0]["embNorm"] > 10  # raw (fake glintr100 norm ~25)
    assert fake_faces.norms and all(abs(n - 1) < 1e-5 for _, n in fake_faces.norms)


def test_kps_mapped_to_canvas(fake_engine, fake_faces):
    run(fake_engine, fake_faces)
    kps = fake_engine.calls[0]["kps"]
    assert kps.shape == (5, 2)
    assert (kps[:, 0] < 768).all() and (kps[:, 1] < 832).all()


def test_no_face_in_output_is_success_with_null(fake_engine, fake_faces):
    raw = {**REQ, "prompt": "empty beach at sunset, no people"}
    out = run(fake_engine, fake_faces, raw=raw)
    r = out["result"]
    assert out["status"] == "succeeded"
    assert r["faceDetected"] is False and r["scores"] == {"arcface": None}
    assert r["outputFace"] == {"faceCount": 0, "detScore": None, "bbox": None}


def test_multiple_faces_in_output_and_reference(world):
    def script(rgb, idx):
        h, w = rgb.shape[:2]
        return [fakes.central_face(w, h, 0.9, frac=0.2, cx=0.25), fakes.central_face(w, h, 0.8, frac=0.4)]

    faces = fakes.FakeFaceAnalyzer(world, script=script)
    out = run(fakes.FakeEngine(world), faces)
    r = out["result"]
    assert r["outputFace"]["faceCount"] == 2 and r["referenceFace"]["faceCount"] == 2
    assert r["outputFace"]["detScore"] == pytest.approx(0.8)  # the LARGEST face is scored
    assert "multiple_faces_in_output" in r["warnings"] and "multiple_faces_in_reference" in r["warnings"]


def test_prompt_warning_passes_through(fake_engine, fake_faces):
    raw = {**REQ, "prompt": " ".join(["word"] * 80)}
    assert run(fake_engine, fake_faces, raw=raw)["result"]["warnings"] == ["prompt_truncated_77_tokens"]


def test_reference_downscaled_warning(fake_engine, fake_faces):
    out = run(fake_engine, fake_faces, ref=imgutil.face_jpeg(2000, 1600))
    assert "reference_downscaled" in out["result"]["warnings"]


# ------------------------------------------------------------------ validation / reference errors (no retire)
def test_invalid_request_10(fake_engine, fake_faces):
    out = run(fake_engine, fake_faces, raw={**REQ, "settings": {"steps": 51}})
    _assert_error(out, "VALIDATION_FAILED", "invalid_request", False, False)
    assert out["error"]["errors"] == [{"path": "settings.steps", "message": "Must be between 1 and 50"}]
    assert fake_engine.calls == [] and "generate" not in out["timings"]["stagesMs"]


def test_invalid_reference_11(fake_engine, fake_faces):
    out = run(fake_engine, fake_faces, ref=b"not an image")
    _assert_error(out, "VALIDATION_FAILED", "invalid_reference", False, False)


@pytest.mark.parametrize(
    ("script", "cause"),
    [
        (lambda rgb, i: [], "none"),
        (lambda rgb, i: [fakes.central_face(rgb.shape[1], rgb.shape[0], det_score=0.3)], "low_confidence"),
        (lambda rgb, i: [fakes.central_face(rgb.shape[1], rgb.shape[0], frac=0.1)], "too_small"),
    ],
)
def test_no_usable_face_13(world, script, cause):
    engine = fakes.FakeEngine(world)
    out = run(engine, fakes.FakeFaceAnalyzer(world, script=script))
    _assert_error(out, "NO_FACE_IN_REFERENCE", "no_usable_face", False, False)
    assert out["error"]["details"] == {"cause": cause}
    assert engine.calls == [], "no diffusion before the reference face check"
    assert "generate" not in out["timings"]["stagesMs"]


def test_uniform_reference_has_no_face(fake_engine, fake_faces):
    out = run(fake_engine, fake_faces, ref=imgutil.uniform_png())
    assert out["error"]["details"]["cause"] == "none"


# ------------------------------------------------------------------ injected faults
def _torch():
    import torch

    return torch


def test_torch_oom_is_20_and_retires(world):
    torch = _torch()
    out = run(fakes.FakeEngine(world, fault=lambda: torch.OutOfMemoryError("CUDA out of memory")), fakes.FakeFaceAnalyzer(world))
    _assert_error(out, "GPU_OUT_OF_MEMORY", "cuda_oom", True, True)
    assert out["error"]["stage"] == "generate"


def test_accelerator_error_is_32_and_retires(world):
    torch = _torch()
    out = run(fakes.FakeEngine(world, fault=lambda: torch.AcceleratorError("illegal address")), fakes.FakeFaceAnalyzer(world))
    _assert_error(out, "INTERNAL", "cuda_error", False, True)


def test_oom_message_text_is_not_used_for_classification(world):
    out = run(fakes.FakeEngine(world, fault=RuntimeError("CUDA out of memory")), fakes.FakeFaceAnalyzer(world))
    _assert_error(out, "INTERNAL", "unexpected_remote", False, True)


def test_runtime_error_is_34_and_retires(world):
    out = run(fakes.FakeEngine(world, fault=RuntimeError("boom /secret/path")), fakes.FakeFaceAnalyzer(world))
    _assert_error(out, "INTERNAL", "unexpected_remote", False, True)
    assert "/secret/path" not in json.dumps(out["error"])
    assert out["error"]["details"] == {"exceptionType": "RuntimeError"}


def test_memory_error_is_34_not_retryable(world):
    out = run(fakes.FakeEngine(world, fault=MemoryError()), fakes.FakeFaceAnalyzer(world))
    _assert_error(out, "INTERNAL", "unexpected_remote", False, True)


def test_nan_is_33_and_retires(world):
    out = run(fakes.FakeEngine(world, nan=True), fakes.FakeFaceAnalyzer(world))
    _assert_error(out, "INTERNAL", "non_finite_output", False, True)
    assert out["error"]["stage"] == "encode"


def test_soft_deadline_is_21_no_retire(world):
    now = [0.0]

    def clock():
        now[0] += 100.0  # every check moves the fake clock 100 s
        return now[0]

    out = run(fakes.FakeEngine(world), fakes.FakeFaceAnalyzer(world), deadline=Deadline(270, clock=clock))
    _assert_error(out, "TIMEOUT", "soft_deadline", True, False)
    assert out["timings"]["stagesMs"].get("generate") is not None


def test_deadline_already_passed_before_generate(world):
    now = [0.0]
    d = Deadline(1, clock=lambda: now[0])
    now[0] = 5.0
    out = run(fakes.FakeEngine(world), fakes.FakeFaceAnalyzer(world), deadline=d)
    _assert_error(out, "TIMEOUT", "soft_deadline", True, False)


@pytest.mark.parametrize("exc", [KeyboardInterrupt(), SystemExit(3), GeneratorExit()])
def test_base_exception_propagates(world, exc):
    with pytest.raises(type(exc)):
        run(fakes.FakeEngine(world, fault=exc), fakes.FakeFaceAnalyzer(world))


def test_base_exception_subclass_like_input_cancellation_propagates(world):
    class InputCancellation(BaseException):
        pass

    with pytest.raises(InputCancellation):
        run(fakes.FakeEngine(world, fault=InputCancellation()), fakes.FakeFaceAnalyzer(world))


def test_analyzer_crash_is_34(world):
    class Broken(fakes.FakeFaceAnalyzer):
        def cond_embedding_raw(self, rgb, face):
            raise ValueError("onnx exploded")

    out = run(fakes.FakeEngine(world), Broken(world))
    _assert_error(out, "INTERNAL", "unexpected_remote", False, True)
    assert out["error"]["stage"] == "referenceFace"


def test_engine_wrong_size_is_34(world):
    class WrongSize(fakes.FakeEngine):
        def generate(self, req, *a, **k):
            return np.zeros((64, 64, 3), np.float32)

    out = run(WrongSize(world), fakes.FakeFaceAnalyzer(world))
    _assert_error(out, "INTERNAL", "unexpected_remote", False, True)


def test_on_stage_progress_and_failures_are_swallowed(fake_engine, fake_faces):
    events = []
    out = run(fake_engine, fake_faces, on_stage=lambda s, p: events.append((s, p)))
    assert out["status"] == "succeeded"
    names = [e[0] for e in events]
    assert names[0] == "generating" and names[-1] == "done" and "scoring" in names
    progress = [p for s, p in events if s == "generating"]
    assert progress == sorted(progress) and progress[-1] == 100

    def broken(stage, progress):
        raise RuntimeError("db down")

    out2 = run(fakes.FakeEngine(fake_engine.world), fake_faces, on_stage=broken)
    assert out2["status"] == "succeeded"


def test_load_error_outcome_same_error_every_call():
    for reason in ("weights_missing", "model_load_failed"):
        err = JobError(ErrorCode.INTERNAL, reason, "x", stage="load")
        for _ in range(2):
            out = load_error_outcome(err, "req_1", 1234)
            _assert_error(out, "INTERNAL", reason, False, True)
            assert out["timings"]["coldStartMs"] == 1234


def test_retirement_table():
    retire = {(s.code.value, s.reason) for s in REASONS if s.retire}
    assert retire == {
        ("GPU_OUT_OF_MEMORY", "cuda_oom"),
        ("INTERNAL", "weights_missing"),
        ("INTERNAL", "model_load_failed"),
        ("INTERNAL", "cuda_error"),
        ("INTERNAL", "non_finite_output"),
        ("INTERNAL", "unexpected_remote"),
        ("INTERNAL", "lora_unload_failed"),
    }
    for s in REASONS:
        if s.code in (ErrorCode.VALIDATION_FAILED, ErrorCode.NO_FACE_IN_REFERENCE) or s.reason == "soft_deadline":
            assert not s.retire


def test_internal_is_never_retryable():
    for s in REASONS:
        if s.code is ErrorCode.INTERNAL:
            assert not s.retryable, s
    assert next(s for s in REASONS if s.reason == "container_lost").retryable is False


def test_classify_without_torch_loaded(monkeypatch):
    monkeypatch.delitem(sys.modules, "torch", raising=False)
    err = classify_exception(RuntimeError("x"), "generate")
    assert (err.code, err.reason) == (ErrorCode.INTERNAL, "unexpected_remote")


def test_job_error_pickles_round_trip():
    import pickle

    e = JobError(ErrorCode.NO_FACE_IN_REFERENCE, "no_usable_face", "m", stage="referenceFace", details={"cause": "none"})
    e2 = pickle.loads(pickle.dumps(e))
    assert e2.to_dict() == e.to_dict()


def test_unknown_reason_is_a_programming_error():
    with pytest.raises(KeyError):
        JobError(ErrorCode.INTERNAL, "made_up", "x", stage="s")
    with pytest.raises(ValueError):
        JobError("COST_LIMIT", "x", "x", stage="s")


def test_prompt_never_logged(fake_engine, fake_faces, capsys):
    secret = "UNIQUE-SECRET-PROMPT-7c1f portrait"
    run(fake_engine, fake_faces, raw={**REQ, "prompt": secret})
    run(fakes.FakeEngine(fake_engine.world, fault=RuntimeError(secret)), fake_faces, raw={**REQ, "prompt": secret})
    err = capsys.readouterr().err
    assert "job_started" in err and "promptSha256" in err
    assert "UNIQUE-SECRET" not in err
