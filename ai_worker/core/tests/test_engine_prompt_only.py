"""prompt_only on the tiny-random CPU pipeline: plain SDXL over the SAME modules, with the
load-time attention processors swapped in for the call and always put back.

No network, no weights: 64x64, 2 steps. Uses the session `tiny_engine` (shared with
test_engine_tiny.py), so every test here also checks that it leaves the engine as it found it.
"""

from __future__ import annotations

import numpy as np
import pytest

from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.request import validate_request
from clipcart_core.timing import Deadline

pytestmark = [pytest.mark.tiny, pytest.mark.timeout(240)]

KPS64 = np.array([[20, 24], [44, 24], [32, 34], [24, 46], [40, 46]], dtype=np.float32)
PROMPT = "the portrait photo"


def tiny_req(face_method: str = "instantid", **settings):
    base = {"prompt": PROMPT, "seed": 1, "settings": {"steps": 2, **settings}}
    req = validate_request(base)
    # The contract only allows 768..1216; the tiny model runs at 64x64. face_method is set by copy so
    # this file does not depend on what validation allows.
    return req.model_copy(
        update={
            "face_method": face_method,
            "settings": req.settings.model_copy(update={"width": 64, "height": 64}),
        }
    )


def emb(seed=0, scale=20.0):
    return (np.random.default_rng(seed).standard_normal(512) * scale).astype(np.float32)


def ip_procs_installed(engine) -> bool:
    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import IPAttnProcessor

    return any(isinstance(p, IPAttnProcessor) for p in engine.pipe.unet.attn_processors.values())


def assert_ip_restored(engine) -> None:
    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import IPAttnProcessor

    now = engine.pipe.unet.attn_processors
    assert set(now) == set(engine._ip_attn_processors)
    for name, proc in now.items():
        assert proc is engine._ip_attn_processors[name], name
    assert {p.scale for p in now.values() if isinstance(p, IPAttnProcessor)} == {0.5}


def gen(engine, req, seed=5, e=None, deadline=None, on_step=None):
    return engine.generate(req, seed, emb() if e is None else e, KPS64, deadline or Deadline(600), on_step)


# ------------------------------------------------------------------ 1. equals plain SDXL
def test_prompt_only_equals_fresh_plain_sdxl(tiny_engine, tmp_path):
    import torch

    import tiny_pipeline

    req = tiny_req("prompt_only", guidanceScale=5.0)
    got = gen(tiny_engine, req, seed=9)
    fresh = tiny_pipeline.build_plain_sdxl_pipeline(tmp_path / "fresh", seed=0)
    fresh.set_progress_bar_config(disable=True)
    want = fresh(
        prompt=PROMPT, num_inference_steps=2, guidance_scale=5.0, width=64, height=64,
        generator=torch.Generator("cpu").manual_seed(9), output_type="np",
    ).images[0]
    assert got.dtype == np.float32 and got.shape == (64, 64, 3)
    assert np.array_equal(got, want.astype(np.float32))
    assert_ip_restored(tiny_engine)


# ------------------------------------------------------------------ 2./3. no leak between methods
def test_aba_instantid_prompt_only_instantid(tiny_engine):
    a1 = gen(tiny_engine, tiny_req(identityStrength=0.8))
    assert_ip_restored(tiny_engine)
    b = gen(tiny_engine, tiny_req("prompt_only"))
    assert_ip_restored(tiny_engine)
    a2 = gen(tiny_engine, tiny_req(identityStrength=0.8))
    assert_ip_restored(tiny_engine)
    assert np.array_equal(a1, a2)
    assert not np.array_equal(a1, b)


def test_bab_prompt_only_instantid_prompt_only(tiny_engine):
    b1 = gen(tiny_engine, tiny_req("prompt_only"))
    a = gen(tiny_engine, tiny_req(identityStrength=0.8))
    b2 = gen(tiny_engine, tiny_req("prompt_only"))
    assert np.array_equal(b1, b2)
    assert not np.array_equal(a, b1)
    assert_ip_restored(tiny_engine)


# ------------------------------------------------------------------ 4. not "IP 0 + ControlNet 0"
def test_prompt_only_is_not_instantid_at_strength_zero(tiny_engine):
    """The IP processors drop the last 16 text tokens even at scale 0, so strength 0 is not plain SDXL."""
    b = gen(tiny_engine, tiny_req("prompt_only"))
    z = gen(tiny_engine, tiny_req(identityStrength=0.0))
    assert not np.array_equal(b, z)


