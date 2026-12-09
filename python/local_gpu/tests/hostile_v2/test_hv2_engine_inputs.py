"""Hostile V2: the Ken Burns plug-in and the shared source loader under hostile inputs (offline, no DB).

- ffmpeg argument injection: nothing but the enum motions ever reaches the filter string.
- plan(): every aspect/duration/odd source size gives H.264-safe sizes or a ValueError (never a crash).
- load_source(): every odd image is either 8-bit RGB or a SourceInvalid with a known reason, decided BEFORE a huge
  decode; never another exception type (which the worker would report as a crash).
"""

from __future__ import annotations

import io
import os
import random
import struct
import time
import zlib

import pytest
from PIL import Image

from clipcart_core.video import api as vapi
from clipcart_core.video import kenburns, prepare
from clipcart_core.video.kenburns import KenBurnsEngine, build_filter

REASONS = {"source_too_large", "source_too_small", "source_unreadable"}


# ------------------------------------------------------------------------------------------------ filter injection
@pytest.mark.parametrize("motion", [
    "ZOOM_IN", " zoom_in", "zoom_in ", "zoom_in:x='1'", "zoom_in,drawtext=textfile=/etc/passwd", "zoom_in\x00",
    "zoom_in';movie=x", "auto\n", "", "pan_left;", "zoom_in[out]", "__proto__", None, 1,
])
def test_build_filter_rejects_anything_but_the_enum(motion):
    with pytest.raises((ValueError, TypeError)):
        build_filter(motion, 1024, 576, 24, 72)  # type: ignore[arg-type]


@pytest.mark.parametrize("bad", [(1024.0, 576, 24, 72), ("1024", 576, 24, 72), (True, 576, 24, 72), (1024, 576, 24, 1),
                                 (1024, 576, 24, 0), (1024, 576, 24, -5)])
def test_build_filter_rejects_non_int_numbers(bad):
    with pytest.raises(ValueError):
        build_filter("zoom_in", *bad)


@pytest.mark.parametrize("motion", vapi.MOTIONS)
def test_filter_is_one_safe_argv_element(motion):
    f = build_filter(motion, 1024, 576, 24, 120)
    # only the fixed chain separators, no labels, no ';', no shell metacharacters
    assert f.count(",") == 2 and f.endswith(",setsar=1,format=yuv420p")
    assert not set(f) & set(";[]|&<>$`\"\\\n\r\t ")
    assert set(f) <= set("zoompan=z'+-*/().0123456789:xyidwhsfnoE,etarmuv")


# ------------------------------------------------------------------------------------------------------ plan()
def test_plan_sizes_for_random_odd_sources_are_h264_safe():
    eng = KenBurnsEngine()
    rnd = random.Random(7)
    sizes = [(1, 100_000), (100_000, 1), (64, 64), (1001, 667), (1215, 1216), (7, 13)]
    sizes += [(rnd.randint(1, 50_000), rnd.randint(1, 50_000)) for _ in range(300)]
    for w, h in sizes:
        for aspect in vapi.ASPECTS:
            for d in (3, 4, 5):
                s = eng.plan(w, h, vapi.VideoRequest(aspect, d, 1, "auto"))
                assert s.width % 16 == 0 and s.height % 16 == 0, (w, h, aspect, s)
                assert vapi.MIN_SIDE <= s.width <= vapi.MAX_SIDE and vapi.MIN_SIDE <= s.height <= vapi.MAX_SIDE, (w, h, aspect, s)
                assert s.frames == 24 * d and s.motion == "zoom_in"


@pytest.mark.parametrize("d", [1, 10])
def test_plan_accepts_every_db_legal_duration(d):
    # videos.duration_s CHECK is 1..10 (the API allows 3..5): a seeded/older row must not crash the plug-in
    s = KenBurnsEngine().plan(800, 600, vapi.VideoRequest("source", d, 0, "pan_left"))
    assert s.frames == 24 * d


@pytest.mark.parametrize("args", [(0, 0, "source", 3, "auto"), (800, 600, "cinema", 3, "auto"), (800, 600, "square", 3, "spin"),
                                  (800, 600, "square", 0, "auto"), (800, 600, "square", 13, "auto")])
def test_plan_rejects_bad_values_with_value_error(args):
    with pytest.raises(ValueError):
        w, h, aspect, d, camera = args
        KenBurnsEngine().plan(w, h, vapi.VideoRequest(aspect, d, 1, camera))


# -------------------------------------------------------------------------------------------------- load_source
def _png(im: Image.Image, **kw) -> bytes:
    b = io.BytesIO()
    im.save(b, format="PNG", **kw)
    return b.getvalue()


def _enc(im: Image.Image, fmt: str, **kw) -> bytes:
    b = io.BytesIO()
    im.save(b, format=fmt, **kw)
    return b.getvalue()


