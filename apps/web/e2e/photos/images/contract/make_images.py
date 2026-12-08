"""Builds hostile test images for tester 1 (used by the Playwright real-worker specs).

Run: <venv-a>\\Scripts\\python.exe make_images.py <fixtures dir> <out dir>
"""

from __future__ import annotations

import io
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter


def save(im: Image.Image, path: Path, fmt: str, **kw) -> None:
    im.save(path, format=fmt, **kw)


def main(fixtures: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    a = Image.open(fixtures / "synthetic_face_a.webp").convert("RGB")
    b = Image.open(fixtures / "synthetic_face_b.webp").convert("RGB")

    save(a, out / "a.jpg", "JPEG", quality=92)
    save(b, out / "b.jpg", "JPEG", quality=92)
    # Gaussian blur r=2.5: the plan calibrates BLUR_MIN so this is too_blurry.
    save(a.filter(ImageFilter.GaussianBlur(2.5)), out / "a_blur.png", "PNG")
    # A twice side by side (same size): multiple_faces.
    a6 = a.resize((600, 600), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (1240, 640), (200, 200, 200))
    canvas.paste(a6, (10, 20))
    canvas.paste(a6.transpose(Image.Transpose.FLIP_LEFT_RIGHT), (630, 20))
    save(canvas, out / "a_double.png", "PNG")
    # A shrunk to ~1/7 in a 1536 canvas: face far below 64 px (face_too_small or no_face).
    small = a.resize((110, 110), Image.Resampling.LANCZOS)
    big = Image.new("RGB", (1536, 1536), (200, 200, 200))
    big.paste(small, (700, 700))
    save(big, out / "a_tiny.png", "PNG")
    # Flat gradient: no_face.
    x = np.linspace(40, 220, 512)
    g = np.repeat(np.tile(x, (512, 1))[..., None], 3, axis=2).astype(np.uint8)
    save(Image.fromarray(g), out / "noface.png", "PNG")
    # Garbage bytes declared as JPEG: unreadable.
    (out / "garbage.jpg").write_bytes(b"this is not an image at all " * 40)
    # Truncated JPEG (first 30%): unreadable (or decodes partially).
    full = io.BytesIO()
    a.save(full, format="JPEG", quality=92)
    data = full.getvalue()
    (out / "a_truncated.jpg").write_bytes(data[: len(data) * 3 // 10])
    # Non-square A stored rotated 90 deg with EXIF Orientation=6 (display = upright 768x600).
    upright = a.crop((0, 84, 768, 684))  # 768 x 600, face kept
    stored = upright.transpose(Image.Transpose.ROTATE_90)  # 600 x 768 on disk
    exif = Image.Exif()
    exif[0x0112] = 6  # rotate 90 CW to display
    save(stored, out / "a_exif6.jpg", "JPEG", quality=92, exif=exif.tobytes())
    for p in sorted(out.iterdir()):
        print(p.name, p.stat().st_size)


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
