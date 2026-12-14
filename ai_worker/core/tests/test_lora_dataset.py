"""M4 training crops: face-centred square, clamped, centre fallback, RGBA/EXIF handled, exact size, deterministic."""

from __future__ import annotations

import io

import numpy as np
import pytest
from PIL import Image

import imgutil
from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.lora.dataset import FACE_CONTEXT, build_dataset, crop_image, square_crop


def _png(arr: np.ndarray, mode: str | None = None) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(arr, mode).save(buf, "PNG")
    return buf.getvalue()


def test_bbox_crop_is_centred_square_of_face_context():
    l, t, r, b = square_crop(1000, 800, {"x": 400, "y": 300, "w": 100, "h": 120})
    side = round(FACE_CONTEXT * 120)
    assert (r - l, b - t) == (side, side)
    assert abs((l + r) / 2 - 450) <= 1 and abs((t + b) / 2 - 360) <= 1


def test_bbox_crop_is_clamped_inside_the_image():
    l, t, r, b = square_crop(600, 400, {"x": 0, "y": 0, "w": 100, "h": 100})
    assert (l, t) == (0, 0) and r - l == b - t == 220
    l, t, r, b = square_crop(600, 400, {"x": 560, "y": 360, "w": 40, "h": 40})
    assert r == 600 and b == 400
    # a face box bigger than the image: the side is the short side
    l, t, r, b = square_crop(600, 400, {"x": 0, "y": 0, "w": 600, "h": 400})
    assert r - l == b - t == 400 and 0 <= l and r <= 600


def test_scale_maps_original_pixels_to_the_working_image():
    full = square_crop(2000, 2000, {"x": 900, "y": 900, "w": 200, "h": 200})
    half = square_crop(1000, 1000, {"x": 900, "y": 900, "w": 200, "h": 200}, scale=0.5)
    assert tuple(v // 2 for v in full) == half or all(abs(a / 2 - b) <= 1 for a, b in zip(full, half))


@pytest.mark.parametrize("bbox", [None, {}, {"x": 1}, {"x": "a", "y": 0, "w": 1, "h": 1}, {"x": 0, "y": 0, "w": 0, "h": 5},
                                  {"x": float("nan"), "y": 0, "w": 5, "h": 5}, [1, 2, 3, 4]])
def test_missing_or_broken_bbox_falls_back_to_centre_crop(bbox):
    assert square_crop(600, 400, bbox) == (100, 0, 500, 400)


def test_exact_output_size_and_dtype():
    out = crop_image(imgutil.face_png(640, 480, seed=3), {"x": 200, "y": 100, "w": 150, "h": 150}, 64)
    assert out.shape == (64, 64, 3) and out.dtype == np.uint8 and out.flags.c_contiguous


def test_rgba_is_composited_on_white():
    arr = np.zeros((300, 300, 4), dtype=np.uint8)
    arr[..., 0] = 255  # red, fully transparent
    out = crop_image(_png(arr, "RGBA"), None, 64)
    assert out.min() >= 250  # transparent -> white, not red or black


def test_exif_orientation_is_applied_before_cropping():
    arr = np.zeros((300, 600, 3), dtype=np.uint8)  # wide image, left half bright
    arr[:, :300] = 255
    img = Image.fromarray(arr)
    exif = img.getexif()
    exif[0x0112] = 6  # rotate 90 CW on display -> tall image, top half bright
    buf = io.BytesIO()
    img.save(buf, "JPEG", exif=exif.tobytes(), quality=95)
    out = crop_image(buf.getvalue(), None, 64)
    # after the transpose the image is 300x600 (tall): the centre square spans rows 150..450, half bright
    top, bottom = out[:16].mean(), out[-16:].mean()
    assert top > 200 and bottom < 60


def test_deterministic_and_ordered():
    imgs = [imgutil.face_png(512, 512, seed=s) for s in (1, 2)]
    boxes = [{"x": 100, "y": 100, "w": 200, "h": 200}, None]
    a = build_dataset(imgs, boxes, 64)
    b = build_dataset(imgs, boxes, 64)
    assert len(a) == 2 and all(np.array_equal(x, y) for x, y in zip(a, b))
    assert not np.array_equal(a[0], a[1])
    with pytest.raises(ValueError):
        build_dataset(imgs, boxes[:1], 64)


def test_unreadable_photo_is_invalid_reference():
    with pytest.raises(JobError) as ei:
        crop_image(b"not an image", None, 64)
    assert (ei.value.code, ei.value.reason) == (ErrorCode.VALIDATION_FAILED, "invalid_reference")
