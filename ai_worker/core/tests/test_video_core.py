"""Video plug-in pure rules: filter strings, plan sizes, source loading, registry, the MP4 box walk."""

from __future__ import annotations

import io
import math
import re
import struct
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

import imgutil
from clipcart_core.video import api, ffmpeg, prepare, registry
from clipcart_core.video import kenburns as kb
from clipcart_core.video.kenburns import KenBurnsEngine, build_filter


def _quoted_parts(s: str) -> tuple[str, str]:
    """(text outside single quotes, text inside them)."""
    outside, inside, q = [], [], False
    for ch in s:
        if ch == "'":
            q = not q
            continue
        (inside if q else outside).append(ch)
    return "".join(outside), "".join(inside)


# ------------------------------------------------------------------ build_filter
E71 = "((on/71)*(on/71)*(3-2*(on/71)))"


@pytest.mark.parametrize(
    ("motion", "z", "x"),
    [
        ("zoom_in", f"1+0.15*{E71}", "(iw-iw/zoom)/2"),
        ("auto", f"1+0.15*{E71}", "(iw-iw/zoom)/2"),
        ("zoom_out", f"1.15-0.15*{E71}", "(iw-iw/zoom)/2"),
        ("pan_left", "1.12", f"(iw-iw/zoom)*(1-{E71})"),
        ("pan_right", "1.12", f"(iw-iw/zoom)*{E71}"),
    ],
)
def test_build_filter_exact(motion: str, z: str, x: str) -> None:
    got = build_filter(motion, 1024, 576, 24, 72)
    assert got == (f"zoompan=z='{z}':x='{x}':y='(ih-ih/zoom)/2':d=72:s=1024x576:fps=24,setsar=1,format=yuv420p")


@pytest.mark.parametrize("duration", [3, 4, 5])
@pytest.mark.parametrize("motion", api.MOTIONS)
def test_build_filter_frames_and_no_commas_in_expressions(motion: str, duration: int) -> None:
    n = 24 * duration
    got = build_filter(motion, 768, 768, 24, n)
    outside, inside = _quoted_parts(got)
    assert "," not in inside
    assert outside.count(",") == 2  # zoompan , setsar , format
    assert f":d={n}:" in got and "s=768x768" in got
    if motion not in ("pan_left", "pan_right"):
        assert f"(on/{n - 1})" in got


@pytest.mark.parametrize("bad", ["spin", "zoom_in'; rm -rf /", "", "ZOOM_IN", "zoom_in ", None, 1])
def test_build_filter_rejects_unknown_camera(bad) -> None:
    with pytest.raises(ValueError):
        build_filter(bad, 1024, 576, 24, 72)


def test_build_filter_needs_two_frames_and_ints() -> None:
    with pytest.raises(ValueError):
        build_filter("zoom_in", 1024, 576, 24, 1)
    with pytest.raises(ValueError):
        build_filter("zoom_in", "1024", 576, 24, 72)  # type: ignore[arg-type]
    for bad in (-1, 101, 50.5, "50", True, None):
        with pytest.raises(ValueError):
            build_filter("zoom_in", 1024, 576, 24, 72, intensity=bad)  # type: ignore[arg-type]
    for bad in (-1, 1.5, True, "1"):
        with pytest.raises(ValueError):
            build_filter("handheld", 1024, 576, 24, 72, seed=bad)  # type: ignore[arg-type]


# ------------------------------------------------------------------ V3 camera presets
def _req(camera: str = "auto", aspect: str = "square", duration: int = 3, seed: int = 7, intensity: int = 50,
         end=None) -> api.VideoRequest:
    return api.VideoRequest(aspect=aspect, duration_s=duration, seed=seed, camera=camera, intensity=intensity,
                            end_image=end)