def _chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def _png_header(w: int, h: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", zlib.compress(b"\x00" * 64)) + _chunk(b"IEND", b"")


def _bmp_header(w: int, h: int) -> bytes:
    # BITMAPINFOHEADER, 24 bpp, no pixel data
    info = struct.pack("<IiiHHIIiiII", 40, w, h, 1, 24, 0, 0, 2835, 2835, 0, 0)
    return b"BM" + struct.pack("<IHHI", 14 + 40, 0, 0, 14 + 40) + info


def _modes() -> dict[str, bytes]:
    base = Image.linear_gradient("L").resize((300, 200))
    out = {
        "L": _png(base), "1": _png(base.convert("1")), "P": _png(base.convert("P")), "LA": _png(base.convert("LA")),
        "PA": _enc(base.convert("RGBA").convert("P"), "PNG"), "RGBA": _png(base.convert("RGBA")),
        "I;16": _png(base.convert("I;16")), "I-tiff": _enc(base.convert("I"), "TIFF"), "CMYK": _enc(base.convert("CMYK"), "JPEG"),
        "YCbCr": _enc(base.convert("YCbCr"), "JPEG"), "F-tiff": _enc(base.convert("F"), "TIFF"),
        "LAB-tiff": _enc(base.convert("RGB").convert("LAB"), "TIFF"), "BMP": _enc(base.convert("RGB"), "BMP"),
        "ICO": _enc(base.convert("RGB").resize((128, 128)), "ICO"), "GIF": _enc(base.convert("P"), "GIF"),
        "WEBP-anim": b"", "TIFF-multi": b"",
    }
    frames = [base.convert("RGB").rotate(i * 20) for i in range(3)]
    b = io.BytesIO()
    frames[0].save(b, format="WEBP", save_all=True, append_images=frames[1:], duration=80)
    out["WEBP-anim"] = b.getvalue()
    b = io.BytesIO()
    frames[0].save(b, format="TIFF", save_all=True, append_images=frames[1:])
    out["TIFF-multi"] = b.getvalue()
    return out


@pytest.mark.parametrize("name", list(_modes()))
def test_every_mode_is_rgb_or_a_known_invalid(name):
    data = _modes()[name]
    try:
        im = prepare.load_source(data)
    except vapi.SourceInvalid as e:
        assert e.reason in REASONS
        pytest.fail(f"{name}: a valid {name} image was rejected as {e.reason}")
    assert im.mode == "RGB" and im.size[0] >= 64


@pytest.mark.parametrize("orientation", range(1, 9))
def test_exif_orientation_is_applied(orientation):
    exif = Image.Exif()
    exif[0x0112] = orientation
    data = _enc(Image.linear_gradient("L").resize((600, 400)).convert("RGB"), "JPEG", exif=exif.tobytes())
    im = prepare.load_source(data)
    expect_portrait = orientation in (5, 6, 7, 8)
    assert (im.size[1] > im.size[0]) == expect_portrait, (orientation, im.size)


@pytest.mark.parametrize("data,reason", [
    (_png_header(100_000, 100_000), "source_too_large"),
    (_png_header(7000, 6000), "source_too_large"),
    (_png_header(40_000, 1001), "source_too_large"),
    (_bmp_header(70_000, 70_000), "source_too_large"),
    (_png_header(63, 5000), "source_too_small"),
    (_png_header(5000, 63), "source_too_small"),
    (b"", "source_unreadable"),
    (b"<svg xmlns='http://www.w3.org/2000/svg' width='999999' height='999999'/>", "source_unreadable"),
    (os.urandom(2048), "source_unreadable"),
])
def test_hostile_headers_are_rejected_before_decode(data, reason):
    t = time.perf_counter()
    with pytest.raises(vapi.SourceInvalid) as ei:
        prepare.load_source(data)
    assert ei.value.reason == reason
    assert time.perf_counter() - t < 2.0  # decided from the header, not after a huge decode


def test_truncated_image_is_unreadable_not_a_crash():
    noise = Image.frombytes("RGB", (256, 256), os.urandom(256 * 256 * 3))
    data = _png(noise)
    with pytest.raises(vapi.SourceInvalid) as ei:
        prepare.load_source(data[: len(data) // 2])
    assert ei.value.reason == "source_unreadable"


def test_corrupt_exif_does_not_reject_a_good_image():
    good = _enc(Image.linear_gradient("L").resize((400, 300)).convert("RGB"), "JPEG")
    # splice a broken APP1/Exif segment right after SOI
    bad_app1 = b"\xff\xe1" + struct.pack(">H", 2 + 6 + 10) + b"Exif\x00\x00" + b"MM\x00\x2a\xff\xff\xff\xff\x00\x00"
    data = good[:2] + bad_app1 + good[2:]
    im = prepare.load_source(data)
    assert im.mode == "RGB" and im.size == (400, 300)


@pytest.mark.parametrize("src,aspect", [((4000, 64), "portrait"), ((64, 4000), "landscape"), ((64, 64), "landscape"),
                                       ((100, 64), "portrait")])
def test_extreme_crops_are_too_small_not_a_crash(src, aspect):
    eng = KenBurnsEngine()
    s = eng.plan(*src, vapi.VideoRequest(aspect, 3, 1, "auto"))
    with pytest.raises(vapi.SourceInvalid) as ei:
        prepare.fit(Image.new("RGB", src), s.width, s.height, kenburns.SUPERSAMPLE)
    assert ei.value.reason == "source_too_small"
