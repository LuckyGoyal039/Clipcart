"""Source image loading and sizing shared by every video plug-in (Pillow only, no torch)."""

from __future__ import annotations

import io
import warnings

from PIL import Image, ImageOps

from clipcart_core.video.api import MAX_SIDE, MIN_SIDE, SourceInvalid

MAX_SOURCE_PIXELS = 40_000_000
MIN_SOURCE_SIDE = 64


def load_source(data: bytes) -> Image.Image:
    """Decode the source image into RGB (EXIF rotation applied).

    The header size is checked BEFORE the pixels are decoded: over 40 MP -> source_too_large,
    a side under 64 px -> source_too_small. P, LA, RGBA (flattened on white), CMYK and 16-bit
    inputs all come out as 8-bit RGB. Any Pillow error -> source_unreadable.
    """
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            im = Image.open(io.BytesIO(data))
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise SourceInvalid("source_too_large", "The source image is too large to animate.") from None
    except Exception:  # noqa: BLE001 - any decoder error means the file is not usable
        raise SourceInvalid("source_unreadable", "The source image could not be read.") from None
    w, h = im.size
    if w * h > MAX_SOURCE_PIXELS:
        raise SourceInvalid("source_too_large", "The source image is too large to animate.")
    if min(w, h) < MIN_SOURCE_SIDE:
        raise SourceInvalid("source_too_small", "The source image is too small to animate.")
    try:
        im.load()
        im = ImageOps.exif_transpose(im) or im
        return _to_rgb(im)
    except SourceInvalid:
        raise
    except Exception:  # noqa: BLE001
        raise SourceInvalid("source_unreadable", "The source image could not be read.") from None


def _to_rgb(im: Image.Image) -> Image.Image:
    if im.mode in ("I;16", "I;16B", "I;16L", "I;16N", "I"):
        import numpy as np

        arr = np.asarray(im, dtype=np.float64)
        top = 65535.0 if im.mode.startswith("I;16") else max(1.0, float(arr.max()))
        im = Image.fromarray(np.clip(arr * (255.0 / top), 0, 255).astype("uint8"))
    if im.mode == "P":
        im = im.convert("RGBA")
    if im.mode in ("RGBA", "LA", "PA", "La", "RGBa"):
        rgba = im.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.getchannel("A"))
        return bg
    return im.convert("RGB")


def fit(image: Image.Image, w: int, h: int, supersample: int = 1) -> Image.Image:
    """Center-crop to the w:h ratio, then LANCZOS-resize to (w*s, h*s)."""
    sw, sh = image.size
    target = w / h
    if sw / sh > target:  # too wide: crop the sides
        cw, ch = max(1, round(sh * target)), sh
    else:  # too tall: crop top and bottom
        cw, ch = sw, max(1, round(sw / target))
    if min(cw, ch) < MIN_SOURCE_SIDE:
        raise SourceInvalid("source_too_small", "The source image is too small for this aspect.")
    left, top = (sw - cw) // 2, (sh - ch) // 2
    cropped = image.crop((left, top, left + cw, top + ch))
    s = max(1, int(supersample))
    return cropped.resize((w * s, h * s), Image.Resampling.LANCZOS)


def _round_to(x: float, multiple: int) -> int:
    return max(multiple, int(round(x / multiple)) * multiple)


def _clamp(x: int, multiple: int) -> int:
    lo = -(-MIN_SIDE // multiple) * multiple
    hi = (MAX_SIDE // multiple) * multiple
    return max(lo, min(hi, x))


def output_size(aspect: str, src_w: int, src_h: int, long_side: int, multiple: int) -> tuple[int, int]:
    """Output (width, height) for an aspect, each side a multiple of `multiple` within [256, 1280]."""
    if aspect == "landscape":
        w, h = long_side, _round_to(long_side * 9 / 16, multiple)
    elif aspect == "portrait":
        h, w = long_side, _round_to(long_side * 9 / 16, multiple)
    elif aspect == "square":
        w = h = _round_to(long_side * 0.75, multiple)
    elif aspect == "source":
        if src_w <= 0 or src_h <= 0:
            raise ValueError("source size must be positive")
        if src_w >= src_h:
            w, h = long_side, _round_to(long_side * src_h / src_w, multiple)
        else:
            h, w = long_side, _round_to(long_side * src_w / src_h, multiple)
    else:
        raise ValueError(f"unknown aspect {aspect!r}")
    return _clamp(_round_to(w, multiple), multiple), _clamp(_round_to(h, multiple), multiple)
