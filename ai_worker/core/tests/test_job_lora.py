"""M4 run_job with a LoRA spec (fakes): the trigger reaches the engine, the stored prompt and faceMethod stay the
user's, a LoRA method without a spec fails exactly as today, and an engine without the `lora` keyword still works."""

from __future__ import annotations

from pathlib import Path

import pytest

import fakes
import imgutil
from clipcart_core.job import run_job
from clipcart_core.lora.spec import LoraSpec
from clipcart_core.timing import Deadline

LORA_ID = "00000000-0000-4000-8000-0000000000aa"


def spec(tmp_path: Path, strength: float = 0.9) -> LoraSpec:
    return LoraSpec(LORA_ID, tmp_path / "l.safetensors", "ohwx", strength)


def run(engine, faces, raw, lora=None):
    return run_job(raw, imgutil.face_png(512, 512, seed=3), engine=engine, faces=faces, request_id="req_l",
                   cold_start_ms=0, gpu_type=None, deadline=Deadline(270), lora=lora)


@pytest.mark.parametrize(("method", "base"), [("lora", "prompt_only"), ("lora_instantid", "instantid")])
def test_trigger_applied_and_result_keeps_the_users_values(fake_engine, fake_faces, tmp_path, method, base):
    raw = {"prompt": "portrait in a park", "faceMethod": method, "seed": 3, "settings": {"steps": 2, "loraStrength": 1.1}}
    out = run(fake_engine, fake_faces, raw, lora=spec(tmp_path))
    assert out["status"] == "succeeded", out["error"]
    call = fake_engine.calls[0]
    assert call["prompt"] == "ohwx person, portrait in a park" and call["faceMethod"] == base
    assert call["lora"].lora_id == LORA_ID
    r = out["result"]
    assert r["prompt"] == "portrait in a park" and r["faceMethod"] == method
    assert r["loraId"] == LORA_ID and r["triggerWord"] == "ohwx"
    assert r["settings"]["loraStrength"] == 1.1


def test_trigger_not_doubled(fake_engine, fake_faces, tmp_path):
    raw = {"prompt": "ohwx person on a beach", "faceMethod": "lora", "seed": 1, "settings": {"steps": 1}}
    run(fake_engine, fake_faces, raw, lora=spec(tmp_path))
    assert fake_engine.calls[0]["prompt"] == "ohwx person on a beach"


@pytest.mark.parametrize("method", ["lora", "lora_instantid"])
def test_lora_method_without_spec_is_todays_error(fake_engine, fake_faces, method):
    out = run(fake_engine, fake_faces, {"prompt": "p", "faceMethod": method})
    assert out["status"] == "failed"
    e = out["error"]
    assert (e["code"], e["reason"]) == ("VALIDATION_FAILED", "invalid_request")
    assert e["errors"] == [{"path": "faceMethod", "message": "Available now: prompt_only, instantid"}]
    assert fake_engine.calls == []


def test_spec_ignored_for_non_lora_methods(fake_engine, fake_faces, tmp_path):
    out = run(fake_engine, fake_faces, {"prompt": "p", "faceMethod": "instantid", "settings": {"steps": 1}},
              lora=spec(tmp_path))
    assert out["status"] == "succeeded"
    assert fake_engine.calls[0]["lora"] is None and fake_engine.calls[0]["prompt"] == "p"
    assert "loraId" not in out["result"]


class OldEngine(fakes.FakeEngine):
    """An engine written before M4: generate has no `lora` keyword."""

    def generate(self, req, seed, cond_emb_raw, kps_canvas, deadline, on_step=None):  # noqa: D401
        return super().generate(req, seed, cond_emb_raw, kps_canvas, deadline, on_step)


def test_old_engine_without_lora_keyword_still_works(world, fake_faces):
    eng = OldEngine(world)
    out = run(eng, fake_faces, {"prompt": "p", "faceMethod": "prompt_only", "settings": {"steps": 1}})
    assert out["status"] == "succeeded"
    out = run(eng, fake_faces, {"prompt": "p", "settings": {"steps": 1}})
    assert out["status"] == "succeeded"
