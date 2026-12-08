"""M4 LoRA in the engine, on the tiny-random CPU pipeline: load per call, ALWAYS unload, no state leaks.

Uses the session `tiny_engine` (shared with test_engine_tiny.py / test_engine_prompt_only.py), so every test here
also proves it leaves the engine exactly as it found it. A/B/A: the two A runs (no LoRA) are bit-identical and
B (with a LoRA) differs. After every call: the installed attention processors are the very same objects as at
load time, the IP scale is back to 0.5, there is no adapter and no peft layer, and the parameter count is the same.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from clipcart_core.engine import LORA_ADAPTER, SdxlInstantIdEngine, _has_tuner_layers
from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.lora.spec import LoraSpec
from clipcart_core.lora.train import train_lora
from clipcart_core.timing import Deadline
from lora_helpers import strengthen, tiny_config, tiny_images, train_components
from test_engine_prompt_only import KPS64, emb, tiny_req

pytestmark = [pytest.mark.tiny, pytest.mark.timeout(300)]


@pytest.fixture(scope="module")
def lora_files(tmp_path_factory) -> dict[str, Path]:
    """One really trained LoRA for the tiny UNet layout, plus two strong variants (seeded noise weights)."""
    d = tmp_path_factory.mktemp("lora")
    trained = d / "trained.safetensors"
    train_lora(train_components(d / "c"), tiny_images(), tiny_config(), trained)
    return {
        "trained": trained,
        "b1": strengthen(trained, d / "b1.safetensors", seed=11),
        "b2": strengthen(trained, d / "b2.safetensors", seed=22),
    }


def spec(path: Path, strength: float = 1.0) -> LoraSpec:
    return LoraSpec("00000000-0000-4000-8000-000000000001", Path(path), "ohwx", strength)


def n_params(engine) -> tuple[int, tuple[bool, ...]]:
    """Parameter count plus every requires_grad flag (peft flips them; that alone changes CPU numerics)."""
    ps = list(engine.pipe.unet.parameters())
    return sum(p.numel() for p in ps), tuple(p.requires_grad for p in ps)


def assert_clean(engine, params_before: tuple) -> None:
    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import IPAttnProcessor

    unet = engine.pipe.unet
    now = unet.attn_processors
    assert set(now) == set(engine._ip_attn_processors)
    for name, proc in now.items():
        assert proc is engine._ip_attn_processors[name], name
    assert {p.scale for p in now.values() if isinstance(p, IPAttnProcessor)} == {0.5}
    assert not _has_tuner_layers(unet)
    assert not getattr(unet, "peft_config", None)
    assert n_params(engine) == params_before


def run(engine, method, lora=None, seed=5, deadline=None, on_step=None, strength=0.8):
    req = tiny_req(method, identityStrength=strength)
    return engine.generate(req, seed, emb(), KPS64, deadline or Deadline(600), on_step, lora=lora)


@pytest.mark.parametrize("base", ["instantid", "prompt_only"])
def test_aba_lora_on_and_off(tiny_engine, lora_files, base):
    before = n_params(tiny_engine)
    a1 = run(tiny_engine, base)
    assert_clean(tiny_engine, before)
    b = run(tiny_engine, base, lora=spec(lora_files["b1"]))
    assert_clean(tiny_engine, before)
    a2 = run(tiny_engine, base)
    assert_clean(tiny_engine, before)
    assert np.array_equal(a1, a2)
    assert not np.array_equal(a1, b)
    assert np.isfinite(b).all() and b.shape == a1.shape


def test_lora_is_active_during_the_call_only(tiny_engine, lora_files):
    seen: list[bool] = []

    def on_step(done, total):
        seen.append(_has_tuner_layers(tiny_engine.pipe.unet))

    run(tiny_engine, "instantid", lora=spec(lora_files["b1"]), on_step=on_step)
    assert seen == [True, True]
    assert not _has_tuner_layers(tiny_engine.pipe.unet)


def test_really_trained_file_loads_and_runs(tiny_engine, lora_files):
    before = n_params(tiny_engine)
    out = run(tiny_engine, "prompt_only", lora=spec(lora_files["trained"], 0.9))
    assert np.isfinite(out).all()
    assert_clean(tiny_engine, before)


def test_strength_zero_is_close_to_no_lora(tiny_engine, lora_files):
    a = run(tiny_engine, "instantid")
    z = run(tiny_engine, "instantid", lora=spec(lora_files["b1"], 0.0))
    assert np.allclose(a, z, atol=1e-5)


def test_b1_then_b2_equals_b2_on_a_fresh_engine(tiny_engine, lora_files, tiny_root, tiny_ip_checkpoint):
    import tiny_pipeline

    run(tiny_engine, "instantid", lora=spec(lora_files["b1"]))
    b2 = run(tiny_engine, "instantid", lora=spec(lora_files["b2"]))
    fresh = SdxlInstantIdEngine.from_pipeline(
        tiny_pipeline.build_instantid_pipeline(tiny_root / "fresh-lora"), tiny_ip_checkpoint, "cpu")
    b2_fresh = run(fresh, "instantid", lora=spec(lora_files["b2"]))
    assert np.array_equal(b2, b2_fresh)


# ------------------------------------------------------------------ failures inside B leave the engine clean
def test_soft_deadline_inside_b(tiny_engine, lora_files):
    before = n_params(tiny_engine)
    now = [0.0]
    d = Deadline(270, clock=lambda: now[0])

    def on_step(done, total):
        now[0] = 271.0

    with pytest.raises(JobError) as ei:
        run(tiny_engine, "prompt_only", lora=spec(lora_files["b1"]), deadline=d, on_step=on_step)
    assert (ei.value.code, ei.value.reason) == (ErrorCode.TIMEOUT, "soft_deadline")
    assert_clean(tiny_engine, before)


@pytest.mark.parametrize("kind", ["garbage", "truncated", "wrong_keys"])
def test_unusable_file_is_lora_file_invalid(tiny_engine, lora_files, tmp_path, kind):
    before = n_params(tiny_engine)
    bad = tmp_path / "bad.safetensors"
    if kind == "garbage":
        bad.write_bytes(b"\x00not a safetensors file" * 10)
    elif kind == "truncated":
        data = lora_files["b1"].read_bytes()
        bad.write_bytes(data[: len(data) // 2])
    else:
        import torch
        from safetensors.torch import save_file

        save_file({"unet.nope.lora.down.weight": torch.zeros(2, 2)}, str(bad))
    with pytest.raises(JobError) as ei:
        run(tiny_engine, "instantid", lora=spec(bad))
    assert (ei.value.code, ei.value.reason) == (ErrorCode.VALIDATION_FAILED, "lora_file_invalid")
    assert ei.value.retire is False
    assert_clean(tiny_engine, before)
    assert np.isfinite(run(tiny_engine, "instantid")).all()


def test_missing_file_is_lora_file_missing(tiny_engine, tmp_path):
    before = n_params(tiny_engine)
    with pytest.raises(JobError) as ei:
        run(tiny_engine, "instantid", lora=spec(tmp_path / "gone.safetensors"))
    assert (ei.value.code, ei.value.reason) == (ErrorCode.LORA_FILE_MISSING, "lora_file_missing")
    assert_clean(tiny_engine, before)


def test_a_failed_unload_retires_the_container(tiny_engine, lora_files, monkeypatch):
    before = n_params(tiny_engine)
    real_unload = tiny_engine.pipe.unload_lora_weights
    monkeypatch.setattr(tiny_engine.pipe, "unload_lora_weights", lambda: None)
    try:
        with pytest.raises(JobError) as ei:
            run(tiny_engine, "instantid", lora=spec(lora_files["b1"]))
        assert (ei.value.code, ei.value.reason) == (ErrorCode.INTERNAL, "lora_unload_failed")
        assert ei.value.retire is True and ei.value.retryable is False
        assert _has_tuner_layers(tiny_engine.pipe.unet)
    finally:
        monkeypatch.undo()
        real_unload()
        tiny_engine.pipe.unet.set_attn_processor(dict(tiny_engine._ip_attn_processors))
    assert_clean(tiny_engine, before)


def test_unload_that_raises_is_lora_unload_failed_and_still_restores(tiny_engine, lora_files, monkeypatch):
    """Hostile round H1-F3: an exception from unload_lora_weights itself is reported as INTERNAL/lora_unload_failed
    (retire), and the attention processors are still put back."""
    before = n_params(tiny_engine)
    real_unload = tiny_engine.pipe.unload_lora_weights

    def broken_unload():
        raise RuntimeError("peft says no")

    monkeypatch.setattr(tiny_engine.pipe, "unload_lora_weights", broken_unload)
    try:
        with pytest.raises(JobError) as ei:
            run(tiny_engine, "instantid", lora=spec(lora_files["b1"]))
        assert (ei.value.code, ei.value.reason, ei.value.retire) == (ErrorCode.INTERNAL, "lora_unload_failed", True)
        now = tiny_engine.pipe.unet.attn_processors
        assert all(now[k] is tiny_engine._ip_attn_processors[k] for k in now)
        assert _has_tuner_layers(tiny_engine.pipe.unet)  # the LoRA is still in: exactly why the container retires
    finally:
        monkeypatch.undo()
        real_unload()
        tiny_engine.pipe.unet.set_attn_processor(dict(tiny_engine._ip_attn_processors))
    assert_clean(tiny_engine, before)


def test_an_error_inside_b_with_a_noop_unload_still_retires(tiny_engine, lora_files, monkeypatch):
    """The original error must not hide a leaked adapter."""
    before = n_params(tiny_engine)
    real_unload = tiny_engine.pipe.unload_lora_weights
    monkeypatch.setattr(tiny_engine.pipe, "unload_lora_weights", lambda: None)

    def on_step(done, total):
        raise RuntimeError("die")

    try:
        with pytest.raises(JobError) as ei:
            run(tiny_engine, "prompt_only", lora=spec(lora_files["b1"]), on_step=on_step)
        assert (ei.value.reason, ei.value.retire) == ("lora_unload_failed", True)
    finally:
        monkeypatch.undo()
        real_unload()
        tiny_engine.pipe.unet.set_attn_processor(dict(tiny_engine._ip_attn_processors))
    assert_clean(tiny_engine, before)


def test_offload_refuses_before_loading(tiny_engine, lora_files, monkeypatch):
    before = n_params(tiny_engine)
    loads: list[object] = []
    monkeypatch.setattr(tiny_engine, "offload", "group")
    monkeypatch.setattr(tiny_engine.pipe, "load_lora_weights", lambda *a, **k: loads.append(a))
    with pytest.raises(JobError) as ei:
        run(tiny_engine, "instantid", lora=spec(lora_files["b1"]))
    assert (ei.value.code, ei.value.reason) == (ErrorCode.VALIDATION_FAILED, "lora_needs_full_gpu")
    assert loads == []
    monkeypatch.undo()
    assert_clean(tiny_engine, before)


def test_adapter_name_is_fixed():
    assert LORA_ADAPTER == "clipcart_lora"
