"""(Adopted from the hostile test round, tester 3; uses the session tiny_engine.) Hostile tester 3: prompt_only on the tiny CPU pipeline (plan rule 2, section 1 engine.py, section 2).

Independent of the product's test_engine_prompt_only.py; attacks error paths and state leaks the
product tests do not cover (OOM / AcceleratorError inside the plain pipeline, input checks still
applied, negative prompt and guidance parity, scheduler isolation, many-call leak).
"""

from __future__ import annotations

import numpy as np
import pytest

from clipcart_core.errors import JobError
from clipcart_core.request import validate_request
from clipcart_core.timing import Deadline

pytestmark = [pytest.mark.tiny]

KPS64 = np.array([[20, 24], [44, 24], [32, 34], [24, 46], [40, 46]], dtype=np.float32)
PROMPT = "the portrait photo"


def treq(face_method="instantid", negative=None, **settings):
    raw = {"prompt": PROMPT, "seed": 1, "settings": {"steps": 2, **settings}}
    if negative is not None:
        raw["negativePrompt"] = negative
    req = validate_request(raw)
    return req.model_copy(update={"face_method": face_method,
                                  "settings": req.settings.model_copy(update={"width": 64, "height": 64})})


def emb(seed=0):
    return (np.random.default_rng(seed).standard_normal(512) * 20.0).astype(np.float32)


def gen(engine, req, seed=5, e=None, kps=None, deadline=None, on_step=None):
    return engine.generate(req, seed, emb() if e is None else e, KPS64 if kps is None else kps,
                           deadline or Deadline(600), on_step)


def ip_installed(engine) -> bool:
    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import IPAttnProcessor

    return any(isinstance(p, IPAttnProcessor) for p in engine.pipe.unet.attn_processors.values())


def assert_restored(engine):
    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import IPAttnProcessor

    now = engine.pipe.unet.attn_processors
    assert set(now) == set(engine._ip_attn_processors)
    for k, p in now.items():
        assert p is engine._ip_attn_processors[k], k
    assert {p.scale for p in now.values() if isinstance(p, IPAttnProcessor)} == {0.5}


def fresh_plain(tmp_path, **call):
    import torch

    import tiny_pipeline

    p = tiny_pipeline.build_plain_sdxl_pipeline(tmp_path / "fresh", seed=0)
    p.set_progress_bar_config(disable=True)
    seed = call.pop("seed")
    return p(prompt=PROMPT, num_inference_steps=2, width=64, height=64,
             generator=torch.Generator("cpu").manual_seed(seed), output_type="np", **call).images[0].astype(np.float32)


def test_prompt_only_with_negative_prompt_and_guidance_equals_plain_sdxl(tiny_engine, tmp_path):
    # Rule 2: bit-for-bit plain SDXL output (negative prompt and guidance must be passed through).
    req = treq("prompt_only", negative="blurry", guidanceScale=7.5)
    got = gen(tiny_engine, req, seed=11)
    want = fresh_plain(tmp_path, seed=11, negative_prompt="blurry", guidance_scale=7.5)
    assert np.array_equal(got, want)
    assert_restored(tiny_engine)


def test_prompt_only_still_checks_identity_inputs(tiny_engine):
    # Section 2: cond_emb_raw and kps are still checked; nothing is swapped when the check fails.
    with pytest.raises(ValueError):
        gen(tiny_engine, treq("prompt_only"), e=np.zeros(10, dtype=np.float32))
    bad = emb()
    bad[3] = np.nan
    with pytest.raises(ValueError):
        gen(tiny_engine, treq("prompt_only"), e=bad)
    with pytest.raises(ValueError):
        gen(tiny_engine, treq("prompt_only"), kps=np.zeros((4, 2), dtype=np.float32))
    assert_restored(tiny_engine)


def test_prompt_only_ignores_keypoints(tiny_engine):
    req = treq("prompt_only")
    a = gen(tiny_engine, req, seed=3)
    b = gen(tiny_engine, req, seed=3, kps=KPS64[::-1].copy() + 3.0)
    assert np.array_equal(a, b)


def test_prompt_only_reports_steps(tiny_engine):
    seen = []
    gen(tiny_engine, treq("prompt_only"), on_step=lambda d, t: seen.append((d, t)))
    assert seen == [(1, 2), (2, 2)]


def _raise_in_step(engine, exc_factory):
    swapped = []

    def on_step(d, t):
        swapped.append(not ip_installed(engine))
        raise exc_factory()

    return swapped, on_step


