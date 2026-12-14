"""T2 (opt-in, free): photo analysis with the REAL CPU face models on the synthetic fixtures.

    uv run --frozen pytest -m localmodels core/tests/test_photo_analysis_localmodels.py -s

Needs the face models in %LOCALAPPDATA%\\clipcart\\models and the committed fixtures; skips otherwise.

Measured on the laptop (onnxruntime CPU, 2 threads), recorded here because BLUR_MIN was calibrated
on them (contrast-normalized sharpness, see photo_analysis.BLUR_MIN):
    A 86, A darker 0.5x 90, A GaussianBlur r=1.5 36 / r=2 25 / r=2.5 17   -> BLUR_MIN = 30
    B 301, B r=2.5 97 (B's face is 1.6x larger, so the same radius blurs it less at 112 px)
    w600k_r50 cosines: A vs mirrored/cropped/darker A 0.94-1.00; A vs B 0.04-0.08 (T_PAIR 0.30).
    ~0.6 s per photo.
"""

from __future__ import annotations

import io
import os
from datetime import datetime
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageEnhance, ImageFilter

from clipcart_core import photo_analysis as pa
from clipcart_core import photo_set as ps
from clipcart_core.face import InsightFaceAnalyzer
from clipcart_core.images import load_reference
from clipcart_core.job import prepare_reference

pytestmark = [pytest.mark.localmodels, pytest.mark.timeout(900)]

# Resolved at import (collection) time, before any test points CLIPCART_MODELS_DIR at an empty dir;
# same rule as ai_worker/conftest.py. Only the face models are needed (not the diffusion weights).
_ENV_MODELS = os.environ.get("CLIPCART_MODELS_DIR")
MODELS_DIR = Path(_ENV_MODELS) if _ENV_MODELS else Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "clipcart" / "models"


@pytest.fixture(scope="module")
def analyzer():
    from clipcart_core.face import face_models_present

    if not face_models_present(MODELS_DIR):
        pytest.skip(f"face models missing in {MODELS_DIR}")
    return InsightFaceAnalyzer(MODELS_DIR, threads=2)


@pytest.fixture(scope="module")
def imgs(fixture_paths) -> dict[str, Image.Image]:
    a = Image.fromarray(load_reference(fixture_paths["a"].read_bytes()).rgb)
    b = Image.fromarray(load_reference(fixture_paths["b"].read_bytes()).rgb)
    w, h = a.size
    return {
        "a": a,
        "b": b,
        "a_mirror": a.transpose(Image.Transpose.FLIP_LEFT_RIGHT),
        "a_crop90": a.crop((int(w * 0.05), int(h * 0.05), int(w * 0.95), int(h * 0.95))),
        "a_bright08": ImageEnhance.Brightness(a).enhance(0.8),
        "a_blur": a.filter(ImageFilter.GaussianBlur(2.5)),
    }


def png(im: Image.Image) -> bytes:
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def _set_input(name: str, i: int, f: pa.PhotoFacts) -> ps.PhotoIn:
    return ps.PhotoIn(id=f"00000000-0000-4000-8000-{i:012d}", created_at=datetime(2026, 12, 1, 0, i),
                      sha256=f.sha256, embedding=f.embedding, quality_reject=f.quality_reject,
                      det_score=f.det_score, face_short_side=f.face_short_side, sharpness=f.sharpness,
                      face_pose=f.face_pose)


def test_fixtures_accepted_alone(analyzer, imgs):
    for k in ("a", "b"):
        f = pa.analyze_photo(png(imgs[k]), analyzer)
        print(k, f.sharpness, f.det_score, f.face_short_side, f.face_pose)
        assert f.quality_reject is None, (k, f)
        assert float(np.linalg.norm(f.embedding.astype(np.float64))) == pytest.approx(1.0, abs=1e-5)
        d = ps.decide("c", [_set_input(k, 0, f)])
        assert d.accepted == ["00000000-0000-4000-8000-000000000000"]


def test_augmented_a_set_keeps_a_and_rejects_b(analyzer, imgs):
    names = ["a", "a_mirror", "a_crop90", "a_bright08", "b"]
    facts = {n: pa.analyze_photo(png(imgs[n]), analyzer) for n in names}
    embs = {n: f.embedding for n, f in facts.items()}
    for i, x in enumerate(names):
        print(x, " ".join(f"{y}:{float(embs[x] @ embs[y]):.3f}" for y in names[i + 1:]))
    d = ps.decide("c", [_set_input(n, i, facts[n]) for i, n in enumerate(names)])
    by = {n: d.photos[f"00000000-0000-4000-8000-{i:012d}"] for i, n in enumerate(names)}
    # Near-copies of A (cos >= DUP_COS: the 90 % crop and the darker copy measure 0.98 / 1.00) are
    # duplicates by design; what matters is that no A variant is ever taken for another person.
    for n in names[:-1]:
        assert by[n].status == "accepted" or by[n].reject_reason == "duplicate", (n, by[n])
    assert by["a"].status == by["a_mirror"].status == "accepted"
    assert (by["b"].status, by["b"].reject_reason) == ("rejected", "different_person")
    ref_name = names[int(d.reference_photo_id[-12:])]
    assert ref_name != "b" and by[ref_name].role == "train"


def test_blurred_a_is_too_blurry(analyzer, imgs):
    f = pa.analyze_photo(png(imgs["a_blur"]), analyzer)
    print("a_blur sharpness", f.sharpness)
    assert f.quality_reject == "too_blurry"


def test_a_twice_side_by_side_is_multiple_faces(analyzer, imgs):
    a = imgs["a"].resize((600, 600), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (1240, 640), (200, 200, 200))
    canvas.paste(a, (10, 20))
    canvas.paste(a.transpose(Image.Transpose.FLIP_LEFT_RIGHT), (630, 20))
    f = pa.analyze_photo(png(canvas), analyzer)
    assert f.quality_reject == "multiple_faces" and f.face_count >= 2


def test_shrunk_a_in_a_big_canvas_is_face_too_small(analyzer, imgs):
    a = imgs["a"]
    face = analyzer.detect(np.asarray(a))[0]
    # 1536 canvas = the working size, so the face is measured as pasted (~45 px)
    scale = 45.0 / face.short_side
    small = a.resize((round(a.width * scale), round(a.height * scale)), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (1536, 1536), (200, 200, 200))
    canvas.paste(small, (700, 700))
    f = pa.analyze_photo(png(canvas), analyzer)
    assert f.quality_reject in ("face_too_small", "no_face"), f
    if f.quality_reject == "face_too_small":
        assert f.face_short_side < 64


def test_flat_gradient_is_no_face(analyzer):
    x = np.linspace(40, 220, 512)
    g = np.repeat(np.tile(x, (512, 1))[..., None], 3, axis=2).astype(np.uint8)
    f = pa.analyze_photo(png(Image.fromarray(g)), analyzer)
    assert f.quality_reject == "no_face"


def test_every_accepted_photo_passes_prepare_reference(analyzer, imgs):
    """Invariant A5: accepted by the analysis => usable as the InstantID reference."""
    for name, im in imgs.items():
        data = png(im)
        f = pa.analyze_photo(data, analyzer)
        if f.quality_reject is None:
            prep = prepare_reference(data, analyzer)
            assert prep.face.short_side >= 64 and prep.face.det_score >= 0.5, name
