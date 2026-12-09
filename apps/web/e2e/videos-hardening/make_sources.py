"""Writes odd source images for the hostile V2 worker spec into argv[1] (a directory). Pillow only; no network."""

from __future__ import annotations

import io
import os
import struct
import sys
import zlib

from PIL import Image

out = sys.argv[1]
os.makedirs(out, exist_ok=True)


def save(name: str, im: Image.Image, fmt: str, **kw) -> None:
    im.save(os.path.join(out, name), format=fmt, **kw)


def gradient(w: int, h: int) -> Image.Image:
    im = Image.linear_gradient("L").resize((w, h))
    return Image.merge("RGB", (im, im.transpose(Image.Transpose.FLIP_LEFT_RIGHT), im))


save("tiny64.png", gradient(64, 64), "PNG")
save("tiny63.png", gradient(63, 63), "PNG")
alpha = Image.new("RGBA", (800, 600), (200, 30, 30, 255))
for x in range(400, 800):
    for y in range(0, 600, 4):
        alpha.putpixel((x, y), (0, 0, 0, 0))
save("alpha.png", alpha, "PNG")
save("wide.png", gradient(4000, 64), "PNG")
save("tall.png", gradient(64, 4000), "PNG")
save("huge42mp.png", Image.new("RGB", (7000, 6000), (10, 120, 200)), "PNG", optimize=True)
save("big36mp.png", Image.new("RGB", (6000, 6000), (90, 160, 40)), "PNG", optimize=True)
save("cmyk.jpg", Image.new("CMYK", (640, 480), (0, 128, 255, 0)), "JPEG")
save("gray16.png", Image.linear_gradient("L").resize((512, 512)).convert("I;16"), "PNG")
gif_frames = [gradient(300, 200).rotate(i * 30) for i in range(4)]
gif_frames[0].save(os.path.join(out, "anim.gif"), save_all=True, append_images=gif_frames[1:], duration=100, loop=0)

# EXIF orientation 6 (rotate 90 CW on display): stored 600x400, shown 400x600.
exif = Image.Exif()
exif[0x0112] = 6
save("exif6.jpg", gradient(600, 400), "JPEG", exif=exif.tobytes())

# A "decompression bomb": a valid PNG header that claims 100000 x 100000 pixels.
def chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


ihdr = struct.pack(">IIBBBBB", 100_000, 100_000, 8, 2, 0, 0, 0)
with open(os.path.join(out, "bomb.png"), "wb") as f:
    f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(b"\x00" * 64)) + chunk(b"IEND", b""))

with open(os.path.join(out, "garbage.png"), "wb") as f:
    f.write(os.urandom(4096))

noise = Image.frombytes("RGB", (512, 512), os.urandom(512 * 512 * 3))
buf = io.BytesIO()
noise.save(buf, format="PNG")
with open(os.path.join(out, "truncated.png"), "wb") as f:
    f.write(buf.getvalue()[: len(buf.getvalue()) // 2])

# Over S3Storage.get's 5 MB cap (unreachable through the API: photos are capped at 5 MB).
big_noise = Image.frombytes("RGB", (1400, 1400), os.urandom(1400 * 1400 * 3))
save("over5mb.png", big_noise, "PNG")

for name in sorted(os.listdir(out)):
    print(name, os.path.getsize(os.path.join(out, name)))
