"""T2 (opt-in, free): real face models and real weights on the laptop CPU.

    uv run --frozen pytest -m localmodels

Needs `clipcart-m0 fetch-local --with-diffusion` (models in %LOCALAPPDATA%\\clipcart\\models) and the
committed fixtures (core/tests/fixtures). Without them these tests SKIP with a reason. The socket
guard stays on: nothing here touches the network.
"""

from __future__ import annotations

import io

import numpy as np
import pytest
from PIL import Image

from clipcart_core import face as face_mod
from clipcart_core import weights as w
from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.face import InsightFaceAnalyzer, l2_normalize
from clipcart_core.images import decode_rgb, encode_webp, load_reference
from clipcart_core.job import prepare_reference
from clipcart_core.scoring import cosine, score_image

pytestmark = [pytest.mark.localmodels, pytest.mark.timeout(900)]


@pytest.fixture(scope="module")
def analyzer(local_models):
    return InsightFaceAnalyzer(local_models, threads=2)


@pytest.fixture(scope="module")
def fx(fixture_paths):
    return {k: p.read_bytes() for k, p in fixture_paths.items()}


@pytest.fixture(scope="module")
def ref_a(fx, analyzer):
    return prepare_reference(fx["a"], analyzer)


@pytest.fixture(scope="module")
def ref_b(fx, analyzer):
    return prepare_reference(fx["b"], analyzer)


def _webp(rgb: np.ndarray) -> bytes:
    return encode_webp(np.ascontiguousarray(rgb))


def _iou(a, b) -> float:
    x1, y1 = max(a[0], b[0]), max(a[1], b[1])
    x2, y2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    area = lambda r: (r[2] - r[0]) * (r[3] - r[1])  # noqa: E731
    return inter / (area(a) + area(b) - inter)


# =================================================================== A11: models load, no fixture needed
def test_local_models_ready_and_pinned(local_models):
    status = w.check_ready(local_models)
    assert status.ok, status.problems
    for archive in w.MANIFEST.archives:
        for m in archive.members:
            assert m.sha256 is not None and len(m.sha256) == 64, m.dest  # pinned in A10
            assert (local_models / m.dest).stat().st_size == m.size


def test_face_preproc_pinned_in_manifest(analyzer):
    observed = analyzer.preprocessing()
    pinned = {name.removesuffix(".onnx"): (mean, std) for name, mean, std in w.MANIFEST.face_preproc}
    assert observed == pinned


def test_noise_image_has_no_face(analyzer):
    noise = np.random.default_rng(0).integers(0, 256, size=(768, 768, 3), dtype=np.uint8)
    assert analyzer.detect(noise) == []
    s = score_image(noise, [l2_normalize(np.ones(512))], analyzer)
    assert s.face_detected is False and s.arcface is None


def test_resampler_forward_fp32_on_raw_embedding(local_models, ref_a):
    """The real InstantID image-projection weights (from ip-adapter.bin via weights_only torch.load)
    turn a RAW glintr100 embedding into 16 tokens of the SDXL cross-attention width."""
    import torch

    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import Resampler

    state = torch.load(str(local_models / "instantid" / "ip-adapter.bin"), map_location="cpu")  # weights_only default
    model = Resampler(dim=1280, depth=4, dim_head=64, heads=20, num_queries=16, embedding_dim=512, output_dim=2048,
                      ff_mult=4).eval()
    model.load_state_dict(state["image_proj"])
    model = model.float()
    raw = torch.from_numpy(ref_a.cond_emb_raw.astype(np.float32)).reshape(1, 1, 512)
    with torch.no_grad():
        out = model(raw)
    assert tuple(out.shape) == (1, 16, 2048) and torch.isfinite(out).all()
    assert set(state) == {"image_proj", "ip_adapter"}


