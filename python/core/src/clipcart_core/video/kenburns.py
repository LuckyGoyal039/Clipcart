"""The placeholder video plug-in: a Ken Burns camera move over the still image (ffmpeg zoompan + x264).

CPU only (needs_gpu=False), about 1 s per clip. It ignores the prompt. A real model (clipcart_core.video.ltx,
later) keeps the same interface.

V3: 18 camera presets (CAMERAS), each scaled by the intensity (k = intensity / 50, so 50 is exactly the V2
amplitude and 0 is a still frame). `handheld` takes its phases from the seed. With an end image the camera
moves on the start image, then a fixed crossfade blends into the still end image, held for 0.5 s
(build_graph). The capabilities follow the filters this ffmpeg has (check()).

Argument rule (security): the filter string holds only ints, numbers formatted by fmt(), and fixed
expressions chosen by dict lookup. The camera name itself, the prompt and settings.extra never reach argv.
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

from PIL import Image

from clipcart_core.video import ffmpeg
from clipcart_core.video.api import (
    ASPECTS,
    CAMERA_TO_MOTION,
    CAMERAS,
    DEFAULT_INTENSITY,
    FULL_CAPABILITIES,
    INTENSITY_MAX,
    INTENSITY_MIN,
    MAX_FRAMES,
    MOTIONS,
    EngineUnavailable,
    RunContext,
    SourceInvalid,
    VideoCapabilities,
    VideoFile,
    VideoRequest,
    VideoSettings,
)
from clipcart_core.video.prepare import fit, output_size

FPS = 24
LONG_SIDE = 1024
MULTIPLE = 16
SUPERSAMPLE = 2  # a 2x input halves zoompan's integer jitter

# What this plug-in implements. check() narrows it to the filters the local ffmpeg has.
KENBURNS_CAPABILITIES = FULL_CAPABILITIES
_NEEDS_TMIX = ("crash_zoom", "whip_pan")
_NEEDS_PERSPECTIVE = ("orbit_left", "orbit_right")


def fmt(x: float) -> str:
    """A number for a filter expression: at most 4 decimals, no trailing zeros, never empty ('0')."""
    s = f"{round(float(x), 4):.4f}".rstrip("0").rstrip(".")
    return "0" if s in ("", "-0") else s


def clamp01(u: str) -> str:
    """min(1, max(0, u)) without a comma (only one-argument functions)."""
    return f"((abs({u})-abs({u}-1)+1)/2)"


def smooth(u: str) -> str:
    return f"({u}*{u}*(3-2*{u}))"


def resolve_motion(motion: str) -> str:
    if motion not in MOTIONS:
        raise ValueError(f"unknown motion {motion!r}")
    return "zoom_in" if motion == "auto" else motion


def resolve_camera(camera: Any) -> str:
    if not isinstance(camera, str) or camera not in CAMERAS:
        raise ValueError(f"unknown camera {camera!r}")
    return "zoom_in" if camera == "auto" else camera


def _check_int(name: str, v: Any) -> int:
    if not isinstance(v, int) or isinstance(v, bool):
        raise ValueError(f"{name} must be an int")
    return v


def _phases(seed: int) -> list[str]:
    """Handheld wobble phases (radians, 0..6.27) from the seed: numbers only."""
    return [fmt(((seed // 7 ** i) % 628) / 100) for i in range(1, 5)]


def _camera_parts(camera: str, h: int, frames: int, intensity: int, seed: int) -> tuple[str, str, str, list[str]]:
    """(z, x, y, filters after zoompan) for one camera. `frames` is the zoompan segment length."""
    k = intensity / DEFAULT_INTENSITY
    m = frames - 1
    t = f"(on/{m})"
    e = smooth(t)
    cx, cy = "(iw-iw/zoom)/2", "(ih-ih/zoom)/2"
    dx, dy = "(iw-iw/zoom)", "(ih-ih/zoom)"
    a = lambda v: fmt(v * k)  # noqa: E731 - an amplitude scaled by the intensity
    one = lambda v: fmt(1 + v * k)  # noqa: E731
    if camera == "zoom_in":
        return f"1+{a(0.15)}*{e}", cx, cy, []
    if camera == "zoom_out":
        return f"{one(0.15)}-{a(0.15)}*{e}", cx, cy, []
    if camera == "pan_left":
        return one(0.12), f"{dx}*(1-{e})", cy, []
    if camera == "pan_right":
        return one(0.12), f"{dx}*{e}", cy, []
    if camera == "static":
        return "1", "0", "0", []
    if camera == "slow_push":
        return f"1+{a(0.06)}*{t}", cx, cy, []
    if camera == "dolly_in":
        return f"1+{a(0.25)}*{e}", cx, f"{dy}*0.35", []
    if camera == "dolly_out":
        return f"{one(0.25)}-{a(0.25)}*{e}", cx, f"{dy}*0.35", []
    if camera == "crash_zoom":
        u = clamp01(f"4*{t}")
        q = f"(1-(1-{u})*(1-{u})*(1-{u}))"
        return f"1+{a(0.45)}*{q}", cx, f"{dy}*0.4", ["tmix=frames=3"]
    if camera == "whip_pan":
        s = smooth(clamp01(f"5*{t}-2"))
        return one(0.30), f"{dx}*{s}", cy, ["tmix=frames=5"]
    if camera == "tilt_up":
        return one(0.12), cx, f"{dy}*(1-{e})", []
    if camera == "tilt_down":
        return one(0.12), cx, f"{dy}*{e}", []
    if camera == "crane_up":
        return f"{one(0.18)}-{a(0.08)}*{e}", cx, f"{dy}*(1-{e})", []
    if camera == "crane_down":
        return f"{one(0.10)}+{a(0.08)}*{e}", cx, f"{dy}*{e}", []
    if camera in ("orbit_left", "orbit_right"):
        kk = fmt(0.05 * k * h)
        rise, fall = f"{kk}*{e}", f"{kk}-{kk}*{e}"
        if camera == "orbit_left":
            x = f"{dx}*(1-{e})"
            corners = (fall, rise, f"H-{kk}+{kk}*{e}", f"H-{kk}*{e}")
        else:
            x = f"{dx}*{e}"
            corners = (rise, fall, f"H-{kk}*{e}", f"H-{kk}+{kk}*{e}")
        y0, y1, y2, y3 = corners
        persp = (f"perspective=x0='0':y0='{y0}':x1='W':y1='{y1}':x2='0':y2='{y2}':x3='W':y3='{y3}'"
                 f":eval=frame")
        return one(0.15), x, cy, [persp]
    if camera == "handheld":
        p1, p2, p3, p4 = _phases(seed)
        x = f"{dx}*(0.5+0.35*sin(on*0.21+{p1})+0.15*sin(on*0.53+{p2}))"
        y = f"{dy}*(0.5+0.35*sin(on*0.17+{p3})+0.15*sin(on*0.47+{p4}))"
        return one(0.05), x, y, []
    raise ValueError(f"unknown camera {camera!r}")  # pragma: no cover - resolve_camera ran first


def _segment(camera: str, w: int, h: int, fps: int, frames: int, intensity: int, seed: int) -> str:
    """zoompan + the camera's extra filters + setsar + format, for one input."""
    for name, v in (("w", w), ("h", h), ("fps", fps), ("frames", frames), ("intensity", intensity), ("seed", seed)):
        _check_int(name, v)
    if frames < 2:
        raise ValueError("frames must be >= 2")
    if not INTENSITY_MIN <= intensity <= INTENSITY_MAX:
        raise ValueError("intensity must be in 0..100")
    if seed < 0:
        raise ValueError("seed must be >= 0")
    z, x, y, extra = _camera_parts(resolve_camera(camera), h, frames, intensity, seed)
    chain = [f"zoompan=z='{z}':x='{x}':y='{y}':d={frames}:s={w}x{h}:fps={fps}", *extra, "setsar=1", "format=yuv420p"]
    return ",".join(chain)


