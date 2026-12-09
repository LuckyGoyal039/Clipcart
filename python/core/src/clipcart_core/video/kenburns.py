"""The placeholder video plug-in: a Ken Burns pan/zoom over the still image (ffmpeg zoompan + x264).

CPU only (needs_gpu=False), about 1 s per clip. It ignores the prompt and the seed. A real model
(clipcart_core.video.ltx, later) keeps the same interface.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from PIL import Image

from clipcart_core.video import ffmpeg
from clipcart_core.video.api import (
    ASPECTS,
    MAX_FRAMES,
    MOTIONS,
    RunContext,
    VideoFile,
    VideoSettings,
)
from clipcart_core.video.prepare import fit, output_size

FPS = 24
LONG_SIDE = 1024
MULTIPLE = 16
SUPERSAMPLE = 2  # a 2x input halves zoompan's integer jitter

# Per preset: (z, x, y) zoompan expressions. E is the eased 0..1 position (smoothstep).
_PRESETS: dict[str, tuple[str, str, str]] = {
    "zoom_in": ("1+0.15*E", "(iw-iw/zoom)/2", "(ih-ih/zoom)/2"),
    "zoom_out": ("1.15-0.15*E", "(iw-iw/zoom)/2", "(ih-ih/zoom)/2"),
    "pan_left": ("1.12", "(iw-iw/zoom)*(1-E)", "(ih-ih/zoom)/2"),
    "pan_right": ("1.12", "(iw-iw/zoom)*E", "(ih-ih/zoom)/2"),
}


def resolve_motion(motion: str) -> str:
    if motion not in MOTIONS:
        raise ValueError(f"unknown motion {motion!r}")
    return "zoom_in" if motion == "auto" else motion


def build_filter(motion: str, w: int, h: int, fps: int, frames: int) -> str:
    """The whole -vf value (one argv element). Only numbers and enum-mapped strings, no commas in
    expressions; ffmpeg's filtergraph parser (not a shell) reads the single quotes."""
    preset = resolve_motion(motion)
    for name, v in (("w", w), ("h", h), ("fps", fps), ("frames", frames)):
        if not isinstance(v, int) or isinstance(v, bool):
            raise ValueError(f"{name} must be an int")
    if frames < 2:
        raise ValueError("frames must be >= 2")
    m = frames - 1
    t = f"(on/{m})"
    e = f"({t}*{t}*(3-2*{t}))"
    z, x, y = (expr.replace("E", e) for expr in _PRESETS[preset])
    return (f"zoompan=z='{z}':x='{x}':y='{y}':d={frames}:s={w}x{h}:fps={fps}"
            f",setsar=1,format=yuv420p")


def encoder_args(encoder: str, fps: int) -> list[str]:
    if encoder == "libx264":
        return ["-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-crf", "23",
                "-profile:v", "high", "-level:v", "4.0", "-pix_fmt", "yuv420p", "-g", str(2 * fps)]
    return ["-c:v", encoder, "-b:v", "4M", "-pix_fmt", "yuv420p", "-g", str(2 * fps)]


class KenBurnsEngine:
    name = "kenburns"
    version = "1"
    needs_gpu = False

    def __init__(self) -> None:
        self._tools: ffmpeg.Tools | None = None
        self._encoder = "libx264"

    def check(self) -> None:
        self._tools = ffmpeg.find_tools()
        self._encoder = ffmpeg.check_ffmpeg(self._tools)

    def load(self) -> None:
        return None

    def unload(self) -> None:
        return None

    def plan(self, src_w: int, src_h: int, aspect: str, duration_s: int, motion: str, seed: int) -> VideoSettings:
        if aspect not in ASPECTS:
            raise ValueError(f"unknown aspect {aspect!r}")
        resolve_motion(motion)
        w, h = output_size(aspect, src_w, src_h, LONG_SIDE, MULTIPLE)
        frames = FPS * int(duration_s)
        if not 2 <= frames <= MAX_FRAMES:
            raise ValueError(f"duration gives {frames} frames (allowed 2..{MAX_FRAMES})")
        return VideoSettings(width=w, height=h, fps=FPS, frames=frames, duration_s=int(duration_s),
                             motion=resolve_motion(motion), seed=int(seed))

    def make_video(self, image: Image.Image, prompt: str, settings: VideoSettings, out_path: Path,
                   ctx: RunContext) -> VideoFile:
        del prompt  # the placeholder ignores the prompt; it never reaches argv or logs
        tools = self._tools or ffmpeg.find_tools()
        src = ctx.tmp_dir / "src.png"
        fit(image, settings.width, settings.height, SUPERSAMPLE).save(src, format="PNG")
        n, f = settings.frames, settings.fps
        args: list[Any] = [
            "-i", src,
            "-vf", build_filter(settings.motion, settings.width, settings.height, f, n),
            "-frames:v", n, "-r", f,
            *encoder_args(self._encoder, f),
            "-movflags", "+faststart", "-an", "-map_metadata", "-1",
            out_path,
        ]
        ffmpeg.run_ffmpeg([str(a) for a in args], n, ctx, tools=tools)
        return VideoFile(path=out_path, width=settings.width, height=settings.height, fps=f, frames=n,
                         duration_ms=round(n * 1000 / f))
