"""A7: vendored pipeline (byte-identical) + SdxlInstantIdEngine on a tiny-random CPU pipeline.

This is the free drift test (R-14): real diffusers/transformers/torch pins, the UNMODIFIED vendored
InstantID file, our engine code, 2 steps at 64x64 on CPU. No network, no weights.
"""

from __future__ import annotations

import hashlib
import pickle
from pathlib import Path

import numpy as np
import pytest

from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.request import validate_request
from clipcart_core.timing import Deadline

pytestmark = [pytest.mark.tiny, pytest.mark.timeout(180)]

VENDORED = Path(__file__).resolve().parents[1] / "src" / "clipcart_core" / "vendor" / "pipeline_stable_diffusion_xl_instantid.py"
VENDORED_SHA256 = "96d2f5aeba0f0f5ee7e9ea6612d14b0a5c99150129e68f5b4c192a96596f511a"
KPS64 = np.array([[20, 24], [44, 24], [32, 34], [24, 46], [40, 46]], dtype=np.float32)


def tiny_req(**settings):
    base = {"prompt": "the portrait photo", "seed": 1, "settings": {"steps": 2, **settings}}
    req = validate_request(base)
    # The contract only allows 768..1216; the tiny model runs at 64x64 (validation is not under test here).
    return req.model_copy(update={"settings": req.settings.model_copy(update={"width": 64, "height": 64})})


def emb(seed=0, scale=20.0):
    return (np.random.default_rng(seed).standard_normal(512) * scale).astype(np.float32)


def ip_scales(engine):
    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import IPAttnProcessor

    return {p.scale for p in engine.pipe.unet.attn_processors.values() if isinstance(p, IPAttnProcessor)}


# ------------------------------------------------------------------ vendored file
def test_vendored_file_is_byte_identical():
    data = VENDORED.read_bytes()
    assert hashlib.sha256(data).hexdigest() == VENDORED_SHA256
    assert data.count(b"\n") == 1066 and b"\r\n" not in data
    assert data.startswith(b"# Copyright 2025 The InstantX Team.")


def test_gitattributes_keeps_vendor_bytes():
    ga = (Path(__file__).resolve().parents[3] / ".gitattributes").read_text(encoding="utf-8")
    assert "ai_worker/core/src/clipcart_core/vendor/*.py -text" in ga


def test_vendored_pipeline_needs_the_signature_adapter(tiny_root, tiny_ip_checkpoint):
    """Documents the drift the adapter fixes: the raw vendored class fails on diffusers 0.43.0.
    If this ever passes, diffusers fixed the positional mismatch and the adapter can go."""
    import tiny_pipeline

    pipe = tiny_pipeline.build_instantid_pipeline(tiny_root / "raw", raw_vendored=True)
    pipe.load_ip_adapter_instantid(str(tiny_ip_checkpoint))
    pipe.set_progress_bar_config(disable=True)
    from PIL import Image

    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import draw_kps

    with pytest.raises(TypeError, match="controlnet_conditioning_scale"):
        pipe(prompt="x", image_embeds=emb(), image=draw_kps(Image.new("RGB", (64, 64)), KPS64),
             controlnet_conditioning_scale=0.8, num_inference_steps=1, width=64, height=64, output_type="np")


# ------------------------------------------------------------------ C5
def test_draw_kps_rgb_colours():
    from PIL import Image

    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import draw_kps

    kps = np.array([[100, 100], [300, 100], [200, 200], [120, 300], [280, 300]], dtype=np.float32)
    img = draw_kps(Image.new("RGB", (400, 400)), kps)
    assert img.mode == "RGB" and img.size == (400, 400)
    arr = np.asarray(img)
    assert tuple(arr[100, 100]) == (255, 0, 0)  # keypoint 0 is RED in RGB (no BGR here)
    assert tuple(arr[100, 300]) == (0, 255, 0)
    assert tuple(arr[200, 200]) == (0, 0, 255)