def test_fmt_and_clamp() -> None:
    assert [kb.fmt(x) for x in (0, 0.0, -0.0, 1.15, 1.12, 0.15, 1.5, 1.25, 1 / 3, 2.0)] == [
        "0", "0", "0", "1.15", "1.12", "0.15", "1.5", "1.25", "0.3333", "2"]
    expr = kb.clamp01("u")
    for u in (-3.0, -0.1, 0.0, 0.25, 0.5, 1.0, 1.7, 9.0):
        assert eval(expr, {"abs": abs}, {"u": u}) == pytest.approx(min(1.0, max(0.0, u)))  # noqa: S307
    assert "," not in expr and "," not in kb.smooth(expr)


def _quoted(s: str) -> list[str]:
    parts = s.split("'")
    return parts[1::2]


def _skeleton(s: str) -> str:
    parts = s.split("'")
    return "'".join(p if i % 2 == 0 else "Q" for i, p in enumerate(parts))


EXPECTED_SKELETON = {
    "": "zoompan=z='Q':x='Q':y='Q':d=72:s=768x768:fps=24,setsar=1,format=yuv420p",
    "tmix3": "zoompan=z='Q':x='Q':y='Q':d=72:s=768x768:fps=24,tmix=frames=3,setsar=1,format=yuv420p",
    "tmix5": "zoompan=z='Q':x='Q':y='Q':d=72:s=768x768:fps=24,tmix=frames=5,setsar=1,format=yuv420p",
    "persp": ("zoompan=z='Q':x='Q':y='Q':d=72:s=768x768:fps=24,perspective=x0='Q':y0='Q':x1='Q':y1='Q':x2='Q':"
              "y2='Q':x3='Q':y3='Q':eval=frame,setsar=1,format=yuv420p"),
}
EXTRA = {"crash_zoom": "tmix3", "whip_pan": "tmix5", "orbit_left": "persp", "orbit_right": "persp"}


@pytest.mark.parametrize("intensity", [0, 50, 100])
@pytest.mark.parametrize("camera", api.CAMERAS)
def test_every_camera_is_a_fixed_skeleton_of_safe_expressions(camera: str, intensity: int) -> None:
    f = build_filter(camera, 768, 768, 24, 72, intensity=intensity, seed=123456789)
    assert _skeleton(f) == EXPECTED_SKELETON[EXTRA.get(camera, "")]
    for q in _quoted(f):
        assert re.fullmatch(r"[0-9a-zA-Z_.()*+\-/]+", q), (camera, q)
        assert "," not in q


def _eval_zxy(f: str, on: int, iw: int = 1536, ih: int = 1536) -> tuple[float, float, float]:
    """Evaluate zoompan's z, then x and y (they read `zoom`) like ffmpeg does, in Python."""
    z_s, x_s, y_s = _quoted(f)[:3]
    env = {"abs": abs, "sin": math.sin}
    z = eval(z_s, env, {"on": on})  # noqa: S307 - our own numeric expressions
    var = {"on": on, "iw": iw, "ih": ih, "zoom": z}
    return z, eval(x_s, env, var), eval(y_s, env, var)  # noqa: S307


@pytest.mark.parametrize("camera", api.CAMERAS)
def test_intensity_zero_is_a_still_frame(camera: str) -> None:
    f = build_filter(camera, 768, 768, 24, 72, intensity=0, seed=99)
    for on in (0, 17, 35, 71):
        z, x, y = _eval_zxy(f, on)
        assert (z, x, y) == pytest.approx((1.0, 0.0, 0.0), abs=1e-9), (camera, on)
        if camera in ("orbit_left", "orbit_right"):  # the perspective corners stay on the frame corners
            corners = [eval(q, {}, {"on": on, "W": 768, "H": 768}) for q in _quoted(f)[3:]]  # noqa: S307
            assert corners == pytest.approx([0, 0, 768, 0, 0, 768, 768, 768])