@pytest.mark.timeout(1800)
def test_real_weights_fp16_cpu_load_without_forward(local_models):
    """Catches missing files and state-dict key mismatches for free (no forward pass, ~10 GB RAM)."""
    import gc

    import torch

    from clipcart_core.engine import LOAD_TIME_IP_SCALE, SdxlInstantIdEngine
    from clipcart_core.vendor.pipeline_stable_diffusion_xl_instantid import IPAttnProcessor

    eng = SdxlInstantIdEngine.load(local_models, "cpu", "float16")
    try:
        p = eng.pipe
        assert p.unet.dtype == torch.float16 and p.controlnet.dtype == torch.float16 and p.vae.dtype == torch.float16
        assert p.unet.config.cross_attention_dim == 2048
        ip = [x for x in p.unet.attn_processors.values() if isinstance(x, IPAttnProcessor)]
        cross = [n for n in p.unet.attn_processors if n.endswith("attn2.processor")]
        assert len(ip) == len(cross) > 0
        assert {x.scale for x in ip} == {LOAD_TIME_IP_SCALE} and {x.num_tokens for x in ip} == {16}
        assert p.image_proj_model_in_features == 512
        assert not any(t.is_meta for t in p.unet.parameters())
        assert not any(t.is_meta for t in p.controlnet.parameters())
        assert len(eng.base_attn_processors) == len(p.unet.attn_processors)
        assert eng.prompt_warnings(_req("a portrait")) == []
        assert eng.prompt_warnings(_req(" ".join(["portrait"] * 90))) == ["prompt_truncated_77_tokens"]
    finally:
        del eng
        gc.collect()


def _req(prompt: str):
    from clipcart_core.request import validate_request

    return validate_request({"prompt": prompt})


# =================================================================== A13: with fixtures
def test_fixture_a_one_clear_face(fx, analyzer):
    for key in ("a", "b"):
        ref = load_reference(fx[key])
        faces = analyzer.detect(ref.rgb)
        assert len(faces) == 1, key
        assert faces[0].det_score >= 0.8 and faces[0].short_side >= 128, key


def test_self_similarity(fx, analyzer, ref_a):
    # Re-encode A once more (another WebP q=90 generation) and score it against A.
    again = decode_rgb(_webp(load_reference(fx["a"]).rgb))
    s = score_image(again, [ref_a.score_emb_norm], analyzer)
    assert s.face_detected and s.arcface >= 0.99


def test_a_vs_b_low(fx, analyzer, ref_a, ref_b):
    assert cosine(ref_a.score_emb_norm, ref_b.score_emb_norm) < 0.3
    s = score_image(load_reference(fx["b"]).rgb, [ref_a.score_emb_norm], analyzer)
    assert s.arcface < 0.3


def test_horizontal_flip_of_a_scores_high(fx, analyzer, ref_a, ref_b):
    flipped = np.ascontiguousarray(load_reference(fx["a"]).rgb[:, ::-1])
    s = score_image(flipped, [ref_a.score_emb_norm], analyzer)
    ab = cosine(ref_a.score_emb_norm, ref_b.score_emb_norm)
    assert s.face_detected and s.arcface >= 0.6 and s.arcface > ab + 0.3


def test_raw_vs_normalized(ref_a):
    raw_norm = float(np.linalg.norm(ref_a.cond_emb_raw))
    assert raw_norm > 5.0  # RAW glintr100 (InstantID conditioning) is far from unit length
    assert float(np.linalg.norm(ref_a.score_emb_norm)) == pytest.approx(1.0, abs=1e-5)
    with pytest.raises(ValueError):
        cosine(ref_a.cond_emb_raw, ref_a.score_emb_norm)


def test_channel_probe_swap_matters_and_is_applied_once(fx, analyzer, monkeypatch):
    rgb = load_reference(fx["a"]).rgb
    good = analyzer.detect(rgb)[0]
    good_raw = analyzer.cond_embedding_raw(rgb, good)
    # Exactly one swap: our analyzer == calling the insightface models directly on rgb[..., ::-1].
    bgr = np.ascontiguousarray(rgb[..., ::-1])
    direct = analyzer._cond.get(bgr, analyzer._iface(good)).reshape(-1)
    assert cosine(l2_normalize(direct), l2_normalize(good_raw)) > 0.99999
    # Without the C3 swap the numbers change: lower det_score or a different embedding.
    monkeypatch.setattr(face_mod, "_to_bgr", lambda x: np.ascontiguousarray(x))
    swapped_faces = analyzer.detect(rgb)
    if not swapped_faces:
        return
    no_swap = swapped_faces[0]
    no_swap_raw = analyzer.cond_embedding_raw(rgb, no_swap)
    cos = cosine(l2_normalize(no_swap_raw), l2_normalize(good_raw))
    assert no_swap.det_score < good.det_score or cos < 0.999, (no_swap.det_score, good.det_score, cos)


