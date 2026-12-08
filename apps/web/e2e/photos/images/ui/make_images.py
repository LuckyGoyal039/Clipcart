"""Builds hostile photos for tester-2's real-analyzer UI specs."""
import io, os, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter

FIX = Path(r"C:\Users\goyal\dev\clipcart-a\python\core\tests\fixtures")
OUT = Path(__file__).parent / "images"
OUT.mkdir(exist_ok=True)
a = Image.open(FIX / "synthetic_face_a.webp").convert("RGB")
b = Image.open(FIX / "synthetic_face_b.webp").convert("RGB")
a.save(OUT / "a.png")
a.transpose(Image.Transpose.FLIP_LEFT_RIGHT).save(OUT / "a_mirror.png")
b.save(OUT / "b.png")
a.filter(ImageFilter.GaussianBlur(2.5)).save(OUT / "a_blur.png")
s = a.resize((600, 600), Image.Resampling.LANCZOS)
c = Image.new("RGB", (1240, 640), (200, 200, 200)); c.paste(s, (10, 20)); c.paste(s.transpose(Image.Transpose.FLIP_LEFT_RIGHT), (630, 20)); c.save(OUT / "a_twice.png")
small = a.resize((192, 192), Image.Resampling.LANCZOS)
c = Image.new("RGB", (1536, 1536), (200, 200, 200)); c.paste(small, (700, 700)); c.save(OUT / "a_tiny.png")
# EXIF-rotated: pixels stored rotated 90 deg CCW, orientation 6 says "rotate 90 CW to display".
rot = a.rotate(90, expand=True)
exif = Image.Exif(); exif[0x0112] = 6
rot.save(OUT / "a_exif6.jpg", quality=92, exif=exif.tobytes())
x = np.linspace(40, 220, 512)
g = np.repeat(np.tile(x, (512, 1))[..., None], 3, axis=2).astype(np.uint8)
Image.fromarray(g).save(OUT / "gradient.png")
# Corrupt: a JPEG start marker followed by noise.
rng = np.random.default_rng(7)
(OUT / "corrupt.jpg").write_bytes(b"\xff\xd8\xff\xe0" + rng.integers(0, 256, 4000, dtype=np.uint8).tobytes())
for f in sorted(OUT.iterdir()):
    print(f.name, f.stat().st_size)
