"""Opt-in GPU check (`pytest -m gpu`, laptop only, ~3 min): prompt_only under group offload.

The real engine with offload="group", 768 px, 8 steps, one seed: instantid -> prompt_only -> instantid.
It is the feasibility gate for prompt_only on the 6 GB card: the plain pipeline shares the offloaded
modules, and the IP linears (skipped in prompt_only) must not break group-offload prefetching.

Asserts: finite outputs, the IP processors restored (same objects) with scale 0.5 after every call,
instantid A1 ~= A2 (mean |diff| < 1/255; no bitwise check on CUDA), prompt_only differs, and the
peak allocated VRAM stays under 5500 MB. Prints times, VRAM and ArcFace scores (-s to see them).
No DB, no storage, no network.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import pytest

pytestmark = [pytest.mark.gpu, pytest.mark.timeout(1800)]

FIXTURE_A = Path(__file__).resolve().parents[2] / "core" / "tests" / "fixtures" / "synthetic_face_a.webp"
PROMPT = "portrait photo of a person in a park, natural light"
SEED = 1234
STEPS = 8
SIZE = 768
PEAK_VRAM_LIMIT_MB = 5500


@pytest.fixture(scope="module")
def real():
    import torch

    from clipcart_core import weights
    from clipcart_core.engine import SdxlInstantIdEngine
    from clipcart_core.face import InsightFaceAnalyzer

    if not torch.cuda.is_available():
        pytest.skip("needs CUDA")
    models_dir = weights.default_models_dir()
    status = weights.check_ready(models_dir)
    if not status.ok:
        pytest.skip(f"models not ready in {models_dir}: {list(status.problems[:2])}")
    t0 = time.perf_counter()
    faces = InsightFaceAnalyzer(models_dir)
    engine = SdxlInstantIdEngine.load(models_dir, "cuda", dtype=torch.float16, offload="group")
    load_s = time.perf_counter() - t0
    return engine, faces, load_s


def _req(face_method: str):
    from clipcart_core.request import validate_request

    req = validate_request({"prompt": PROMPT, "seed": SEED,
                            "settings": {"steps": STEPS, "width": SIZE, "height": SIZE, "identityStrength": 0.8}})
    return req.model_copy(update={"face_method": face_method})


def _assert_restored(engine) -> None:
    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import IPAttnProcessor

    now = engine.pipe.unet.attn_processors
    assert all(now[k] is engine._ip_attn_processors[k] for k in now)
    assert {p.scale for p in now.values() if isinstance(p, IPAttnProcessor)} == {0.5}


def test_instantid_prompt_only_instantid_on_gpu(real):
    from clipcart_core.geometry import map_kps_to_canvas
    from clipcart_core.images import decode_rgb, encode_webp, to_uint8
    from clipcart_core.job import prepare_reference
    from clipcart_core.scoring import score_image
    from clipcart_core.timing import Deadline

    engine, faces, load_s = real
    prepared = prepare_reference(FIXTURE_A.read_bytes(), faces)
    kps = map_kps_to_canvas(prepared.face.kps, prepared.image.size, (SIZE, SIZE))

    runs = []
    outs = []
    for method in ("instantid", "prompt_only", "instantid"):
        t0 = time.perf_counter()
        img = engine.generate(_req(method), SEED, prepared.cond_emb_raw, kps, Deadline(900))
        secs = time.perf_counter() - t0
        assert img.shape == (SIZE, SIZE, 3) and np.isfinite(img).all()
        _assert_restored(engine)
        decoded = decode_rgb(encode_webp(to_uint8(img)))
        score = score_image(decoded, [prepared.score_emb_norm], faces)
        peak = int(engine.diagnostics().get("peakVramMb", 0))
        runs.append({"method": method, "seconds": round(secs, 1), "peakVramMb": peak,
                     "faceDetected": score.face_detected, "arcface": score.arcface})
        outs.append(img)

    print(json.dumps({"loadS": round(load_s, 1), "steps": STEPS, "size": SIZE, "runs": runs}))
    a1, b, a2 = outs
    assert float(np.abs(a1 - a2).mean()) < 1 / 255, "instantid must not change after a prompt_only call"
    assert float(np.abs(a1 - b).mean()) > 1 / 255, "prompt_only must differ from instantid"
    assert max(r["peakVramMb"] for r in runs) < PEAK_VRAM_LIMIT_MB