def test_cross_check_against_official_face_analysis(fx, analyzer, local_models):
    """Our adapter must match insightface's own FaceAnalysis fed BGR, as in the InstantID README."""
    from insightface.app import FaceAnalysis

    # A directory path for `name` loads in place and never triggers insightface's auto-download.
    app = FaceAnalysis(name=str(local_models / "insightface" / "models" / "antelopev2"),
                       allowed_modules=["detection", "recognition"], providers=["CPUExecutionProvider"])
    app.prepare(ctx_id=-1, det_size=(640, 640))
    rgb = load_reference(fx["a"]).rgb
    official = app.get(np.ascontiguousarray(rgb[..., ::-1]))
    ours = analyzer.detect(rgb)
    assert len(official) == len(ours) == 1
    o, f = official[0], ours[0]
    assert _iou(o.bbox, f.bbox) > 0.99
    assert np.abs(np.asarray(o.kps) - f.kps).max() < 1.0
    ours_raw = analyzer.cond_embedding_raw(rgb, f)
    assert cosine(l2_normalize(o.embedding), l2_normalize(ours_raw)) > 0.9999


def test_two_face_collage_picks_largest_with_warning(fx, analyzer):
    a = Image.fromarray(load_reference(fx["a"]).rgb)
    b = Image.fromarray(load_reference(fx["b"]).rgb).resize((384, 384), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (1200, 800), (200, 200, 200))
    canvas.paste(a.resize((700, 700), Image.Resampling.LANCZOS), (20, 50))
    canvas.paste(b, (780, 200))
    buf = io.BytesIO()
    canvas.save(buf, format="PNG")
    prep = prepare_reference(buf.getvalue(), analyzer)
    assert prep.face_count == 2 and "multiple_faces_in_reference" in prep.warnings
    cx = (prep.face.bbox[0] + prep.face.bbox[2]) / 2
    assert cx < 720  # the larger face (A, on the left) is the one used


def test_shrunken_face_is_13(fx, analyzer):
    a = Image.fromarray(load_reference(fx["a"]).rgb)
    face = analyzer.detect(np.asarray(a))[0]
    scale = 40.0 / face.short_side  # face becomes ~40 px: under the 64 px minimum
    small = a.resize((max(1, round(a.width * scale)), max(1, round(a.height * scale))), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (512, 512), (200, 200, 200))
    canvas.paste(small, (200, 200))
    buf = io.BytesIO()
    canvas.save(buf, format="PNG")
    with pytest.raises(JobError) as ei:
        prepare_reference(buf.getvalue(), analyzer)
    assert ei.value.code is ErrorCode.NO_FACE_IN_REFERENCE
    assert ei.value.details["cause"] in ("too_small", "none")


def test_blank_reference_is_13(analyzer):
    buf = io.BytesIO()
    Image.new("RGB", (512, 512), (128, 128, 128)).save(buf, format="PNG")
    with pytest.raises(JobError) as ei:
        prepare_reference(buf.getvalue(), analyzer)
    assert ei.value.details == {"cause": "none"}


def test_onnx_results_identical_across_runs(fx, local_models):
    rgb = load_reference(fx["a"]).rgb
    outs = []
    for _ in range(2):
        an = InsightFaceAnalyzer(local_models, threads=2)
        f = an.detect(rgb)[0]
        outs.append((f.bbox, f.kps, f.det_score, an.cond_embedding_raw(rgb, f), an.score_embedding_norm(rgb, f)))
    for x, y in zip(outs[0], outs[1], strict=True):
        assert np.array_equal(np.asarray(x), np.asarray(y))
