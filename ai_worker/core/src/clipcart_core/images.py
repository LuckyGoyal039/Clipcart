"""Image I/O and conversion points C1, C2, C6, C7.

RGB invariant: every array this module returns is RGB, uint8, HxWx3, C-contiguous.
  C1  file bytes -> PIL RGB  (sniffed format, EXIF transpose, mode normalize, alpha on white)
  C2  PIL -> numpy RGB uint8; long side <= 1536 (scale kept for kps)
  C6  float [0,1] RGB -> NaN/Inf check -> uint8 RGB
  C7  uint8 RGB -> WebP bytes -> decoded RGB (the scoring input)
"""

from __future__ import annotations

import hashlib
import io
import struct
import warnings
from dataclasses import dataclass, field
from typing import Final

import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

from clipcart_core.errors import ErrorCode, JobError

MAX_REFERENCE_BYTES: Final[int] = 5_242_880
MAX_SIDE: Final[int] = 8192
MAX_PIXELS: Final[int] = 40_000_000
MIN_SIDE: Final[int] = 256
MAX_WORKING_SIDE: Final[int] = 1536
ACCEPTED_FORMATS: Final[frozenset[str]] = frozenset({"JPEG", "PNG", "WEBP"})
# MPO is how Pillow names camera JPEGs that carry extra preview frames; the file is a JPEG.
_FORMAT_ALIASES: Final[dict[str, str]] = {"MPO": "JPEG"}
WEBP_QUALITY: Final[int] = 90
WEBP_METHOD: Final[int] = 4

_CONVERT_HINT = "Use a JPEG, PNG or WebP photo (convert other formats to JPEG)."


@dataclass(frozen=True)
class RefImage:
    rgb: np.ndarray  # HxWx3 uint8 RGB, C-contiguous, long side <= 1536
    scale: float  # working size / original (after EXIF transpose); 1.0 when not downscaled
    orig_size: tuple[int, int]  # (width, height) after EXIF transpose
    format: str  # JPEG | PNG | WEBP (sniffed, not from the file name)
    sha256: str  # of the original file bytes
    warnings: tuple[str, ...] = field(default=())

    @property
    def size(self) -> tuple[int, int]:
        h, w = self.rgb.shape[:2]
        return (w, h)


def _bad(message: str, **details: object) -> JobError:
    return JobError(
        ErrorCode.VALIDATION_FAILED,
        "invalid_reference",
        message,
        stage="validate",
        errors=[{"path": "reference", "message": message}],
        details=details,
    )


def load_reference(data: bytes) -> RefImage:
    """C1 + C2. Raises JobError(VALIDATION_FAILED, invalid_reference) for anything unusable."""
    if not isinstance(data, (bytes, bytearray)):
        raise _bad("Reference must be image bytes.")
    data = bytes(data)
    if len(data) == 0:
        raise _bad("Reference file is empty.")
    if len(data) > MAX_REFERENCE_BYTES:
        raise _bad(f"Reference file is larger than {MAX_REFERENCE_BYTES} bytes.", sizeBytes=len(data))

    with warnings.catch_warnings():
        # Pillow only warns between 1x and 2x MAX_IMAGE_PIXELS; make that an error too.
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        try:
            img = Image.open(io.BytesIO(data))
        except (Image.DecompressionBombError, Image.DecompressionBombWarning):
            raise _bad("Reference image dimensions are too large.") from None
        except (UnidentifiedImageError, OSError, SyntaxError, ValueError, TypeError, EOFError):
            raise _bad(f"Reference is not a readable image. {_CONVERT_HINT}") from None

        try:
            fmt = _FORMAT_ALIASES.get(img.format or "", img.format or "")
            if fmt not in ACCEPTED_FORMATS:
                raise _bad(f"Unsupported image format {img.format or 'unknown'}. {_CONVERT_HINT}", format=img.format)

            # Dimensions come from the header: check them BEFORE decoding any pixels.
            w, h = img.size
            if w <= 0 or h <= 0 or max(w, h) > MAX_SIDE or w * h > MAX_PIXELS:
                raise _bad(
                    f"Reference image is {w}x{h}; the limit is {MAX_SIDE} px per side and {MAX_PIXELS} pixels.",
                    width=w,
                    height=h,
                )
            if min(w, h) < MIN_SIDE:
                raise _bad(f"Reference image is {w}x{h}; the short side must be at least {MIN_SIDE} px.", width=w, height=h, tooSmall=True)
            if img.format != "MPO" and int(getattr(img, "n_frames", 1) or 1) > 1:
                raise _bad("Animated images are not supported; use a still photo.")

            try:
                img.load()
            except (Image.DecompressionBombError, Image.DecompressionBombWarning):
                raise _bad("Reference image dimensions are too large.") from None
            except (OSError, SyntaxError, ValueError, TypeError, EOFError, IndexError, struct.error):
                raise _bad("Reference image is truncated or corrupt.") from None

            img = _exif_transpose(img)
            rgb_img = _to_rgb(img)
        finally:
            img.close()

    orig_w, orig_h = rgb_img.size
    scale = 1.0
    warns: list[str] = []
    long_side = max(orig_w, orig_h)
    if long_side > MAX_WORKING_SIDE:
        scale = MAX_WORKING_SIDE / long_side
        new_size = (max(1, round(orig_w * scale)), max(1, round(orig_h * scale)))
        rgb_img = rgb_img.resize(new_size, Image.Resampling.LANCZOS)
        warns.append("reference_downscaled")

    rgb = np.ascontiguousarray(np.asarray(rgb_img, dtype=np.uint8))
    _assert_rgb(rgb)
    return RefImage(
        rgb=rgb,
        scale=scale,
        orig_size=(orig_w, orig_h),
        format=fmt,
        sha256=hashlib.sha256(data).hexdigest(),
        warnings=tuple(warns),
    )


