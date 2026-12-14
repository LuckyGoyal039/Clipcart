"""Test images built in code (the committed fixtures arrive in step A12; T0/T1 never need them)."""

from __future__ import annotations

import io
import struct
import zlib

import numpy as np
from PIL import Image, ImageDraw


def face_like_rgb(width: int = 512, height: int = 512, seed: int = 0) -> np.ndarray:
    """A deterministic, textured, face-ish picture (oval, eyes, mouth on a gradient)."""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:height, 0:width]
    base = np.stack(
        [
            40 + 120 * xx / max(1, width - 1),
            60 + 100 * yy / max(1, height - 1),
            90 + 60 * np.sin(xx / 17.0 + seed),
        ],
        axis=2,
    )
    img = Image.fromarray(np.clip(base, 0, 255).astype(np.uint8))
    d = ImageDraw.Draw(img)
    cx, cy, r = width / 2, height / 2, min(width, height) * 0.22
    tone = tuple(int(v) for v in rng.integers(150, 230, size=3))
    d.ellipse([cx - r, cy - 1.25 * r, cx + r, cy + 1.25 * r], fill=tone)
    for ex in (-0.4, 0.4):
        d.ellipse([cx + ex * r - 0.12 * r, cy - 0.35 * r, cx + ex * r + 0.12 * r, cy - 0.2 * r], fill=(30, 30, 40))
    d.rectangle([cx - 0.35 * r, cy + 0.45 * r, cx + 0.35 * r, cy + 0.55 * r], fill=(120, 40, 50))
    arr = np.asarray(img, dtype=np.int16) + rng.integers(-6, 7, size=(height, width, 3))
    return np.ascontiguousarray(np.clip(arr, 0, 255).astype(np.uint8))


def encode(arr_or_img, fmt: str, **kw) -> bytes:
    img = arr_or_img if isinstance(arr_or_img, Image.Image) else Image.fromarray(arr_or_img)
    buf = io.BytesIO()
    img.save(buf, format=fmt, **kw)
    return buf.getvalue()


def face_png(width: int = 512, height: int = 512, seed: int = 0) -> bytes:
    return encode(face_like_rgb(width, height, seed), "PNG")


def face_jpeg(width: int = 512, height: int = 512, seed: int = 0, **kw) -> bytes:
    return encode(face_like_rgb(width, height, seed), "JPEG", quality=92, **kw)


def face_webp(width: int = 512, height: int = 512, seed: int = 0) -> bytes:
    return encode(face_like_rgb(width, height, seed), "WEBP", quality=90)


def uniform_png(width: int = 512, height: int = 512, value: int = 128) -> bytes:
    return encode(Image.new("RGB", (width, height), (value, value, value)), "PNG")


def huge_png_header_only(width: int, height: int) -> bytes:
    """A PNG whose IHDR claims width x height, with a tiny (invalid) IDAT: header-level bomb probe."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 1, 0, 0, 0, 0)  # 1-bit greyscale
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(b"\x00" * 16)) + chunk(b"IEND", b"")


def big_valid_png(width: int, height: int) -> bytes:
    """A real, fully valid 1-bit PNG of any size (rows of zeros compress ~1000:1)."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    row = b"\x00" + b"\x00" * ((width + 7) // 8)
    comp = zlib.compressobj(9)
    parts = []
    block = row * 256
    full, rest = divmod(height, 256)
    for _ in range(full):
        parts.append(comp.compress(block))
    parts.append(comp.compress(row * rest))
    parts.append(comp.flush())
    ihdr = struct.pack(">IIBBBBB", width, height, 1, 0, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", b"".join(parts)) + chunk(b"IEND", b"")