@pytest.mark.parametrize("intensity", [50, 100])
@pytest.mark.parametrize("camera", api.CAMERAS)
def test_every_camera_stays_inside_the_image(camera: str, intensity: int) -> None:
    f = build_filter(camera, 768, 768, 24, 72, intensity=intensity, seed=2**52 - 1)
    seen = set()
    for on in range(72):
        z, x, y = _eval_zxy(f, on)
        seen.add((round(z, 6), round(x, 3), round(y, 3)))
        assert 1.0 - 1e-9 <= z <= 1.9 + 1e-9, (camera, on, z)
        assert -1e-6 <= x <= 1536 - 1536 / z + 1e-6 and -1e-6 <= y <= 1536 - 1536 / z + 1e-6, (camera, on, x, y)
    assert (len(seen) > 1) == (camera != "static"), camera  # every preset but static moves


def test_intensity_scales_the_amplitude() -> None:
    e = "((on/71)*(on/71)*(3-2*(on/71)))"
    assert build_filter("dolly_in", 1024, 576, 24, 72, intensity=100).startswith(f"zoompan=z='1+0.5*{e}'")
    assert build_filter("dolly_in", 1024, 576, 24, 72, intensity=70).startswith(f"zoompan=z='1+0.35*{e}'")
    assert build_filter("zoom_out", 1024, 576, 24, 72, intensity=100).startswith(f"zoompan=z='1.3-0.3*{e}'")
    assert build_filter("static", 1024, 576, 24, 72, intensity=100).startswith("zoompan=z='1':x='0':y='0'")
    assert "1+0.9*" in build_filter("crash_zoom", 1024, 576, 24, 72, intensity=100)  # largest zoom 1.9


def test_handheld_phases_come_from_the_seed() -> None:
    a = build_filter("handheld", 768, 768, 24, 72, seed=42)
    assert a == build_filter("handheld", 768, 768, 24, 72, seed=42)
    assert a != build_filter("handheld", 768, 768, 24, 72, seed=43_000)
    huge = build_filter("handheld", 768, 768, 24, 72, seed=2**52 - 1)
    phases = [float(p) for p in re.findall(r"sin\(on\*0\.\d+\+([0-9.]+)\)", huge)]
    assert len(phases) == 4 and all(0 <= p <= 6.27 for p in phases)


def test_orbit_magnitude_is_in_pixels_of_the_height() -> None:
    f = build_filter("orbit_left", 1024, 576, 24, 72, intensity=50)
    assert "y0='28.8-28.8*" in f and "y2='H-28.8+28.8*" in f and f.count("eval=frame") == 1


def test_build_graph_worked_example() -> None:
    """1024x576, 3 s, dolly_in at intensity 70, with an end frame (the plan's example, verified with ffmpeg)."""
    got = kb.build_graph("dolly_in", 1024, 576, 24, 72, intensity=70)
    assert got == (
        "[0:v]zoompan=z='1+0.35*((on/59)*(on/59)*(3-2*(on/59)))':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)*0.35'"
        ":d=60:s=1024x576:fps=24,setsar=1,format=yuv420p[a];"
        "[1:v]zoompan=z='1':x='0':y='0':d=36:s=1024x576:fps=24,setsar=1,format=yuv420p[b];"
        "[a][b]xfade=transition=fade:duration=1:offset=1.5,format=yuv420p[v]")


@pytest.mark.parametrize("d", range(1, 11))
def test_end_frame_plan_adds_up_for_every_duration(d: int) -> None:
    p = kb.end_frame_plan(24, 24 * d)
    assert p["O"] + p["N2"] == p["N"] == 24 * d and p["O"] + p["NX"] == p["N1"] and p["NH"] == 12
    g = kb.build_graph("orbit_right", 768, 768, 24, 24 * d, intensity=100, seed=5)
    assert g.count("xfade=transition=fade") == 1 and g.count(";") == 2 and g.endswith("[v]")
    dur, off = re.search(r"duration=([0-9.]+):offset=([0-9.]+),", g).groups()
    assert float(dur) * 24 == p["NX"] and float(off) * 24 == p["O"]  # exact decimals
    assert len(dur.split(".")[-1]) <= 2 and len(off.split(".")[-1]) <= 2
    assert f":d={p['N1']}:" in g and f":d={p['N2']}:" in g and f"(on/{p['N1'] - 1})" in g


