"""A3: images.py, conversion points C1, C2, C6, C7, with hostile images built in code."""

from __future__ import annotations

import io
import warnings

import numpy as np
import pytest
from PIL import Image

import imgutil
from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.images import (
    MAX_REFERENCE_BYTES,
    decode_rgb,
    encode_webp,
    load_reference,
    to_uint8,
)


def rejected(data: bytes) -> JobError:
    with pytest.raises(JobError) as ei:
        load_reference(data)
    e = ei.value
    assert (e.code, e.reason, e.retryable) == (ErrorCode.VALIDATION_FAILED, "invalid_reference", False)
    assert e.errors and e.errors[0]["path"] == "reference"
    return e


def assert_rgb(a: np.ndarray) -> None:
    assert a.dtype == np.uint8 and a.ndim == 3 and a.shape[2] == 3 and a.flags.c_contiguous


# ------------------------------------------------------------------ formats
@pytest.mark.parametrize("fmt", ["PNG", "JPEG", "WEBP"])
def test_accepted_formats(fmt):
    data = imgutil.encode(imgutil.face_like_rgb(400, 300), fmt)
    ref = load_reference(data)
    assert ref.format == fmt
    assert_rgb(ref.rgb)
    assert ref.rgb.shape == (300, 400, 3) and ref.scale == 1.0 and ref.orig_size == (400, 300)
    assert len(ref.sha256) == 64 and ref.warnings == ()


@pytest.mark.parametrize("fmt", ["GIF", "BMP", "TIFF", "ICO", "PPM", "TGA"])
def test_rejected_formats(fmt):
    img = Image.fromarray(imgutil.face_like_rgb(256, 256))
    e = rejected(imgutil.encode(img, fmt))
    assert "JPEG" in e.message


@pytest.mark.parametrize(
    "data",
    [
        b"",
        b"hello, this is a text file renamed .jpg",
        b"<svg xmlns='http://www.w3.org/2000/svg' width='300' height='300'></svg>",
        b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic" + b"\x00" * 64,  # HEIC renamed .jpg
        b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00avifmif1miaf" + b"\x00" * 64,  # AVIF
        b"\xff\xd8\xff",  # JPEG magic only
    ],
)
def test_not_images(data):
    rejected(data)


def test_extension_mismatch_is_fine(tmp_path):
    # Format is sniffed from bytes: a PNG called .jpg is accepted with no warning.
    p = tmp_path / "photo.jpg"
    p.write_bytes(imgutil.face_png(300, 300))
    ref = load_reference(p.read_bytes())
    assert ref.format == "PNG" and ref.warnings == ()


# ------------------------------------------------------------------ size limits
def test_exact_byte_limits():
    rejected(b"\x89PNG" + b"\x00" * (MAX_REFERENCE_BYTES + 1 - 4))
    # A real PNG padded to exactly MAX bytes via a private ancillary chunk is accepted.
    base = imgutil.face_png(300, 300)
    pad_len = MAX_REFERENCE_BYTES - len(base) - 12
    import struct
    import zlib

    chunk = struct.pack(">I", pad_len) + b"zzZz" + b"\x00" * pad_len
    chunk += struct.pack(">I", zlib.crc32(b"zzZz" + b"\x00" * pad_len) & 0xFFFFFFFF)
    iend = base.rindex(b"IEND") - 4
    exact = base[:iend] + chunk + base[iend:]
    assert len(exact) == MAX_REFERENCE_BYTES
    assert load_reference(exact).format == "PNG"
    over = base[:iend] + struct.pack(">I", pad_len + 1) + b"zzZz" + b"\x00" * (pad_len + 1) + b"\x00\x00\x00\x00" + base[iend:]
    assert len(over) == MAX_REFERENCE_BYTES + 1
    rejected(over)


def test_header_bomb_rejected_before_load(monkeypatch):
    data = imgutil.big_valid_png(30000, 30000)
    assert len(data) < MAX_REFERENCE_BYTES
    called = []
    orig = Image.Image.load
    monkeypatch.setattr(Image.Image, "load", lambda self: (called.append(1), orig(self))[1])
    rejected(data)
    assert called == [], "pixels were decoded before the dimension check"


def test_header_only_bomb_rejected():
    rejected(imgutil.huge_png_header_only(20000, 20000))
    rejected(imgutil.huge_png_header_only(8193, 300))


def test_50mp_rejected():
    data = imgutil.big_valid_png(7072, 7072)  # 50.0 MP, sides under 8192
    assert len(data) < MAX_REFERENCE_BYTES
    e = rejected(data)
    assert "40000000" in e.message