def build_filter(camera: str, w: int, h: int, fps: int, frames: int, *, intensity: int = DEFAULT_INTENSITY,
                 seed: int = 0) -> str:
    """The whole -vf value (one argv element). Only numbers and table expressions, no commas inside an
    expression; ffmpeg's filtergraph parser (not a shell) reads the single quotes. The five V2 motions at the
    default intensity give exactly the V2 strings."""
    return _segment(camera, w, h, fps, frames, intensity, seed)


END_HOLD = 12  # frames on the end image after the blend (0.5 s)


def end_frame_plan(fps: int, frames: int) -> dict[str, int]:
    """Frame plan for a clip that blends into an end image (24 fps, whole seconds):
    N = 24*D frames; the blend NX = 6*D + 6 frames; a 12-frame hold on the end image; the start segment
    N1 = N - 12 (the camera keeps moving through the blend); the end segment N2 = NX + 12; the blend starts at
    O = 18*(D - 1) frames. O + N2 = N and O + NX = N1 exactly, so every time below is an exact decimal."""
    _check_int("fps", fps)
    _check_int("frames", frames)
    if fps != FPS or frames % FPS or frames < FPS:
        raise ValueError("an end frame needs 24 fps and a whole number of seconds")
    d = frames // FPS
    nx = 6 * d + 6
    plan = {"N": frames, "NX": nx, "NH": END_HOLD, "N1": frames - END_HOLD, "N2": nx + END_HOLD, "O": 18 * (d - 1)}
    assert plan["O"] + plan["N2"] == frames and plan["O"] + nx == plan["N1"]
    return plan


def build_graph(camera: str, w: int, h: int, fps: int, frames: int, *, intensity: int = DEFAULT_INTENSITY,
                seed: int = 0) -> str:
    """The -filter_complex value for start image [0:v] -> end image [1:v]: the camera move on the start image,
    then a fixed crossfade (`fade`) into the still end image, which holds for 0.5 s. Output label [v]. Inputs are
    referred to only as [0:v] / [1:v]; file paths are separate argv elements."""
    p = end_frame_plan(fps, frames)
    start = _segment(camera, w, h, fps, p["N1"], intensity, seed)
    end = _segment("static", w, h, fps, p["N2"], DEFAULT_INTENSITY, 0)
    return (f"[0:v]{start}[a];[1:v]{end}[b];"
            f"[a][b]xfade=transition=fade:duration={fmt(p['NX'] / fps)}:offset={fmt(p['O'] / fps)},format=yuv420p[v]")