def test_oom_inside_prompt_only_is_classified_and_restores(tiny_engine):
    # Section 1 engine.py: both branches share the existing except OutOfMemoryError.
    import torch

    swapped, on_step = _raise_in_step(tiny_engine, lambda: torch.OutOfMemoryError("fake oom"))
    with pytest.raises(JobError) as ei:
        gen(tiny_engine, treq("prompt_only"), on_step=on_step)
    d = ei.value.to_dict()
    assert (d["code"], d["reason"]) == ("GPU_OUT_OF_MEMORY", "cuda_oom")
    assert swapped == [True]
    assert_restored(tiny_engine)


def test_accelerator_error_inside_prompt_only_is_cuda_error_and_restores(tiny_engine):
    import torch

    swapped, on_step = _raise_in_step(tiny_engine, lambda: torch.AcceleratorError("illegal address"))
    with pytest.raises(JobError) as ei:
        gen(tiny_engine, treq("prompt_only"), on_step=on_step)
    d = ei.value.to_dict()
    assert (d["code"], d["reason"]) == ("INTERNAL", "cuda_error")
    assert ei.value.retire is True
    assert swapped == [True]
    assert_restored(tiny_engine)


def test_expired_deadline_before_prompt_only_is_timeout_with_zero_steps(tiny_engine):
    t = [0.0]
    dl = Deadline(10, clock=lambda: t[0])
    t[0] = 100.0
    with pytest.raises(JobError) as ei:
        gen(tiny_engine, treq("prompt_only"), deadline=dl)
    d = ei.value.to_dict()
    assert (d["code"], d["reason"]) == ("TIMEOUT", "soft_deadline")
    assert d["details"] == {"stepsDone": 0, "steps": 2}
    assert_restored(tiny_engine)


def test_ip_scale_after_high_strength_instantid_then_prompt_only(tiny_engine):
    # The finally resets the IP scale whatever ran; prompt_only must not inherit 1.5.
    gen(tiny_engine, treq("instantid", identityStrength=1.5))
    assert_restored(tiny_engine)
    gen(tiny_engine, treq("prompt_only"))
    assert_restored(tiny_engine)


def test_plain_pipeline_scheduler_is_fresh_and_shares_modules(tiny_engine):
    plain = tiny_engine._plain_pipeline()
    assert plain.scheduler is not tiny_engine.pipe.scheduler
    assert type(plain.scheduler) is type(tiny_engine.pipe.scheduler)
    assert dict(plain.scheduler.config) == dict(tiny_engine.pipe.scheduler.config)
    for name in ("unet", "vae", "text_encoder", "text_encoder_2", "tokenizer", "tokenizer_2"):
        assert getattr(plain, name) is getattr(tiny_engine.pipe, name), name
    assert tiny_engine._plain_pipeline() is plain


def test_instantid_unchanged_after_many_prompt_only_calls(tiny_engine):
    # Rule 2 / test 2 idea extended: A, B x3 (different seeds), A gives A1 == A2.
    a1 = gen(tiny_engine, treq("instantid", identityStrength=0.8), seed=21)
    for s in (1, 2, 3):
        gen(tiny_engine, treq("prompt_only", negative="ugly"), seed=s)
    a2 = gen(tiny_engine, treq("instantid", identityStrength=0.8), seed=21)
    assert np.array_equal(a1, a2)
    assert_restored(tiny_engine)


def test_prompt_only_after_an_instantid_error_is_still_plain(tiny_engine, tmp_path):
    def boom(d, t):
        raise RuntimeError("boom")

    with pytest.raises(RuntimeError):
        gen(tiny_engine, treq("instantid"), on_step=boom)
    got = gen(tiny_engine, treq("prompt_only", guidanceScale=5.0), seed=13)
    want = fresh_plain(tmp_path, seed=13, guidance_scale=5.0)
    assert np.array_equal(got, want)
    assert_restored(tiny_engine)


@pytest.mark.parametrize(("guidance", "steps"), [(1.0, 1), (15.0, 3)])
def test_prompt_only_equals_plain_sdxl_at_guidance_and_step_edges(tiny_engine, tmp_path, guidance, steps):
    import torch

    import tiny_pipeline

    req = treq("prompt_only", guidanceScale=guidance)
    req = req.model_copy(update={"settings": req.settings.model_copy(update={"steps": steps})})
    got = gen(tiny_engine, req, seed=17)
    p = tiny_pipeline.build_plain_sdxl_pipeline(tmp_path / "fresh", seed=0)
    p.set_progress_bar_config(disable=True)
    want = p(prompt=PROMPT, num_inference_steps=steps, guidance_scale=guidance, width=64, height=64,
             generator=torch.Generator("cpu").manual_seed(17), output_type="np").images[0].astype(np.float32)
    assert np.array_equal(got, want)
    assert_restored(tiny_engine)
