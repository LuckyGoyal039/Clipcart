"""Edge cases from the hostile test round (track A, tester 3), kept as regression tests.

Hostile tester 3: hostile images through the REAL CPU face models (onnxruntime CPU, no GPU).

Fixtures A and B are the committed synthetic faces; every hostile variant is built in code.
"""

from __future__ import annotations

import io
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageOps

from clipcart_core import photo_analysis as pa
from clipcart_core import photo_set as ps
from clipcart_core.job import prepare_reference
FIXTURES = Path(__file__).resolve().parent / "fixtures"

pytestmark = [pytest.mark.localmodels, pytest.mark.timeout(900)]

MODELS = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "clipcart" / "models"
T0 = datetime(2026, 12, 1, tzinfo=timezone.utc)


@pytest.fixture(scope="module")
def faces():
    from clipcart_core.face import InsightFaceAnalyzer, face_models_present

    if not face_models_present(MODELS):
        pytest.skip("face models missing")
    return InsightFaceAnalyzer(MODELS, threads=2)


@pytest.fixture(scope="module")
def A() -> Image.Image:
    return Image.open(FIXTURES / "synthetic_face_a.webp").convert("RGB")


@pytest.fixture(scope="module")
def B() -> Image.Image:
    return Image.open(FIXTURES / "synthetic_face_b.webp").convert("RGB")


def enc(im: Image.Image, fmt="PNG", **kw) -> bytes:
    buf = io.BytesIO()
    im.save(buf, format=fmt, **kw)
    return buf.getvalue()


def exif_sideways(im: Image.Image) -> bytes:
    """What a phone writes for a portrait shot: pixels stored rotated + orientation 6."""
    stored = im.transpose(Image.Transpose.ROTATE_90)
    exif = Image.Exif()
    exif[0x0112] = 6
    return enc(stored, "JPEG", quality=92, exif=exif.tobytes())


def to_in(i: int, f: pa.PhotoFacts) -> ps.PhotoIn:
    return ps.PhotoIn(id=f"00000000-0000-4000-8000-{i:012d}", created_at=T0 + timedelta(minutes=i), sha256=f.sha256,
                      embedding=f.embedding, quality_reject=f.quality_reject, det_score=f.det_score,
                      face_short_side=f.face_short_side, sharpness=f.sharpness, face_pose=f.face_pose)


def test_exif_rotated_phone_photo_is_accepted_not_no_face(faces, A):
    """Plan §5: 'EXIF rotation must not cause a false no_face' (real detector) + A5: it passes prepare_reference."""
    data = exif_sideways(A)
    f = pa.analyze_photo(data, faces)
    assert f.quality_reject is None, f
    assert (f.width, f.height) == A.size
    prepare_reference(data, faces)


def test_reencoded_copy_is_a_duplicate_of_the_original(faces, A, B):
    """Plan §1.2: duplicate = same sha256 or cosine >= 0.97 to an older candidate - 'protects holdout scoring from
    re-encoded copies'. A (PNG), then the same picture re-encoded as JPEG q=85 and as an EXIF-rotated phone JPEG."""
    fa = pa.analyze_photo(enc(A), faces)
    fj = pa.analyze_photo(enc(A, "JPEG", quality=85), faces)
    fx = pa.analyze_photo(exif_sideways(A), faces)
    fb = pa.analyze_photo(enc(B), faces)
    assert fa.sha256 != fj.sha256 != fx.sha256
    d = ps.decide("char-h3", [to_in(1, fa), to_in(2, fj), to_in(3, fx), to_in(4, fb)])
    st = {k[-1]: (o.status, o.reject_reason) for k, o in d.photos.items()}
    assert st["1"] == ("accepted", None)
    assert st["2"] == ("rejected", "duplicate") and st["3"] == ("rejected", "duplicate")
    # after dedupe the set is 1 A + 1 B: the oldest wins (plan §1.3)
    assert st["4"] == ("rejected", "different_person")


def test_small_background_face_is_ignored_with_real_detector(faces, A, B):
    """Plan §1.3: a second face under 25 % of the largest face's area is ignored (not multiple_faces);
    face_count keeps the raw count."""
    canvas = A.copy()
    w, h = canvas.size
    small = B.resize((int(B.width * 0.3), int(B.height * 0.3)))
    canvas.paste(small, (w - small.width, h - small.height))
    f = pa.analyze_photo(enc(canvas), faces)
    assert f.quality_reject is None, f
    assert f.face_count >= 1


def test_grayscale_photo_of_the_same_person_is_not_a_different_person(faces, A):
    """Plan §6 risk 'False different_person on the real person' / lenient thresholds: a black-and-white photo of A next
    to A must not be rejected as different_person; an accepted grayscale file passes prepare_reference (A5)."""
    gray = enc(ImageOps.grayscale(A))
    fg = pa.analyze_photo(gray, faces)
    fa = pa.analyze_photo(enc(ImageOps.mirror(A)), faces)
    assert fg.quality_reject is None, fg
    d = ps.decide("char-h3", [to_in(1, fa), to_in(2, fg)])
    assert all(o.status == "accepted" or o.reject_reason == "duplicate" for o in d.photos.values()), d.photos
    prepare_reference(gray, faces)


def test_every_accepted_hostile_variant_passes_prepare_reference(faces, A, B):
    """Plan A5 invariant on real models over hostile variants: accepted implies usable as an InstantID reference."""
    w, h = A.size
    variants = {
        "rgba": enc(A.convert("RGBA")),
        "palette": enc(A.convert("P", palette=Image.Palette.ADAPTIVE)),
        "webp": enc(A, "WEBP", quality=60),
        "small": enc(A.resize((max(256, w // 2), max(256, h // 2)))),
        "big": enc(A.resize((min(4000, w * 3), min(4000, h * 3)))),
        "two_faces": enc(Image.fromarray(np.concatenate([np.asarray(A), np.asarray(B.resize(A.size))], axis=1))),
        "tiny_in_canvas": enc(_tiny_in_canvas(A)),
    }
    seen = {}
    for name, data in variants.items():
        f = pa.analyze_photo(data, faces)
        seen[name] = f.quality_reject
        if f.quality_reject is None:
            prepare_reference(data, faces)
    assert seen["two_faces"] == "multiple_faces"
    assert seen["tiny_in_canvas"] in ("face_too_small", "no_face")
    assert seen["rgba"] is None and seen["webp"] is None


def _tiny_in_canvas(A: Image.Image) -> Image.Image:
    canvas = Image.new("RGB", (1536, 1536), (128, 128, 128))
    small = A.resize((96, int(96 * A.height / A.width)))
    canvas.paste(small, (700, 700))
    return canvas