@pytest.mark.parametrize("camera", api.CAMERAS)
def test_build_graph_has_no_paths_and_safe_expressions(camera: str) -> None:
    g = kb.build_graph(camera, 768, 768, 24, 96, intensity=60, seed=31)
    assert ":\\" not in g and "/tmp" not in g and ".png" not in g
    for q in _quoted(g):
        assert re.fullmatch(r"[0-9a-zA-Z_.()*+\-/]+", q), (camera, q)


def test_build_graph_rejects_odd_frame_counts() -> None:
    for fps, frames in ((24, 70), (30, 90), (24, 0)):
        with pytest.raises(ValueError):
            kb.build_graph("auto", 768, 768, fps, frames)


@pytest.mark.parametrize(("aspect", "src", "size"), [
    ("landscape", (1000, 1000), (1024, 576)),
    ("portrait", (1000, 1000), (576, 1024)),
    ("square", (1000, 600), (768, 768)),
    ("source", (1024, 1024), (1024, 1024)),
    ("source", (1001, 667), (1024, 688)),
    ("source", (1215, 1216), (1024, 1024)),
    ("source", (667, 1001), (688, 1024)),
    ("source", (64, 10000), (256, 1024)),
    ("source", (10000, 64), (1024, 256)),
])
def test_plan_sizes(aspect: str, src: tuple[int, int], size: tuple[int, int]) -> None:
    s = KenBurnsEngine().plan(src[0], src[1], _req(aspect=aspect))
    assert (s.width, s.height) == size
    assert s.width % 16 == 0 and s.height % 16 == 0
    assert 256 <= s.width <= 1280 and 256 <= s.height <= 1280
    assert s.fps == 24 and s.frames == 72 and s.motion == "zoom_in" and s.seed == 7
    assert (s.camera, s.intensity) == ("zoom_in", 50)


@pytest.mark.parametrize("duration", [3, 4, 5])
def test_plan_frames(duration: int) -> None:
    assert KenBurnsEngine().plan(800, 600, _req("pan_left", "landscape", duration)).frames == 24 * duration


@pytest.mark.parametrize("camera", api.CAMERAS)
def test_plan_maps_the_legacy_motion_and_carries_the_controls(camera: str) -> None:
    end = Image.new("RGB", (80, 80))
    s = KenBurnsEngine().plan(800, 600, _req(camera, intensity=80, end=end))
    legacy = api.CAMERA_TO_MOTION[camera]
    assert s.motion == ("zoom_in" if legacy == "auto" else legacy)
    assert s.camera == ("zoom_in" if camera == "auto" else camera)
    assert s.intensity == 80 and s.end_image is end


def test_plan_folds_a_negative_seed_into_range() -> None:
    s = KenBurnsEngine().plan(800, 600, _req("handheld", seed=-1))
    assert s.seed == 2**63 - 1
    assert "sin(on*" in build_filter("handheld", s.width, s.height, 24, 72, seed=s.seed)


def test_plan_rejects_unknowns() -> None:
    e = KenBurnsEngine()
    for req in (_req(aspect="cinema"), _req("spin"), _req(duration=20), _req(intensity=101), _req(intensity=True)):
        with pytest.raises(ValueError):
            e.plan(800, 600, req)  # 20 s = 480 frames > MAX_FRAMES


def test_engine_identity() -> None:
    e = KenBurnsEngine()
    assert (e.name, e.version, e.needs_gpu) == ("kenburns", "2", False)
    assert api.engine_label(e) == "kenburns@2"


