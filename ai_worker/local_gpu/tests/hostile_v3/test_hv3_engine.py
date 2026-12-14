"""Hostile V3: the Ken Burns v2 plug-in, its filter strings and the settings parser under hostile inputs
(offline: no DB, no ffmpeg run; one fake popen captures argv).

- ffmpeg argument safety: only numbers and table expressions ever reach the filter string / filter graph, for every
  camera, intensity and seed; paths are separate argv elements; the prompt and settings.extra never reach argv.
- parse_request: every malformed settings value is a ValueError (the worker maps it to a final invalid_payload),
  never another exception type and never silently accepted.
- capabilities: narrowing by ffmpeg filters, junk `capabilities` attributes, the unsupported() rules.
"""

from __future__ import annotations

import re
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

from clipcart_core.timing import Deadline
from clipcart_core.video import api as vapi
from clipcart_core.video import ffmpeg, kenburns
from clipcart_core.video.kenburns import KenBurnsEngine, build_filter, build_graph, capabilities_for

U = str(uuid.uuid4())
INTENSITIES = (0, 1, 5, 49, 50, 51, 99, 100)
SEEDS = (0, 1, 6, 7, 2**31 - 1, 2**52 - 1, 2**63 - 1)
QUOTED = re.compile(r"'([^']*)'")
EXPR_OK = re.compile(r"^[0-9a-zA-Z_.()*+\-/]+$")


def _skeleton(s: str) -> str:
    return QUOTED.sub("''", s)


# ------------------------------------------------------------------------------------------- filter strings
@pytest.mark.parametrize("camera", vapi.CAMERAS)
def test_every_camera_intensity_and_seed_gives_a_safe_single_argv_filter(camera):
    skeletons = set()
    for k in INTENSITIES:
        for seed in SEEDS:
            f = build_filter(camera, 1024, 576, 24, 72, intensity=k, seed=seed)
            assert not set(f) & set(";[]|&<>$`\"\\\n\r\t "), (camera, k, seed, f)
            exprs = QUOTED.findall(f)
            assert exprs, f
            for e in exprs:
                assert "," not in e, (camera, k, seed, e)
                assert EXPR_OK.match(e), (camera, k, seed, e)
                assert e != "", (camera, k, seed)
            # outside the quotes: a fixed chain (same skeleton for every intensity and seed of one camera)
            skeletons.add(_skeleton(f))
            assert f.endswith(",setsar=1,format=yuv420p")
    assert len(skeletons) == 1, skeletons


@pytest.mark.parametrize("camera", vapi.CAMERAS)
@pytest.mark.parametrize("d", range(1, 11))
def test_every_end_frame_graph_is_fixed_shape_with_exact_offsets(camera, d):
    g = build_graph(camera, 640, 368, 24, 24 * d, intensity=73, seed=2**52 - 1)
    assert g.count(";") == 2, g
    labels = re.findall(r"\[[^\]]*\]", g)
    assert set(labels) <= {"[0:v]", "[1:v]", "[a]", "[b]", "[v]"}, labels
    assert g.startswith("[0:v]") and g.endswith("[v]") and g.count("xfade=transition=fade") == 1
    assert not set(g) & set("|&<>$`\"\\\n\r\t ")
    m = re.search(r"xfade=transition=fade:duration=([0-9.]+):offset=([0-9.]+)", g)
    assert m, g
    nx, o = 6 * d + 6, 18 * (d - 1)
    assert float(m.group(1)) * 24 == pytest.approx(nx) and float(m.group(2)) * 24 == pytest.approx(o)
    for e in QUOTED.findall(g):
        assert "," not in e and EXPR_OK.match(e), e


@pytest.mark.parametrize("camera", [
    "spin", "ZOOM_IN", " zoom_in", "zoom_in ", "zoom_in\n", "auto\x00", "static;", "handheld'", "__proto__",
    "constructor", "dolly_in,drawtext=text=x", "orbit_left:eval=init", "", None, 1, True, ["auto"], {"camera": "auto"},
])
def test_unknown_camera_never_reaches_a_filter(camera):
    with pytest.raises((ValueError, TypeError)):
        build_filter(camera, 1024, 576, 24, 72)  # type: ignore[arg-type]
    with pytest.raises((ValueError, TypeError)):
        build_graph(camera, 1024, 576, 24, 72)  # type: ignore[arg-type]