def encoder_args(encoder: str, fps: int) -> list[str]:
    if encoder == "libx264":
        return ["-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-crf", "23",
                "-profile:v", "high", "-level:v", "4.0", "-pix_fmt", "yuv420p", "-g", str(2 * fps)]
    return ["-c:v", encoder, "-b:v", "4M", "-pix_fmt", "yuv420p", "-g", str(2 * fps)]


def capabilities_for(filters: frozenset[str], base: VideoCapabilities = KENBURNS_CAPABILITIES) -> VideoCapabilities:
    """Narrow the plug-in's capabilities to the filters this ffmpeg has."""
    cameras = set(base.cameras)
    if "tmix" not in filters:
        cameras -= set(_NEEDS_TMIX)
    if "perspective" not in filters:
        cameras -= set(_NEEDS_PERSPECTIVE)
    return replace(base, cameras=frozenset(cameras), end_frame=base.end_frame and "xfade" in filters)


class KenBurnsEngine:
    name = "kenburns"
    version = "2"
    needs_gpu = False
    capabilities: VideoCapabilities = KENBURNS_CAPABILITIES

    def __init__(self) -> None:
        self._tools: ffmpeg.Tools | None = None
        self._encoder = "libx264"

    def check(self) -> None:
        self._tools = ffmpeg.find_tools()
        self._encoder = ffmpeg.check_ffmpeg(self._tools)
        filters = ffmpeg.list_filters(self._tools)
        if "zoompan" not in filters:
            raise EngineUnavailable("no_zoompan", "This ffmpeg build has no zoompan filter.")
        self.capabilities = capabilities_for(filters)

    def load(self) -> None:
        return None

    def unload(self) -> None:
        return None

    def plan(self, src_w: int, src_h: int, request: VideoRequest) -> VideoSettings:
        if request.aspect not in ASPECTS:
            raise ValueError(f"unknown aspect {request.aspect!r}")
        camera = resolve_camera(request.camera)
        intensity = _check_int("intensity", request.intensity)
        if not INTENSITY_MIN <= intensity <= INTENSITY_MAX:
            raise ValueError("intensity must be in 0..100")
        w, h = output_size(request.aspect, src_w, src_h, LONG_SIDE, MULTIPLE)
        frames = FPS * int(request.duration_s)
        if not 2 <= frames <= MAX_FRAMES:
            raise ValueError(f"duration gives {frames} frames (allowed 2..{MAX_FRAMES})")
        return VideoSettings(width=w, height=h, fps=FPS, frames=frames, duration_s=int(request.duration_s),
                             motion=resolve_motion(CAMERA_TO_MOTION[request.camera]),
                             # videos.seed is a bigint without a CHECK: fold any int into 0..2^63-1 (the filter only
                             # takes non-negative seeds), so a negative row seed renders instead of crashing the job.
                             seed=int(request.seed) % (2**63),
                             camera=camera, intensity=intensity, end_image=request.end_image)

    def make_video(self, image: Image.Image, prompt: str, settings: VideoSettings, out_path: Path,
                   ctx: RunContext) -> VideoFile:
        del prompt  # the placeholder ignores the prompt; it never reaches argv or logs
        tools = self._tools or ffmpeg.find_tools()
        src = ctx.tmp_dir / "src.png"
        fit(image, settings.width, settings.height, SUPERSAMPLE).save(src, format="PNG")
        n, f = settings.frames, settings.fps
        camera = settings.camera or settings.motion  # a V2-built settings object has no camera
        if settings.end_image is None:
            vf = build_filter(camera, settings.width, settings.height, f, n, intensity=settings.intensity,
                              seed=settings.seed)
            graph: list[Any] = ["-i", src, "-vf", vf]
        else:
            end = ctx.tmp_dir / "end.png"
            try:
                fitted = fit(settings.end_image, settings.width, settings.height, SUPERSAMPLE)
            except SourceInvalid:
                raise SourceInvalid("end_source_too_small", "The end image is too small for this aspect.") from None
            fitted.save(end, format="PNG")
            fc = build_graph(camera, settings.width, settings.height, f, n, intensity=settings.intensity,
                             seed=settings.seed)
            graph = ["-i", src, "-i", end, "-filter_complex", fc, "-map", "[v]"]
        args: list[Any] = [
            *graph,
            "-frames:v", n, "-r", f,
            *encoder_args(self._encoder, f),
            "-movflags", "+faststart", "-an", "-map_metadata", "-1",
            out_path,
        ]
        ffmpeg.run_ffmpeg([str(a) for a in args], n, ctx, tools=tools)
        return VideoFile(path=out_path, width=settings.width, height=settings.height, fps=f, frames=n,
                         duration_ms=round(n * 1000 / f))
