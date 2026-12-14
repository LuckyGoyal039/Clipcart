"""Training images: one square crop per photo, centred on the face. Light: numpy + Pillow.

Every photo goes through images.load_reference (format sniffing, EXIF orientation, alpha on white, size
limits), so a training photo is read exactly like a reference photo. The face box comes from
character_photos.face_bbox ({x, y, w, h} in pixels of the EXIF-transposed original, written by the photo
analysis); the crop is a square of FACE_CONTEXT x the larger box side, clamped inside the image. Without a box
(or with a broken one) the crop is the centred square. No flips: faces are not symmetric.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Final

import numpy as np
from PIL import Image

from clipcart_core.images import load_reference

FACE_CONTEXT: Final[float] = 2.2


def _box(bbox: Any) -> tuple[float, float, float, float] | None:
    """(cx, cy, w, h) from a {x, y, w, h} mapping, or None when it is missing or not usable."""
    if not isinstance(bbox, Mapping):
        return None
    try:
        x, y, w, h = (float(bbox[k]) for k in ("x", "y", "w", "h"))
    except (KeyError, TypeError, ValueError):
        return None
    if not all(np.isfinite(v) for v in (x, y, w, h)) or w <= 0 or h <= 0:
        return None
    return x + w / 2.0, y + h / 2.0, w, h


def square_crop(width: int, height: int, bbox: Any, scale: float = 1.0) -> tuple[int, int, int, int]:
    """(left, top, right, bottom) of the square crop in working-image pixels. `scale` maps original -> working."""
    short = min(width, height)
    box = _box(bbox)
    if box is None:
        side = short
        cx, cy = width / 2.0, height / 2.0
    else:
        cx, cy, w, h = (v * scale for v in box)
        side = int(round(min(short, max(1.0, FACE_CONTEXT * max(w, h)))))
    side = max(1, min(int(side), short))
    left = int(round(cx - side / 2.0))
    top = int(round(cy - side / 2.0))
    left = min(max(0, left), width - side)
    top = min(max(0, top), height - side)
    return left, top, left + side, top + side


def crop_image(data: bytes, bbox: Any, resolution: int) -> np.ndarray:
    """One training image: RGB uint8, resolution x resolution. Raises JobError(invalid_reference) if unreadable."""
    ref = load_reference(data)
    h, w = ref.rgb.shape[:2]
    box = square_crop(w, h, bbox, ref.scale)
    img = Image.fromarray(ref.rgb).crop(box)
    if img.size != (resolution, resolution):
        img = img.resize((resolution, resolution), Image.Resampling.LANCZOS)
    out = np.ascontiguousarray(np.asarray(img.convert("RGB"), dtype=np.uint8))
    assert out.shape == (resolution, resolution, 3)
    return out


def build_dataset(images: Sequence[bytes], bboxes: Sequence[Any], resolution: int) -> list[np.ndarray]:
    """Crops for every photo, in the given order (deterministic: same bytes -> same pixels)."""
    if len(images) != len(bboxes):
        raise ValueError("images and bboxes must have the same length")
    return [crop_image(data, bbox, int(resolution)) for data, bbox in zip(images, bboxes, strict=True)]
