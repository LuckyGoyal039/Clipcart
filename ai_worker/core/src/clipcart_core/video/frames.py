"""Story frame sampling: decode a rendered clip into numpy arrays for the coherency checks, and grab its last
frame as the start image of a `continue` clip. Every decode goes through ffmpeg.run_ffmpeg (deadline, stop and
the process-tree kill included) into a raw file in ctx.tmp_dir, read back with numpy.

Sizes: the grey sample is 160 px wide (121 frames ~ 1.8 MB); RGB samples are full size but only a few frames.

Argument rule (security): argv holds only ints, fixed filter names and paths inside the run's tmp dir.
"""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import Final

import numpy as np
from PIL import Image

from clipcart_core.video import ffmpeg
from clipcart_core.video.api import EngineFailed, RunContext

GREY_WIDTH: Final[int] = 160
GREY_FILE: Final[str] = "sample-grey.raw"
RGB_FILE: Final[str] = "sample-rgb.raw"


def _probe(clip: Path, tools: ffmpeg.Tools | None) -> tuple[int, int, int | None]:
    info = ffmpeg.probe(clip, tools)
    return int(info["width"]), int(info["height"]), info.get("frames")


def _read(raw: Path, frame_bytes: int) -> np.ndarray:
    try:
        data = np.fromfile(raw, dtype=np.uint8)
    except OSError:
        raise EngineFailed("sample_failed", "The clip could not be checked.") from None
    n = data.size // frame_bytes
    if n < 1:
        raise EngineFailed("sample_failed", "The clip could not be checked.")
    return data[: n * frame_bytes]


def sample_grey(clip: Path, ctx: RunContext, *, width: int = GREY_WIDTH,
                tools: ffmpeg.Tools | None = None) -> np.ndarray:
    """Every frame of `clip` as a uint8 [T, H, W] grey array, `width` px wide (the height keeps the aspect)."""
    if not isinstance(width, int) or isinstance(width, bool) or width < 8:
        raise ValueError("width must be an int >= 8")
    w, h, frames = _probe(clip, tools)
    gh = max(2, round(width * h / w))
    raw = ctx.tmp_dir / GREY_FILE
    args = ["-i", str(clip), "-vf", f"scale={width}:{gh}:flags=area,format=gray", "-an", "-fps_mode", "passthrough",
            "-f", "rawvideo", "-pix_fmt", "gray", str(raw)]
    ffmpeg.run_ffmpeg(args, frames or 0, ctx, tools=tools)
    return _read(raw, width * gh).reshape(-1, gh, width)


def sample_rgb(clip: Path, indices: Sequence[int], ctx: RunContext, *,
               tools: ffmpeg.Tools | None = None) -> list[np.ndarray]:
    """The frames at `indices` (0-based) as full-size uint8 HxWx3 RGB arrays, one per index in the order given.
    An index past the clip's real end reads its last frame (the engine's planned count can be one off)."""
    if not indices:
        raise ValueError("need at least one frame index")
    for i in indices:
        if not isinstance(i, int) or isinstance(i, bool) or i < 0:
            raise ValueError("frame indices must be ints >= 0")
    w, h, frames = _probe(clip, tools)
    want = [min(i, frames - 1) if frames else i for i in indices]
    unique = sorted(set(want))
    select = "+".join(f"eq(n,{i})" for i in unique)
    raw = ctx.tmp_dir / RGB_FILE
    args = ["-i", str(clip), "-vf", f"select='{select}'", "-an", "-fps_mode", "passthrough",
            "-frames:v", str(len(unique)), "-f", "rawvideo", "-pix_fmt", "rgb24", str(raw)]
    ffmpeg.run_ffmpeg(args, len(unique), ctx, tools=tools)
    data = _read(raw, w * h * 3).reshape(-1, h, w, 3)
    if data.shape[0] != len(unique):
        raise EngineFailed("sample_failed", "The clip could not be checked.")
    by_index = {i: data[k] for k, i in enumerate(unique)}
    return [by_index[i].copy() for i in want]


def last_frame(clip: Path, n_frames: int, ctx: RunContext, *, tools: ffmpeg.Tools | None = None) -> Image.Image:
    """Frame n_frames - 1 of `clip` (or its real last frame when the clip is shorter) as an RGB image: the start
    image of the next clip across a `continue` seam."""
    if not isinstance(n_frames, int) or isinstance(n_frames, bool) or n_frames < 1:
        raise ValueError("n_frames must be an int >= 1")
    (rgb,) = sample_rgb(clip, [n_frames - 1], ctx, tools=tools)
    return Image.fromarray(rgb)  # uint8 HxWx3 -> an RGB image