# ------------------------------------------------------------------ 5. identity inputs ignored
def test_prompt_only_ignores_identity_inputs(tiny_engine):
    x = gen(tiny_engine, tiny_req("prompt_only", identityStrength=0.0), e=emb(0))
    y = gen(tiny_engine, tiny_req("prompt_only", identityStrength=1.5), e=emb(0))
    z = gen(tiny_engine, tiny_req("prompt_only", identityStrength=0.8), e=emb(1))
    assert np.array_equal(x, y) and np.array_equal(x, z)


# ------------------------------------------------------------------ 6. swap is real; restored on error
def _swap_seen(engine, seen: list):
    def on_step(done, total):
        seen.append(ip_procs_installed(engine))

    return on_step


def test_swap_happens_inside_the_call(tiny_engine):
    seen: list[bool] = []
    gen(tiny_engine, tiny_req("prompt_only"), on_step=_swap_seen(tiny_engine, seen))
    assert seen == [False, False]  # no IP processor during either step
    seen.clear()
    gen(tiny_engine, tiny_req(), on_step=_swap_seen(tiny_engine, seen))
    assert seen == [True, True]  # instantid keeps them
    assert_ip_restored(tiny_engine)


def test_soft_deadline_restores_processors(tiny_engine):
    now = [0.0]
    d = Deadline(270, clock=lambda: now[0])
    seen: list[bool] = []

    def on_step(done, total):
        seen.append(ip_procs_installed(tiny_engine))
        now[0] = 271.0  # the clock passes the soft deadline during step 1

    with pytest.raises(JobError) as ei:
        gen(tiny_engine, tiny_req("prompt_only"), deadline=d, on_step=on_step)
    e = ei.value
    assert (e.code, e.reason) == (ErrorCode.TIMEOUT, "soft_deadline")
    assert e.details == {"stepsDone": 1, "steps": 2}
    assert seen == [False]
    assert_ip_restored(tiny_engine)


def test_runtime_error_propagates_and_restores(tiny_engine):
    seen: list[bool] = []

    def on_step(done, total):
        seen.append(ip_procs_installed(tiny_engine))
        raise RuntimeError("boom")

    with pytest.raises(RuntimeError, match="boom"):
        gen(tiny_engine, tiny_req("prompt_only"), on_step=on_step)
    assert seen == [False]
    assert_ip_restored(tiny_engine)


def test_keyboard_interrupt_propagates_and_restores(tiny_engine):
    seen: list[bool] = []

    def on_step(done, total):
        seen.append(ip_procs_installed(tiny_engine))
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        gen(tiny_engine, tiny_req("prompt_only"), on_step=on_step)
    assert seen == [False]
    assert_ip_restored(tiny_engine)
    # The engine still works after the interrupt, for both methods.
    assert np.isfinite(gen(tiny_engine, tiny_req("prompt_only"))).all()
    assert np.isfinite(gen(tiny_engine, tiny_req())).all()


# ------------------------------------------------------------------ 7. shares weights
def test_plain_pipeline_shares_modules(tiny_engine):
    plain = tiny_engine._plain_pipeline()
    p = tiny_engine.pipe
    assert plain.unet is p.unet and plain.vae is p.vae
    assert plain.text_encoder is p.text_encoder and plain.text_encoder_2 is p.text_encoder_2
    assert plain.tokenizer is p.tokenizer and plain.tokenizer_2 is p.tokenizer_2
    assert plain.scheduler is not p.scheduler
    assert dict(plain.scheduler.config) == dict(p.scheduler.config)
    assert tiny_engine._plain_pipeline() is plain


# ------------------------------------------------------------------ 8. determinism
def test_prompt_only_deterministic_per_seed(tiny_engine):
    a = gen(tiny_engine, tiny_req("prompt_only"), seed=11)
    b = gen(tiny_engine, tiny_req("prompt_only"), seed=11)
    c = gen(tiny_engine, tiny_req("prompt_only"), seed=12)
    assert np.isfinite(a).all() and a.min() >= 0 and a.max() <= 1
    assert np.array_equal(a, b)
    assert not np.array_equal(a, c)