FILTERS_SAMPLE = """Filters:
  T.. = Timeline support
  .S. = Slice threading
  A = Audio input/output
  | = Source or sink filter
  ------
 TS aap               AA->A      Apply Affine Projection algorithm to first audio stream.
 .. lenscorrect       V->V       Rectify the image by correcting for lens distortion (no perspective change).
 TS tmix              V->V       Mix successive video frames.
 .S xfade             VV->V      Cross fade one video with another video.
 .. zoompan           V->V       Apply Zoom & Pan effect.
 TSC hqdn3d           V->V       Apply a High Quality 3D Denoiser.
"""


def test_parse_filters_reads_the_name_column_only() -> None:
    names = ffmpeg.parse_filters(FILTERS_SAMPLE)
    assert {"aap", "lenscorrect", "tmix", "xfade", "zoompan", "hqdn3d"} == names
    assert "perspective" not in names and "Timeline" not in names


def _fake_ffmpeg(monkeypatch: pytest.MonkeyPatch, filters: set[str], encoder: str = "libx264") -> None:
    lines = "\n".join(f" .. {n:<18} V->V       x." for n in sorted(filters))
    monkeypatch.setattr(ffmpeg, "find_tools", lambda environ=None: ffmpeg.Tools("ffmpeg", "ffprobe"))
    monkeypatch.setattr(ffmpeg, "_run_text", lambda argv, timeout=30.0: (
        f" V....D {encoder}  H.264" if "-encoders" in argv else f"Filters:\n  ------\n{lines}\n"))


ALL_FILTERS = {"zoompan", "xfade", "tmix", "perspective", "setsar", "format"}


@pytest.mark.parametrize(("missing", "lost_cameras"), [
    (set(), set()),
    ({"tmix"}, {"crash_zoom", "whip_pan"}),
    ({"perspective"}, {"orbit_left", "orbit_right"}),
    ({"xfade"}, set()),
])
def test_check_narrows_capabilities_to_the_filters(monkeypatch, missing, lost_cameras) -> None:
    _fake_ffmpeg(monkeypatch, ALL_FILTERS - missing)
    e = KenBurnsEngine()
    e.check()
    caps = e.capabilities
    assert set(api.CAMERAS) - caps.cameras == lost_cameras
    assert caps.end_frame is ("xfade" not in missing)
    assert caps.intensity is True and caps.durations == api.DURATIONS and caps.aspects == api.ASPECTS
    assert KenBurnsEngine.capabilities == kb.KENBURNS_CAPABILITIES  # the class default is untouched


def test_check_without_zoompan_is_unavailable(monkeypatch) -> None:
    _fake_ffmpeg(monkeypatch, ALL_FILTERS - {"zoompan"})
    with pytest.raises(api.EngineUnavailable) as ei:
        KenBurnsEngine().check()
    assert ei.value.reason == "no_zoompan"


# ------------------------------------------------------------------ V3 request parsing and capabilities
IMG_ID = "11111111-2222-4333-8444-555555555555"
GEN_ID = "22222222-2222-4333-8444-555555555555"
ROW = {"motion": "pan_left", "aspect": "square", "duration_s": 3, "seed": 9, "settings": {}}


def test_parse_request_v2_row_reads_the_motion_column() -> None:
    req, end = api.parse_request(ROW)
    assert req == api.VideoRequest(aspect="square", duration_s=3, seed=9, camera="pan_left", intensity=50)
    assert end is None
    assert api.parse_request({**ROW, "settings": None})[0].camera == "pan_left"