@pytest.mark.parametrize("intensity", [-1, 101, 10**9, 50.0, 50.5, "50", True, False, None, float("nan")])
def test_bad_intensity_is_a_value_error(intensity):
    with pytest.raises(ValueError):
        build_filter("dolly_in", 1024, 576, 24, 72, intensity=intensity)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        KenBurnsEngine().plan(800, 600, vapi.VideoRequest("square", 3, 1, "dolly_in", intensity))  # type: ignore[arg-type]


@pytest.mark.parametrize("seed", [-1, 1.5, "7", True, None])
def test_bad_seed_is_a_value_error(seed):
    with pytest.raises(ValueError):
        build_filter("handheld", 1024, 576, 24, 72, seed=seed)  # type: ignore[arg-type]


def test_intensity_zero_is_static_for_every_camera():
    for camera in vapi.CAMERAS:
        f = build_filter(camera, 640, 368, 24, 72, intensity=0, seed=12345)
        z = QUOTED.findall(f)[0]
        # zoom 1 (or 1+0*x) means iw-iw/zoom = 0: no move left in x/y
        assert re.fullmatch(r"1(\+0\*.*|-0\*.*)?", z), (camera, z)
        assert "tmix" not in f or camera in ("crash_zoom", "whip_pan")


def test_handheld_phases_bounded_for_huge_seeds():
    for seed in (2**52 - 1, 2**63 - 1, 10**30):
        for p in kenburns._phases(seed):
            assert 0 <= float(p) < 6.29, (seed, p)


@pytest.mark.parametrize("d", range(1, 11))
def test_end_frame_plan_never_runs_short(d):
    p = kenburns.end_frame_plan(24, 24 * d)
    assert p["N1"] >= 2 and p["N2"] >= 2 and p["O"] >= 0
    assert p["O"] + p["N2"] == p["N"] and p["O"] + p["NX"] == p["N1"]


@pytest.mark.parametrize("fps,frames", [(25, 75), (24, 73), (24, 12), (24, 0), (True, 72), (24, 72.0)])
def test_end_frame_plan_rejects_odd_frame_plans(fps, frames):
    with pytest.raises(ValueError):
        kenburns.end_frame_plan(fps, frames)  # type: ignore[arg-type]


# ----------------------------------------------------------------------------------- argv capture (fake popen)
class _Captured(Exception):
    pass


def _capture_make_video(tmp_path: Path, settings: vapi.VideoSettings, prompt: str, monkeypatch) -> list[str]:
    seen: list[list[str]] = []

    def fake_run(args, total, ctx, *, tools=None, popen=None, cap_s=None):  # noqa: ARG001
        seen.append([str(a) for a in args])
        raise _Captured

    monkeypatch.setattr(ffmpeg, "run_ffmpeg", fake_run)
    eng = KenBurnsEngine()
    eng._tools = ffmpeg.Tools("ffmpeg-not-run", "ffprobe-not-run")  # never executed
    ctx = vapi.RunContext(on_progress=lambda s, f: None, deadline=Deadline(60), should_stop=lambda: False, tmp_dir=tmp_path)
    with pytest.raises(_Captured):
        eng.make_video(Image.new("RGB", (900, 700), (10, 20, 30)), prompt, settings, tmp_path / "video.mp4", ctx)
    assert len(seen) == 1
    return seen[0]


EVIL_PROMPT = "x';[0:v]drawtext=text=pwned:textfile=C\\:/Windows/win.ini[v];movie=/etc/passwd,'\n--help -i evil"
EVIL_EXTRA = {"x": "y;z", "camera": "zoom_in';movie=x", "-i": "C:/evil.png", "filter_complex": "[0:v]null[v]"}