def test_pillow_warning_band_becomes_error(monkeypatch):
    # Between 1x and 2x MAX_IMAGE_PIXELS Pillow only warns; we turn that warning into a rejection.
    monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", 300 * 300)
    data = imgutil.face_png(400, 400)  # 160k px: inside the 1x..2x band
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        rejected(data)


def test_side_limits():
    assert load_reference(imgutil.face_png(256, 256)).rgb.shape == (256, 256, 3)
    rejected(imgutil.face_png(255, 400))
    rejected(imgutil.face_png(400, 255))
    rejected(imgutil.huge_png_header_only(8193, 512))
    assert load_reference(imgutil.big_valid_png(8192, 256)).orig_size == (8192, 256)


def test_long_side_downscaled_and_scale_kept():
    ref = load_reference(imgutil.face_jpeg(3000, 2000))
    assert ref.rgb.shape == (1024, 1536, 3)
    assert ref.scale == pytest.approx(1536 / 3000)
    assert ref.orig_size == (3000, 2000)
    assert ref.warnings == ("reference_downscaled",)
    assert load_reference(imgutil.face_jpeg(1536, 800)).warnings == ()


# ------------------------------------------------------------------ corrupt / animated
def test_truncated_rejected():
    for data in (imgutil.face_png(400, 400), imgutil.face_jpeg(400, 400), imgutil.face_webp(400, 400)):
        rejected(data[: len(data) // 2])
        rejected(data[:40])


def test_corrupted_middle_rejected():
    data = bytearray(imgutil.face_png(400, 400))
    mid = len(data) // 2
    data[mid : mid + 64] = b"\xff" * 64
    rejected(bytes(data))


def test_truncated_flag_untouched():
    from PIL import ImageFile

    assert ImageFile.LOAD_TRUNCATED_IMAGES is False


@pytest.mark.parametrize("fmt", ["WEBP", "PNG"])
def test_animated_rejected(fmt):
    frames = [Image.fromarray(imgutil.face_like_rgb(300, 300, seed=i)) for i in range(3)]
    buf = io.BytesIO()
    frames[0].save(buf, format=fmt, save_all=True, append_images=frames[1:], duration=100, loop=0)
    e = rejected(buf.getvalue())
    assert "Animated" in e.message


def test_single_frame_apng_ok():
    buf = io.BytesIO()
    Image.fromarray(imgutil.face_like_rgb(300, 300)).save(buf, format="PNG", save_all=True)
    assert load_reference(buf.getvalue()).format == "PNG"


# ------------------------------------------------------------------ modes
def test_rgba_composited_on_white():
    arr = np.zeros((300, 300, 4), dtype=np.uint8)
    arr[..., 0] = 200
    arr[:150, :, 3] = 0  # top half fully transparent
    arr[150:, :, 3] = 255
    ref = load_reference(imgutil.encode(Image.fromarray(arr, "RGBA"), "PNG"))
    assert tuple(ref.rgb[10, 10]) == (255, 255, 255)
    assert tuple(ref.rgb[290, 10]) == (200, 0, 0)


def test_la_and_p_with_transparency():
    la = Image.new("LA", (300, 300), (50, 0))
    ref = load_reference(imgutil.encode(la, "PNG"))
    assert tuple(ref.rgb[0, 0]) == (255, 255, 255)
    p = Image.new("P", (300, 300), 1)
    p.putpalette([0, 0, 0, 10, 20, 30] + [0] * 762)
    buf = io.BytesIO()
    p.save(buf, format="PNG", transparency=1)
    assert tuple(load_reference(buf.getvalue()).rgb[5, 5]) == (255, 255, 255)
    p2 = Image.new("P", (300, 300), 1)
    p2.putpalette([0, 0, 0, 10, 20, 30] + [0] * 762)
    assert tuple(load_reference(imgutil.encode(p2, "PNG")).rgb[5, 5]) == (10, 20, 30)


def test_grey_and_cmyk_to_rgb():
    ref = load_reference(imgutil.encode(Image.new("L", (300, 300), 77), "PNG"))
    assert tuple(ref.rgb[0, 0]) == (77, 77, 77)
    cmyk = Image.new("CMYK", (300, 300), (0, 255, 255, 0))  # red
    ref = load_reference(imgutil.encode(cmyk, "JPEG", quality=95))
    r, g, b = (int(v) for v in ref.rgb[150, 150])
    assert r > 200 and g < 60 and b < 60
    assert_rgb(ref.rgb)


def test_16bit_grey_scaled_not_white():
    arr = np.full((300, 300), 32768, dtype=np.uint16)
    img = Image.fromarray(arr)  # I;16
    ref = load_reference(imgutil.encode(img, "PNG"))
    assert tuple(ref.rgb[0, 0]) == (128, 128, 128)


def test_one_bit_png():
    img = Image.new("1", (300, 300), 1)
    assert tuple(load_reference(imgutil.encode(img, "PNG")).rgb[0, 0]) == (255, 255, 255)


# ------------------------------------------------------------------ EXIF orientation 1..8
def _marker_image() -> Image.Image:
    arr = np.zeros((300, 400, 3), dtype=np.uint8)
    arr[:20, :20] = (255, 0, 0)  # red marker at the stored top-left
    return Image.fromarray(arr)


@pytest.mark.parametrize(
    ("orientation", "size", "marker"),
    [
        (1, (400, 300), "tl"),
        (2, (400, 300), "tr"),
        (3, (400, 300), "br"),
        (4, (400, 300), "bl"),
        (5, (300, 400), "tl"),
        (6, (300, 400), "tr"),
        (7, (300, 400), "br"),
        (8, (300, 400), "bl"),
    ],
)
def test_exif_orientations(orientation, size, marker):
    img = _marker_image()
    exif = Image.Exif()
    exif[0x0112] = orientation
    data = imgutil.encode(img, "JPEG", quality=95, exif=exif.tobytes())
    ref = load_reference(data)
    w, h = size
    assert ref.orig_size == size and ref.rgb.shape == (h, w, 3)
    corners = {"tl": ref.rgb[5, 5], "tr": ref.rgb[5, w - 6], "bl": ref.rgb[h - 6, 5], "br": ref.rgb[h - 6, w - 6]}
    red = {k: v[0] > 150 and v[1] < 90 for k, v in corners.items()}
    assert red[marker] and sum(red.values()) == 1, red


def test_malformed_exif_orientation_ignored():
    img = _marker_image()
    exif = Image.Exif()
    exif[0x0112] = 99  # invalid
    ref = load_reference(imgutil.encode(img, "JPEG", quality=95, exif=exif.tobytes()))
    assert ref.orig_size == (400, 300)
    junk = imgutil.encode(img, "JPEG", quality=95, exif=b"Exif\x00\x00garbage-not-tiff")
    assert load_reference(junk).orig_size == (400, 300)


# ------------------------------------------------------------------ C6 / C7
def test_to_uint8_rounding_and_clip():
    a = np.array([[[0.0, 0.5, 1.0], [-0.2, 1.3, 0.999]]], dtype=np.float32)
    out = to_uint8(a)
    assert_rgb(out)
    assert out.tolist() == [[[0, 128, 255], [0, 255, 255]]]
    assert to_uint8(a[None]).shape == (1, 2, 3)  # batch of 1 accepted


@pytest.mark.parametrize("bad_value", [np.nan, np.inf, -np.inf])
def test_to_uint8_non_finite_is_internal_33(bad_value):
    a = np.full((4, 4, 3), 0.5, dtype=np.float32)
    a[2, 3, 1] = bad_value
    with pytest.raises(JobError) as ei:
        to_uint8(a)
    e = ei.value
    assert (e.code, e.reason, e.retryable, e.retire) == (ErrorCode.INTERNAL, "non_finite_output", False, True)


def test_dark_image_is_accepted():
    out = to_uint8(np.zeros((8, 8, 3), dtype=np.float32))
    assert out.max() == 0


def test_to_uint8_shape_checks():
    with pytest.raises(ValueError):
        to_uint8(np.zeros((4, 4), dtype=np.float32))
    with pytest.raises(ValueError):
        to_uint8(np.zeros((4, 4, 3), dtype=np.uint8))


def test_webp_round_trip_size_mode_and_no_metadata():
    rgb = imgutil.face_like_rgb(832, 1216)
    webp = encode_webp(rgb)
    assert webp[:4] == b"RIFF" and webp[8:12] == b"WEBP"
    with Image.open(io.BytesIO(webp)) as im:
        assert im.format == "WEBP" and im.mode == "RGB" and im.size == (832, 1216)
        assert "exif" not in im.info and "icc_profile" not in im.info and "xmp" not in im.info
    for tag in (b"EXIF", b"ICCP", b"XMP "):
        assert tag not in webp
    dec = decode_rgb(webp)
    assert_rgb(dec)
    assert dec.shape == rgb.shape
    assert np.abs(dec.astype(int) - rgb.astype(int)).mean() < 6  # q=90 is close
    assert encode_webp(rgb) == webp  # deterministic bytes
    assert np.array_equal(decode_rgb(webp), dec)