def test_parse_request_v1_round_trip() -> None:
    settings = {"v": 1, "camera": "dolly_in", "intensity": 70,
                "end": {"kind": "generation_image", "imageId": IMG_ID, "generationId": GEN_ID}, "future": [1]}
    req, end = api.parse_request({**ROW, "motion": "zoom_in", "settings": settings})
    assert (req.camera, req.intensity) == ("dolly_in", 70)
    assert end == api.EndFrameRef("generation_image", image_id=IMG_ID, generation_id=GEN_ID)
    req, end = api.parse_request({**ROW, "settings": {"v": 1, "camera": "static", "intensity": 0,
                                                       "end": {"kind": "character_photo", "photoId": IMG_ID}}})
    assert (req.camera, req.intensity) == ("static", 0)
    assert end == api.EndFrameRef("character_photo", photo_id=IMG_ID)


@pytest.mark.parametrize("settings", [
    {"camera": "spin"}, {"camera": "ZOOM_IN"}, {"camera": None}, {"camera": 1},
    {"intensity": -1}, {"intensity": 101}, {"intensity": 50.5}, {"intensity": "50"}, {"intensity": True},
    {"intensity": None},
    {"end": [IMG_ID]}, {"end": 5}, {"end": {"kind": "video", "imageId": IMG_ID}},
    {"end": {"kind": "generation_image", "imageId": "not-a-uuid"}},
    {"end": {"kind": "generation_image", "imageId": IMG_ID, "generationId": "x"}},
    {"end": {"kind": "generation_image", "imageId": IMG_ID, "photoId": IMG_ID}},
    {"end": {"kind": "character_photo", "imageId": IMG_ID}},
    {"end": {"kind": "character_photo", "photoId": IMG_ID, "imageId": IMG_ID}},
    {"v": 2}, {"v": True},
])
def test_parse_request_rejects_tampered_settings(settings: dict) -> None:
    with pytest.raises(ValueError):
        api.parse_request({**ROW, "settings": settings})


def test_parse_request_rejects_a_non_object_and_a_bad_motion() -> None:
    with pytest.raises(ValueError):
        api.parse_request({**ROW, "settings": "camera=static"})
    with pytest.raises(ValueError):
        api.parse_request({**ROW, "motion": "spin"})


def test_capabilities_unsupported_and_json() -> None:
    req = api.VideoRequest(aspect="square", duration_s=3, seed=1, camera="dolly_in", intensity=80)
    assert api.FULL_CAPABILITIES.unsupported(req, True) == []
    assert api.LEGACY_CAPABILITIES.unsupported(req, True) == ["camera", "end_frame", "intensity"]
    assert api.LEGACY_CAPABILITIES.unsupported(api.VideoRequest("square", 3, 1, "zoom_in", 50), False) == []
    narrow = api.VideoCapabilities(frozenset({"auto"}), True, False, durations=(3,), aspects=("square",))
    assert narrow.unsupported(api.VideoRequest("source", 5, 1, "auto"), False) == ["duration", "aspect"]
    j = api.FULL_CAPABILITIES.to_json()
    assert list(j) == ["cameras", "intensity", "endFrame", "durations", "aspects"]
    assert j["cameras"] == list(api.CAMERAS) and j["durations"] == [3, 4, 5] and j["aspects"] == list(api.ASPECTS)
    assert api.LEGACY_CAPABILITIES.to_json()["cameras"] == list(api.MOTIONS)
    assert api.capabilities_of(object()) == api.LEGACY_CAPABILITIES


def test_video_settings_v2_keyword_form_still_builds() -> None:
    s = api.VideoSettings(width=768, height=768, fps=24, frames=72, duration_s=3, motion="zoom_in", seed=1)
    assert (s.camera, s.intensity, s.end_image, s.extra) == (None, 50, None, {})


# ------------------------------------------------------------------ prepare
def _png(img: Image.Image, **kw) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG", **kw)
    return buf.getvalue()


def test_load_source_exif_rotation() -> None:
    img = Image.fromarray(imgutil.face_like_rgb(200, 100))
    exif = Image.Exif()
    exif[0x0112] = 6  # rotate 90 CW on display
    buf = io.BytesIO()
    img.save(buf, format="JPEG", exif=exif)
    out = prepare.load_source(buf.getvalue())
    assert out.mode == "RGB" and out.size == (100, 200)