@pytest.mark.parametrize("with_end", [False, True])
@pytest.mark.parametrize("camera", ["dolly_in", "handheld", "orbit_left", "whip_pan", "static"])
def test_prompt_extra_and_odd_tmp_dir_never_leak_into_argv(tmp_path, monkeypatch, camera, with_end):
    odd = tmp_path / "a ;b [x]',c"
    odd.mkdir()
    eng = KenBurnsEngine()
    req = vapi.VideoRequest("landscape", 3, 2**52 - 1, camera, 85,
                            end_image=Image.new("RGB", (1200, 900), (200, 0, 0)) if with_end else None)
    s = eng.plan(900, 700, req)
    s = vapi.VideoSettings(**{**s.__dict__, "extra": EVIL_EXTRA})
    argv = _capture_make_video(odd, s, EVIL_PROMPT, monkeypatch)
    joined = "\x1f".join(argv)
    assert "pwned" not in joined and "passwd" not in joined and "evil" not in joined and "y;z" not in joined
    graph_flag = "-filter_complex" if with_end else "-vf"
    graph = argv[argv.index(graph_flag) + 1]
    assert str(odd) not in graph, "a path inside the filter graph"
    ins = [argv[i + 1] for i, a in enumerate(argv) if a == "-i"]
    assert len(ins) == (2 if with_end else 1)
    for p in ins:
        assert Path(p).parent == odd, p
    assert argv[-1] == str(odd / "video.mp4")
    if with_end:
        assert argv[argv.index("-map") + 1] == "[v]"
        assert (odd / "end.png").is_file()


def test_v2_built_settings_without_camera_still_render_the_motion(tmp_path, monkeypatch):
    """A VideoSettings built the V2 way (motion only, camera None) must not crash or pick a V3 camera."""
    s = vapi.VideoSettings(width=640, height=368, fps=24, frames=72, duration_s=3, motion="pan_left", seed=1)
    argv = _capture_make_video(tmp_path, s, "p", monkeypatch)
    assert argv[argv.index("-vf") + 1] == build_filter("pan_left", 640, 368, 24, 72)


def test_end_image_too_small_for_the_aspect_is_end_source_too_small(tmp_path, monkeypatch):
    eng = KenBurnsEngine()
    s = eng.plan(900, 700, vapi.VideoRequest("landscape", 3, 1, "auto", end_image=Image.new("RGB", (1, 10000))))
    monkeypatch.setattr(ffmpeg, "run_ffmpeg", lambda *a, **k: pytest.fail("ffmpeg must not run"))
    eng._tools = ffmpeg.Tools("x", "y")
    ctx = vapi.RunContext(on_progress=lambda s, f: None, deadline=Deadline(60), should_stop=lambda: False, tmp_dir=tmp_path)
    with pytest.raises(vapi.SourceInvalid) as ei:
        eng.make_video(Image.new("RGB", (900, 700)), "p", s, tmp_path / "v.mp4", ctx)
    assert ei.value.reason == "end_source_too_small"


# ---------------------------------------------------------------------------------------------- parse_request
def _row(settings, **kw):
    r = {"settings": settings, "motion": "auto", "aspect": "square", "duration_s": 3, "seed": 1}
    r.update(kw)
    return r


BAD_SETTINGS = [
    [], "x", 5, True,
    {"v": 2}, {"v": "1"}, {"v": True}, {"v": None},
    {"camera": "spin"}, {"camera": "ZOOM_IN"}, {"camera": "zoom_in "}, {"camera": None}, {"camera": 1},
    {"camera": ["auto"]}, {"camera": {"x": 1}},
    {"intensity": -1}, {"intensity": 101}, {"intensity": 50.5}, {"intensity": 50.0}, {"intensity": "50"},
    {"intensity": True}, {"intensity": None}, {"intensity": 10**100}, {"intensity": []},
    {"end": []}, {"end": "x"}, {"end": 5}, {"end": True}, {"end": {}}, {"end": {"kind": None}},
    {"end": {"kind": "video", "imageId": U}},
    {"end": {"kind": "generation_image"}}, {"end": {"kind": "generation_image", "imageId": 123}},
    {"end": {"kind": "generation_image", "imageId": "not-a-uuid"}},
    {"end": {"kind": "generation_image", "imageId": U, "photoId": U}},
    {"end": {"kind": "generation_image", "imageId": U, "generationId": "x"}},
    {"end": {"kind": "character_photo"}}, {"end": {"kind": "character_photo", "photoId": U, "imageId": U}},
    {"end": {"kind": "character_photo", "photoId": U + "' OR 1=1 --"}},
    {"end": {"kind": "character_photo", "photoId": " " + U}},
]