# ------------------------------------------------------------------ tiny InstantID through the engine
def test_tiny_generate_finite_shape_deterministic(tiny_engine):
    req = tiny_req()
    a = tiny_engine.generate(req, 1, emb(), KPS64, Deadline(600))
    b = tiny_engine.generate(req, 1, emb(), KPS64, Deadline(600))
    assert a.shape == (64, 64, 3) and a.dtype == np.float32
    assert np.isfinite(a).all() and a.min() >= 0 and a.max() <= 1
    assert np.array_equal(a, b)
    c = tiny_engine.generate(req, 2, emb(), KPS64, Deadline(600))
    assert not np.array_equal(a, c)


def test_tiny_seed_max(tiny_engine):
    out = tiny_engine.generate(tiny_req(), 2**63 - 1, emb(), KPS64, Deadline(600))
    assert np.isfinite(out).all()


def test_tiny_guidance_one_no_cfg(tiny_engine):
    out = tiny_engine.generate(tiny_req(guidanceScale=1.0), 3, emb(), KPS64, Deadline(600))
    assert out.shape == (64, 64, 3) and np.isfinite(out).all()


def test_tiny_negative_prompt(tiny_engine):
    req = validate_request({"prompt": "the photo", "negativePrompt": "blurry", "settings": {"steps": 2}})
    req = req.model_copy(update={"settings": req.settings.model_copy(update={"width": 64, "height": 64})})
    assert np.isfinite(tiny_engine.generate(req, 4, emb(), KPS64, Deadline(600))).all()


def test_tiny_aba_no_state_leak(tiny_engine):
    a1 = tiny_engine.generate(tiny_req(identityStrength=0.8), 5, emb(), KPS64, Deadline(600))
    assert ip_scales(tiny_engine) == {0.5}
    b = tiny_engine.generate(tiny_req(identityStrength=0.0), 5, emb(), KPS64, Deadline(600))
    assert ip_scales(tiny_engine) == {0.5}
    a2 = tiny_engine.generate(tiny_req(identityStrength=0.8), 5, emb(), KPS64, Deadline(600))
    assert np.array_equal(a1, a2)
    assert not np.array_equal(a1, b), "identityStrength must change the output"


def test_tiny_identity_embedding_matters(tiny_engine):
    a = tiny_engine.generate(tiny_req(identityStrength=1.0), 6, emb(0), KPS64, Deadline(600))
    b = tiny_engine.generate(tiny_req(identityStrength=1.0), 6, emb(1), KPS64, Deadline(600))
    assert not np.array_equal(a, b)


def test_tiny_soft_deadline_and_scale_reset(tiny_engine):
    now = [0.0]

    def clock():
        return now[0]

    d = Deadline(270, clock=clock)
    steps = []

    def on_step(done, total):
        steps.append((done, total))
        now[0] = 271.0  # the clock passes the soft deadline during step 1

    with pytest.raises(JobError) as ei:
        tiny_engine.generate(tiny_req(steps=2, identityStrength=1.2), 7, emb(), KPS64, d, on_step)
    e = ei.value
    assert (e.code, e.reason, e.retryable, e.retire) == (ErrorCode.TIMEOUT, "soft_deadline", True, False)
    assert e.details == {"stepsDone": 1, "steps": 2}
    assert steps == [(1, 2)]
    assert ip_scales(tiny_engine) == {0.5}


def test_tiny_prompt_warning(tiny_engine):
    assert tiny_engine.prompt_warnings(tiny_req()) == []
    long_req = validate_request({"prompt": " ".join(["a"] * 80)})
    assert tiny_engine.prompt_warnings(long_req) == ["prompt_truncated_77_tokens"]


def test_tiny_input_checks(tiny_engine):
    with pytest.raises(ValueError):
        tiny_engine.generate(tiny_req(), 1, np.zeros(128, np.float32), KPS64, Deadline(600))
    with pytest.raises(ValueError):
        tiny_engine.generate(tiny_req(), 1, emb(), KPS64[:3], Deadline(600))
    with pytest.raises(ValueError):
        tiny_engine.generate(tiny_req(), 1, np.full(512, np.nan, np.float32), KPS64, Deadline(600))


