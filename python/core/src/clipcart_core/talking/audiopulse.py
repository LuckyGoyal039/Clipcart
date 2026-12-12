"""The `audiopulse` talking placeholder (CPU, ffmpeg only): a slow zoom over the still image, a waveform strip
along the bottom that moves with the voice, and the speech as AAC. It proves the audio is there and in sync;
a lip-sync model (Ditto, later) keeps the same interface.

25 fps, the rate most lip-sync models use, so a swap keeps the timing. The filtergraph is built from ints
only and names no file; the only paths are the -i inputs and the output, all in the run's tmp dir. The
script never reaches ffmpeg in any form (no drawtext).
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

from PIL import Image

from clipcart_core.talking import av
from clipcart_core.talking.api import TalkingSettings
from clipcart_core.video import ffmpeg
from clipcart_core.video.api import ASPECTS, RunContext, VideoFile
from clipcart_core.video.prepare import fit, output_size

FPS = 25
LONG_SIDE = 768
MULTIPLE = 16
MAX_TALK_FRAMES = 4500  # 180 s x 25 fps; separate from the video plug-ins' MAX_FRAMES (300)
RENDER_CAP_S = 600.0  # 4500 frames at 768 px on the media pool's 2 CPUs
FILTERS = ("showwaves", "overlay", "apad", "asplit", "aresample", "aformat")


def _ints(**values: Any) -> None:
    for name, v in values.items():
        if not isinstance(v, int) or isinstance(v, bool):
            raise ValueError(f"{name} must be an int")


def build_talking_filter(w: int, h: int, fps: int, frames: int) -> str:
    """The whole -filter_complex value (one argv element). Outputs [v] (video) and [a] (audio)."""
    _ints(w=w, h=h, fps=fps, frames=frames)
    if frames < 2:
        raise ValueError("frames must be >= 2")
    m = frames - 1
    t = f"(on/{m})"
    e = f"({t}*{t}*(3-2*{t}))"  # the V2 smoothstep
    dur = f"{frames / fps:.3f}"
    return (
        f"[0:v]zoompan=z='1+0.04*{e}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d={frames}:s={w}x{h}:fps={fps},"
        f"setsar=1[bg];"
        f"[1:a]aresample=48000,aformat=channel_layouts=mono,apad=whole_dur={dur},asplit=2[a][aw];"
        f"[aw]showwaves=s={w}x{h // 8}:mode=cline:rate={fps}:colors=white@0.6,format=yuva420p[wave];"
        f"[bg][wave]overlay=x=0:y=H-h-{h // 24}:shortest=1,format=yuv420p[v]"
    )


def video_args(encoder: str, fps: int) -> list[str]:
    if encoder == "libx264":
        # The bitrate cap keeps a 180 s clip (2 Mb/s video + 96 kb/s audio = 47 MB) under MAX_VIDEO_BYTES.
        return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-profile:v", "high", "-level:v", "4.0",
                "-maxrate", "2M", "-bufsize", "4M", "-pix_fmt", "yuv420p", "-g", str(2 * fps)]
    return ["-c:v", encoder, "-b:v", "2M", "-pix_fmt", "yuv420p", "-g", str(2 * fps)]


class AudioPulseEngine:
    name = "audiopulse"
    version = "1"
    needs_gpu = False

    def __init__(self) -> None:
        self._tools: ffmpeg.Tools | None = None
        self._encoder = "libx264"

    def check(self) -> None:
        self._tools = ffmpeg.find_tools()
        self._encoder = ffmpeg.check_ffmpeg(self._tools)
        av.check_filters(self._tools, FILTERS)

    def load(self) -> None:
        return None

    def unload(self) -> None:
        return None

    def plan(self, src_w: int, src_h: int, aspect: str, audio_ms: int, seed: int) -> TalkingSettings:
        if aspect not in ASPECTS:
            raise ValueError(f"unknown aspect {aspect!r}")
        w, h = output_size(aspect, src_w, src_h, LONG_SIDE, MULTIPLE)
        frames = max(2, math.ceil(int(audio_ms) * FPS / 1000))
        if frames > MAX_TALK_FRAMES:
            raise ValueError(f"audio gives {frames} frames (allowed 2..{MAX_TALK_FRAMES})")
        return TalkingSettings(width=w, height=h, fps=FPS, frames=frames, audio_ms=int(audio_ms), seed=int(seed))

    def animate_talking(self, image: Image.Image, wav: Path, settings: TalkingSettings, out_path: Path,
                        ctx: RunContext) -> VideoFile:
        tools = self._tools or ffmpeg.find_tools()
        src = ctx.tmp_dir / "src.png"
        fit(image, settings.width, settings.height, 1).save(src, format="PNG")  # no supersample: the zoom is 4 %
        n, f = settings.frames, settings.fps
        args: list[Any] = [
            "-i", src, "-i", wav,
            "-filter_complex", build_talking_filter(settings.width, settings.height, f, n),
            "-map", "[v]", "-map", "[a]", "-frames:v", n, "-r", f,
            *video_args(self._encoder, f),
            "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-ac", "1", "-t", f"{n / f:.3f}",
            "-movflags", "+faststart", "-map_metadata", "-1",
            out_path,
        ]
        ffmpeg.run_ffmpeg([str(a) for a in args], n, ctx, tools=tools, cap_s=RENDER_CAP_S)
        return VideoFile(path=out_path, width=settings.width, height=settings.height, fps=f, frames=n,
                         duration_ms=round(n * 1000 / f))