@pytest.mark.parametrize("mode", ["P", "LA", "RGBA", "CMYK", "L", "RGB"])
def test_load_source_modes_become_rgb(mode: str) -> None:
    img = Image.fromarray(imgutil.face_like_rgb(128, 96)).convert(mode)
    data = imgutil.encode(img, "TIFF" if mode == "CMYK" else "PNG")
    out = prepare.load_source(data)
    assert out.mode == "RGB" and out.size == (128, 96)


def test_load_source_rgba_flattens_on_white() -> None:
    img = Image.new("RGBA", (80, 80), (255, 0, 0, 0))
    out = prepare.load_source(_png(img))
    assert out.getpixel((10, 10)) == (255, 255, 255)


def test_load_source_16bit() -> None:
    arr = (np.linspace(0, 65535, 100 * 80).reshape(80, 100)).astype("uint16")
    img = Image.fromarray(arr)
    assert img.mode.startswith("I;16")
    out = prepare.load_source(_png(img))
    assert out.mode == "RGB" and out.size == (100, 80)
    assert out.getpixel((99, 79))[0] >= 250 and out.getpixel((0, 0))[0] <= 5


def _png_header(w: int, h: int) -> bytes:
    """A PNG whose IHDR claims w x h with almost no pixel data (decoding would explode)."""
    import zlib

    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(b"\x00")) + chunk(b"IEND", b"")


def test_load_source_too_large_before_decode(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = []
    real_load = Image.Image.load
    monkeypatch.setattr(Image.Image, "load", lambda self: calls.append(1) or real_load(self))
    with pytest.raises(api.SourceInvalid) as ei:
        prepare.load_source(_png_header(8000, 8000))  # 64 MP
    assert ei.value.reason == "source_too_large" and ei.value.code == "VALIDATION_FAILED"
    assert not ei.value.retryable
    assert calls == []


def test_load_source_too_small_and_garbage() -> None:
    with pytest.raises(api.SourceInvalid) as ei:
        prepare.load_source(_png(Image.new("RGB", (1, 10000))))
    assert ei.value.reason == "source_too_small"
    with pytest.raises(api.SourceInvalid) as ei:
        prepare.load_source(b"definitely not an image")
    assert ei.value.reason == "source_unreadable"


def test_fit_crops_and_rejects_tiny_crops() -> None:
    img = Image.fromarray(imgutil.face_like_rgb(300, 200))
    out = prepare.fit(img, 160, 160, supersample=2)
    assert out.size == (320, 320)
    with pytest.raises(api.SourceInvalid) as ei:
        prepare.fit(Image.new("RGB", (64, 10000)), 1024, 576)  # crop is 64x36
    assert ei.value.reason == "source_too_small"


def test_output_size_unknown_aspect() -> None:
    with pytest.raises(ValueError):
        prepare.output_size("wide", 10, 10, 1024, 16)


# ------------------------------------------------------------------ registry
def test_registry_default_env_override() -> None:
    assert registry.engine_name(None, {}) == "kenburns"
    assert registry.engine_name(None, {"CLIPCART_VIDEO_ENGINE": "ltx"}) == "ltx"
    assert registry.engine_name("kenburns", {"CLIPCART_VIDEO_ENGINE": "ltx"}) == "kenburns"
    assert isinstance(registry.load_engine("kenburns"), KenBurnsEngine)


def test_registry_unknown_lists_known() -> None:
    with pytest.raises(ValueError, match="kenburns"):
        registry.load_engine("ltx")


def test_kenburns_never_imports_torch() -> None:
    code = (
        "import sys; from clipcart_core.video import registry, api; e = registry.load_engine('kenburns'); "
        "e.plan(800, 600, api.VideoRequest('square', 3, 1)); "
        "assert 'torch' not in sys.modules, 'torch imported'; "
        "assert 'clipcart_core.video.ltx' not in sys.modules; print('ok')"
    )
    r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60, check=False)
    assert r.returncode == 0 and r.stdout.strip() == "ok", r.stderr[-2000:]