def _exif_transpose(img: Image.Image) -> Image.Image:
    """EXIF orientation first. Malformed EXIF -> orientation ignored."""
    try:
        out = ImageOps.exif_transpose(img)
    except Exception:  # noqa: BLE001 - any EXIF parsing failure means "no usable orientation"
        return img
    return out if out is not None else img


def _to_rgb(img: Image.Image) -> Image.Image:
    mode = img.mode
    if mode in ("I;16", "I;16L", "I;16B", "I;16N", "I"):
        # 16-bit (or 32-bit int) grey: scale to 8 bit first, or everything turns white.
        arr = np.asarray(img).astype(np.int64)
        arr = np.clip(arr, 0, 65535) >> 8
        return Image.fromarray(arr.astype(np.uint8)).convert("RGB")
    if mode == "F":
        arr = np.nan_to_num(np.asarray(img, dtype=np.float64), nan=0.0, posinf=255.0, neginf=0.0)
        return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8)).convert("RGB")
    has_alpha = mode in ("RGBA", "LA", "PA", "RGBa", "La") or (mode == "P" and "transparency" in img.info)
    if mode in ("L", "LA") and "transparency" in img.info:
        has_alpha = True
    if has_alpha:
        rgba = img.convert("RGBA")
        white = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        return Image.alpha_composite(white, rgba).convert("RGB")
    if mode == "RGB":
        return img.copy()
    return img.convert("RGB")


def _assert_rgb(a: np.ndarray) -> None:
    if a.dtype != np.uint8 or a.ndim != 3 or a.shape[2] != 3 or not a.flags.c_contiguous:
        raise AssertionError(f"RGB invariant broken: dtype={a.dtype} shape={a.shape}")


def to_uint8(img01: np.ndarray) -> np.ndarray:
    """C6: float [0,1] RGB (HxWx3) -> uint8 RGB. NaN/Inf -> JobError(INTERNAL, non_finite_output).

    No brightness/contrast heuristics: a legitimately dark image is accepted.
    """
    a = np.asarray(img01)
    if a.ndim == 4 and a.shape[0] == 1:
        a = a[0]
    if a.ndim != 3 or a.shape[2] != 3:
        raise ValueError(f"expected HxWx3 image, got shape {a.shape}")
    if not np.issubdtype(a.dtype, np.floating):
        raise ValueError(f"expected a float image in [0,1], got {a.dtype}")
    if not np.isfinite(a).all():
        raise JobError(
            ErrorCode.INTERNAL,
            "non_finite_output",
            "The model produced an invalid image (NaN or Inf).",
            stage="encode",
        )
    out = np.clip(np.rint(a.astype(np.float64) * 255.0), 0, 255).astype(np.uint8)
    out = np.ascontiguousarray(out)
    _assert_rgb(out)
    return out


def encode_webp(rgb: np.ndarray) -> bytes:
    """C7: uint8 RGB -> WebP (q=90, method=4, no metadata: no prompt, EXIF or ICC in the file)."""
    _assert_rgb(np.ascontiguousarray(rgb) if rgb.dtype == np.uint8 else rgb)
    buf = io.BytesIO()
    Image.fromarray(np.ascontiguousarray(rgb)).save(
        buf, format="WEBP", quality=WEBP_QUALITY, method=WEBP_METHOD, exact=False
    )
    return buf.getvalue()


def decode_rgb(webp: bytes) -> np.ndarray:
    """C7: decode exactly the stored bytes back to uint8 RGB (this is what gets scored)."""
    with Image.open(io.BytesIO(webp)) as im:
        im.load()
        rgb = np.ascontiguousarray(np.asarray(im.convert("RGB"), dtype=np.uint8))
    _assert_rgb(rgb)
    return rgb