def test_processor_restore_matches_fresh_unpatched_sdxl(tiny_engine, tiny_root):
    """Restoring the load-time processor snapshot gives bitwise-equal output to a fresh, never-patched
    tiny SDXL pipeline (protects M4 prompt_only: IP processors would cut the last 16 text tokens)."""
    import torch
    from diffusers import EulerDiscreteScheduler, StableDiffusionXLPipeline

    import tiny_pipeline

    p = tiny_engine.pipe
    shared = StableDiffusionXLPipeline(
        vae=p.vae, text_encoder=p.text_encoder, text_encoder_2=p.text_encoder_2, tokenizer=p.tokenizer,
        tokenizer_2=p.tokenizer_2, unet=p.unet, scheduler=EulerDiscreteScheduler.from_config(p.scheduler.config),
        add_watermarker=False,
    )
    shared.set_progress_bar_config(disable=True)
    fresh = tiny_pipeline.build_plain_sdxl_pipeline(tiny_root / "fresh", seed=0)
    fresh.set_progress_bar_config(disable=True)
    kw = {"prompt": "the portrait photo", "num_inference_steps": 2, "width": 64, "height": 64, "output_type": "np"}

    want = fresh(generator=torch.Generator("cpu").manual_seed(9), **kw).images[0]
    with tiny_engine.base_processors():
        got = shared(generator=torch.Generator("cpu").manual_seed(9), **kw).images[0]
    assert np.array_equal(got, want)
    # Without the restore, the patched processors change the result (proves the restore matters).
    patched = shared(generator=torch.Generator("cpu").manual_seed(9), **kw).images[0]
    assert not np.array_equal(patched, want)
    # And the IP processors are back after the context.
    assert ip_scales(tiny_engine) == {0.5}


class _Evil:
    def __init__(self, marker: Path):
        self.marker = marker

    def __reduce__(self):
        import os

        return (os.makedirs, (str(self.marker),))


def test_malicious_pickle_refused_on_vendored_load_path(tmp_path, tiny_root):
    import torch

    import tiny_pipeline

    marker = tmp_path / "PWNED"
    evil = tmp_path / "ip-adapter.bin"
    torch.save({"image_proj": _Evil(marker), "ip_adapter": {}}, str(evil))
    pipe = tiny_pipeline.build_instantid_pipeline(tiny_root / "evil")
    with pytest.raises(pickle.UnpicklingError):
        pipe.load_ip_adapter_instantid(str(evil))  # vendored torch.load(path, map_location="cpu")
    assert not marker.exists()


class _ExplodingPipe:
    """Stands in for the pipeline to drive the engine's error classification by exception TYPE."""

    def __init__(self, exc):
        self.exc = exc
        self.scales = []

    def set_ip_adapter_scale(self, s):
        self.scales.append(s)

    def __call__(self, **kw):
        raise self.exc


def _engine_with(exc):
    from clipcart_core.engine import SdxlInstantIdEngine

    eng = SdxlInstantIdEngine.__new__(SdxlInstantIdEngine)
    eng.pipe, eng.device = _ExplodingPipe(exc), "cpu"
    return eng


def test_engine_oom_and_accelerator_by_type():
    import torch

    eng = _engine_with(torch.OutOfMemoryError("whatever text"))
    with pytest.raises(JobError) as ei:
        eng.generate(tiny_req(identityStrength=1.1), 1, emb(), KPS64, Deadline(600))
    assert (ei.value.code, ei.value.reason) == (ErrorCode.GPU_OUT_OF_MEMORY, "cuda_oom")
    assert eng.pipe.scales == [1.1, 0.5]  # set, then reset in finally

    eng = _engine_with(torch.AcceleratorError("illegal memory access"))
    with pytest.raises(JobError) as ei:
        eng.generate(tiny_req(), 1, emb(), KPS64, Deadline(600))
    assert (ei.value.code, ei.value.reason) == (ErrorCode.INTERNAL, "cuda_error")

    eng = _engine_with(RuntimeError("CUDA out of memory"))  # message text never classifies
    with pytest.raises(RuntimeError):
        eng.generate(tiny_req(), 1, emb(), KPS64, Deadline(600))
    assert eng.pipe.scales[-1] == 0.5