# ------------------------------------------------------------------ ffmpeg (no ffmpeg needed)
def test_find_tools_missing_explicit_path(tmp_path: Path) -> None:
    with pytest.raises(api.EngineUnavailable) as ei:
        ffmpeg.find_tools({"CLIPCART_FFMPEG": str(tmp_path / "nope.exe"), "CLIPCART_FFPROBE": str(tmp_path / "x")})
    assert ei.value.reason == "ffmpeg_missing" and ei.value.retryable


def test_find_tools_not_on_path(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ffmpeg.shutil, "which", lambda _name: None)
    with pytest.raises(api.EngineUnavailable) as ei:
        ffmpeg.find_tools({})
    assert ei.value.reason == "ffmpeg_missing"


def _box(kind: bytes, body: bytes = b"") -> bytes:
    return struct.pack(">I", 8 + len(body)) + kind + body


def _box64(kind: bytes, body: bytes) -> bytes:
    return struct.pack(">I", 1) + kind + struct.pack(">Q", 16 + len(body)) + body


@pytest.mark.parametrize(
    ("data", "expected"),
    [
        (_box(b"ftyp", b"isom") + _box(b"moov", b"x" * 10) + _box(b"mdat", b"y" * 50), True),
        (_box(b"ftyp", b"isom") + _box(b"mdat", b"y" * 50) + _box(b"moov", b"x" * 10), False),
        (_box(b"ftyp", b"isom") + _box(b"free") + _box64(b"moov", b"x") + _box(b"mdat"), True),
        (_box(b"ftyp", b"isom") + _box64(b"mdat", b"y" * 20) + _box(b"moov"), False),
        (_box(b"ftyp", b"isom") + struct.pack(">I", 0) + b"mdat" + b"zzz", False),  # size 0 = to the end
        (_box(b"ftyp", b"isom"), False),  # no moov
        (b"\x00\x00\x00\x04abcd", False),  # broken size
    ],
)
def test_moov_before_mdat(tmp_path: Path, data: bytes, expected: bool) -> None:
    p = tmp_path / "x.mp4"
    p.write_bytes(data)
    assert ffmpeg.moov_before_mdat(p) is expected


def test_last_frame_reads_the_newest_block(tmp_path: Path) -> None:
    p = tmp_path / "progress.txt"
    assert ffmpeg.last_frame(p) is None
    p.write_text("frame=3\nfps=0.0\nprogress=continue\nframe=40\nfps=1\nprogress=end\n")
    assert ffmpeg.last_frame(p) == 40


def test_output_problems() -> None:
    ok = {"codec": "h264", "pix_fmt": "yuv420p", "width": 768, "height": 768, "duration_s": 3.0, "size": 1000}
    assert ffmpeg.output_problems(ok, 768, 768, 24, 3, True, 2000) == []
    bad = {**ok, "pix_fmt": "yuv444p", "duration_s": 3.2, "size": 3000}
    probs = ffmpeg.output_problems(bad, 768, 768, 24, 3, False, 2000)
    assert {p.split("=")[0] for p in probs} == {"pix_fmt", "duration", "moov_after_mdat", "bytes"}


def test_error_classes_map_to_codes() -> None:
    assert (api.EngineUnavailable().code, api.EngineUnavailable().retryable) == ("ENGINE_UNAVAILABLE", True)
    assert (api.VideoTimeout().code, api.VideoTimeout().retryable) == ("TIMEOUT", True)
    assert (api.EngineFailed().code, api.EngineFailed().reason, api.EngineFailed().retryable) == (
        "INTERNAL", "encode_failed", False)
    assert api.GpuOutOfMemory().retryable is True