@pytest.mark.parametrize("settings", BAD_SETTINGS, ids=[repr(s)[:60] for s in BAD_SETTINGS])
def test_malformed_settings_are_a_value_error(settings):
    with pytest.raises(ValueError):
        vapi.parse_request(_row(settings))


@pytest.mark.parametrize("tail", ["\n", "\r\n", "\x00", " "])
def test_end_uuid_with_trailing_junk_is_rejected(tail):
    """Python's `$` matches before a final newline: a tampered id such as '<uuid>\\n' must still be rejected here
    (otherwise it reaches Postgres as a uuid parameter and the job crashes instead of failing as invalid_payload)."""
    with pytest.raises(ValueError):
        vapi.parse_request(_row({"end": {"kind": "character_photo", "photoId": U + tail}}))


@pytest.mark.parametrize("settings,motion,expect", [
    ({}, "pan_left", ("pan_left", 50)),
    (None, "zoom_out", ("zoom_out", 50)),
    ({"v": 1, "camera": "handheld", "intensity": 0}, "auto", ("handheld", 0)),
    ({"camera": "static", "intensity": 100, "future": {"x": 1}}, "auto", ("static", 100)),
])
def test_valid_settings_parse(settings, motion, expect):
    req, end = vapi.parse_request(_row(settings, motion=motion))
    assert (req.camera, req.intensity) == expect and end is None


@pytest.mark.parametrize("row", [
    _row({}, motion="spin"),  # a V2 row whose motion is not a camera (only via a tampered row)
    _row({}, duration_s=None), _row({}, seed="x"), _row({}, duration_s="three"),
])
def test_malformed_row_columns_are_a_value_error(row):
    with pytest.raises(ValueError):
        vapi.parse_request(row)


# ------------------------------------------------------------------------------------------------ capabilities
FILTERS_HELP = """Filters:
  T.. = Timeline support
  .S. = Slice threading
 ... zoompan           V->V       Apply Zoom & Pan effect.
 T.. xfadeX            VV->V      Not xfade.
 ... somefilter        V->V       Correct the perspective of video; like tmix and xfade.
"""


def test_capabilities_follow_filter_names_not_descriptions():
    filters = ffmpeg.parse_filters(FILTERS_HELP)
    assert "zoompan" in filters and "perspective" not in filters and "xfade" not in filters and "tmix" not in filters
    caps = capabilities_for(filters)
    assert not caps.end_frame
    assert not set(caps.cameras) & {"crash_zoom", "whip_pan", "orbit_left", "orbit_right"}
    assert len(caps.cameras) == 14 and "auto" in caps.cameras


@pytest.mark.parametrize("attr", [None, {}, "FULL", vapi.FULL_CAPABILITIES.to_json(), SimpleNamespace(cameras=["x"])])
def test_junk_engine_capabilities_read_as_legacy(attr):
    eng = SimpleNamespace(capabilities=attr)
    assert vapi.capabilities_of(eng) == vapi.LEGACY_CAPABILITIES
    assert vapi.capabilities_of(object()) == vapi.LEGACY_CAPABILITIES


def test_unsupported_rules_for_a_legacy_engine():
    legacy = vapi.LEGACY_CAPABILITIES
    req = vapi.VideoRequest("square", 3, 1, "dolly_in", 80)
    assert legacy.unsupported(req, True) == ["camera", "end_frame", "intensity"]
    assert legacy.unsupported(vapi.VideoRequest("square", 3, 1, "pan_left", 50), False) == []
    assert legacy.unsupported(vapi.VideoRequest("square", 7, 1, "auto"), False) == ["duration"]
    assert legacy.unsupported(vapi.VideoRequest("cinema", 3, 1, "auto"), False) == ["aspect"]


def test_to_json_is_ordered_and_plain():
    j = capabilities_for(frozenset({"zoompan", "xfade"})).to_json()
    assert j["cameras"] == [c for c in vapi.CAMERAS if c not in ("crash_zoom", "whip_pan", "orbit_left", "orbit_right")]
    assert j["endFrame"] is True and j["intensity"] is True
    assert set(j) == {"cameras", "intensity", "endFrame", "durations", "aspects"}
