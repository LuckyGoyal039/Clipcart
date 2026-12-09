"""`ltx_modal`: LTX-Video 0.9.8 2B distilled image -> video, run on a Modal cloud GPU (TEST ONLY).

The local worker keeps doing everything around the engine (source, probe, poster, upload, DB). This
engine only sends the fitted source image plus the planned settings to the Modal class `LtxVideo` in
the deployed app `clipcart-real-models` (python/real_models/rm_app.py) and writes the mp4 it returns.

- needs_gpu = False: the laptop GPU is never touched; a video-only worker skips CUDA and the GPU lock.
- Opt-in: CLIPCART_REAL_MODELS=1 (checked in check() and again before every call). Without it the
  engine reports ENGINE_UNAVAILABLE, so `--types generate_video` exits 3 and the default types just drop
  generate_video. The default engine stays `kenburns`.
- Sizes (LTX rules): multiples of 32, frames = 8k+1 nearest to 24 x duration (73, 97 or 121).
- `motion` becomes a camera phrase added to the prompt. The prompt goes to Modal (the model needs it)
  but is never logged here or there.
- Start + end frame: `make_keyframe_video(first, last, ...)` conditions frame 0 and the last frame.
"""

from __future__ import annotations

import io
from pathlib import Path
from typing import Any, Final

from PIL import Image

from clipcart_core.remote import calls
from clipcart_core.video import ffmpeg
from clipcart_core.video.api import (
    ASPECTS,
    MAX_FRAMES,
    MAX_VIDEO_BYTES,
    MOTIONS,
    EngineFailed,
    RunContext,
    VideoFile,
    VideoSettings,
)
from clipcart_core.video.prepare import fit, output_size

CLS_NAME: Final[str] = "LtxVideo"
FPS: Final[int] = 24
LONG_SIDE: Final[int] = 768
MULTIPLE: Final[int] = 32
# Local cap for one remote call: Modal startup_timeout (300) + function timeout (420) + slack. The job's own
# deadline (--video-deadline-seconds, 600 by default) is usually the tighter one.
REMOTE_CAP_S: Final[float] = 780.0

CAMERA: Final[dict[str, str]] = {
    "zoom_in": "slow camera push in",
    "zoom_out": "slow camera pull back",
    "pan_left": "slow camera pan to the left",
    "pan_right": "slow camera pan to the right",
}
DEFAULT_PROMPT: Final[str] = "natural subtle motion, cinematic, high quality"


def ltx_frames(duration_s: int, fps: int = FPS) -> int:
    """The 8k+1 frame count nearest to fps x duration (ties go up)."""
    target = fps * int(duration_s)
    k = max(1, round((target - 1) / 8))
    return 8 * k + 1


def compose_prompt(prompt: str, motion: str) -> str:
    text = " ".join(str(prompt or "").split())[:1000] or DEFAULT_PROMPT
    phrase = CAMERA.get(motion)
    return f"{text}, {phrase}" if phrase else text


def png_bytes(image: Image.Image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


class LtxModalEngine:
    name = "ltx_modal"
    version = "0.9.8-2b-distilled"
    needs_gpu = False  # the GPU is on Modal

    def __init__(self, backend: Any = None, long_side: int = LONG_SIDE, environ: Any = None) -> None:
        if backend is None:
            from clipcart_core.remote.modal_backend import ModalBackend

            backend = ModalBackend(CLS_NAME)
        self.backend = backend
        self.long_side = int(long_side)
        self._environ = environ
        self.last_timings: dict[str, Any] = {}  # the last remote call's timings (load, infer, encode ms)

    def check(self) -> None:
        calls.require_opt_in(self._environ)
        ffmpeg.find_tools()  # the worker probes the mp4 and makes the poster locally
        try:
            self.backend.check()
        except calls.RemoteUnavailable as exc:
            raise calls.unavailable(exc.reason) from None

    def load(self) -> None:
        return None  # the weights load on Modal (in the container's @enter)

    def unload(self) -> None:
        return None

    def plan(self, src_w: int, src_h: int, aspect: str, duration_s: int, motion: str, seed: int) -> VideoSettings:
        if aspect not in ASPECTS:
            raise ValueError(f"unknown aspect {aspect!r}")
        if motion not in MOTIONS:
            raise ValueError(f"unknown motion {motion!r}")
        resolved = "zoom_in" if motion == "auto" else motion
        w, h = output_size(aspect, src_w, src_h, self.long_side, MULTIPLE)
        frames = ltx_frames(duration_s)
        if not 9 <= frames <= MAX_FRAMES:
            raise ValueError(f"duration gives {frames} frames (allowed 9..{MAX_FRAMES})")
        return VideoSettings(width=w, height=h, fps=FPS, frames=frames, duration_s=int(duration_s),
                             motion=resolved, seed=int(seed))

    def make_video(self, image: Image.Image, prompt: str, settings: VideoSettings, out_path: Path,
                   ctx: RunContext) -> VideoFile:
        return self._run(image, None, prompt, settings, out_path, ctx)

    def make_keyframe_video(self, first: Image.Image, last: Image.Image, prompt: str, settings: VideoSettings,
                            out_path: Path, ctx: RunContext) -> VideoFile:
        """Start + end frame: LTX conditions at frame 0 and at the last frame."""
        return self._run(first, last, prompt, settings, out_path, ctx)

    def _run(self, first: Image.Image, last: Image.Image | None, prompt: str, settings: VideoSettings,
             out_path: Path, ctx: RunContext) -> VideoFile:
        calls.require_opt_in(self._environ)
        w, h = settings.width, settings.height
        kwargs = {
            "image_png": png_bytes(fit(first, w, h)),
            "end_image_png": png_bytes(fit(last, w, h)) if last is not None else None,
            "prompt": compose_prompt(prompt, settings.motion),
            "width": w,
            "height": h,
            "num_frames": settings.frames,
            "fps": settings.fps,
            "seed": settings.seed,
        }
        result = calls.run_remote(self.backend, "generate", kwargs, ctx, cap_s=REMOTE_CAP_S, environ=self._environ)
        mp4 = result.get("mp4")
        if not isinstance(mp4, (bytes, bytearray)) or len(mp4) < 64 or mp4[4:8] != b"ftyp":
            raise EngineFailed("bad_remote_video", "The cloud model returned an unreadable video.")
        if len(mp4) > MAX_VIDEO_BYTES:
            raise EngineFailed("video_too_large", "The video came out too large.")
        out_path.write_bytes(bytes(mp4))
        ctx.on_progress("rendering", 1.0)
        n, f = settings.frames, settings.fps
        self.last_timings = dict(result.get("timings") or {})
        return VideoFile(path=out_path, width=w, height=h, fps=f, frames=n, duration_ms=round(n * 1000 / f))


