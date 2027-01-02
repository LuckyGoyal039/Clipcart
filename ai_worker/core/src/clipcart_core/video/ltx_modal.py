"""`ltx_modal`: LTX-Video 0.9.8 2B distilled image -> video, run on a Modal cloud GPU (TEST ONLY).
`ltx13_modal` (LtxModal13Engine): the same engine on LTX-Video 0.9.8 13B distilled (Modal class `LtxVideo13B`, an
L40S); a story video picks it with model ltx_13b. Only the class, name, version and call cap differ.
`ltx25_modal` (LtxModal25Engine): LTX-2.5 22B distilled (Modal class `LtxVideo25`, an H100), model ltx_2_5; it also
declares end_frame=False (its image-to-video pipeline takes the start frame only).

The local worker keeps doing everything around the engine (source, probe, poster, upload, DB). This
engine only sends the fitted source image plus the planned settings to the Modal class `LtxVideo` in
the deployed app `clipcart-real-models` (ai_worker/real_models/rm_app.py) and writes the mp4 it returns.

- needs_gpu = False: the laptop GPU is never touched; a video-only worker skips CUDA and the GPU lock.
- Opt-in: CLIPCART_REAL_MODELS=1 (checked in check() and again before every call). Without it the
  engine reports ENGINE_UNAVAILABLE, so `--types generate_video` exits 3 and the default types just drop
  generate_video. The default engine stays `kenburns`.
- Sizes (LTX rules): multiples of 32, frames = 8k+1 nearest to 24 x duration (73, 97 or 121).
- The camera preset (V3: any of the 18, see CAMERA) becomes a camera phrase added to the prompt. The prompt goes
  to Modal (the model needs it) but is never logged here or there. Intensity cannot be expressed in a phrase, so
  the engine declares `intensity=False` (the worker renders such jobs at the default and logs it).
- Start + end frame: a V3 request's end image rides on `VideoSettings.end_image`; make_video then conditions
  frame 0 and the last frame (`make_keyframe_video(first, last, ...)` is the same call, kept for smoke.py).
  The engine declares `end_frame=True`, so the web app offers end frames while this engine is the live one.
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
    CAMERA_TO_MOTION,
    CAMERAS,
    EngineFailed,
    RunContext,
    VideoCapabilities,
    VideoFile,
    VideoRequest,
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
    # V3 presets
    "static": "static camera, locked-off shot",
    "slow_push": "very slow steady camera push in",
    "dolly_in": "camera dollies in toward the face",
    "dolly_out": "camera dollies out away from the face",
    "crash_zoom": "fast crash zoom in",
    "whip_pan": "fast whip pan from left to right",
    "tilt_up": "camera tilts up",
    "tilt_down": "camera tilts down",
    "crane_up": "camera cranes up and pulls back",
    "crane_down": "camera cranes down and pushes in",
    "orbit_left": "camera orbits around the subject to the left",
    "orbit_right": "camera orbits around the subject to the right",
    "handheld": "subtle handheld camera shake",
}
# Every preset maps to a phrase (auto = the model's own move); no intensity; start + end frame conditioning.
LTX_CAPABILITIES: Final[VideoCapabilities] = VideoCapabilities(frozenset(CAMERAS), intensity=False, end_frame=True)
DEFAULT_PROMPT: Final[str] = "natural subtle motion, cinematic, high quality"


def ltx_frames(duration_s: int, fps: int = FPS) -> int:
    """The 8k+1 frame count nearest to fps x duration (ties go up)."""
    target = fps * int(duration_s)
    k = max(1, round((target - 1) / 8))
    return 8 * k + 1


def compose_prompt(prompt: str, camera: str) -> str:
    text = " ".join(str(prompt or "").split())[:1000] or DEFAULT_PROMPT
    phrase = CAMERA.get(camera)
    return f"{text}, {phrase}" if phrase else text


def png_bytes(image: Image.Image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


class LtxModalEngine:
    name = "ltx_modal"
    version = "0.9.8-2b-distilled"
    needs_gpu = False  # the GPU is on Modal
    capabilities: VideoCapabilities = LTX_CAPABILITIES

    cls_name = CLS_NAME
    remote_cap_s = REMOTE_CAP_S

    def __init__(self, backend: Any = None, long_side: int = LONG_SIDE, environ: Any = None) -> None:
        if backend is None:
            from clipcart_core.remote.modal_backend import ModalBackend

            backend = ModalBackend(self.cls_name)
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

    def plan(self, src_w: int, src_h: int, request: VideoRequest) -> VideoSettings:
        if request.aspect not in ASPECTS:
            raise ValueError(f"unknown aspect {request.aspect!r}")
        if not isinstance(request.camera, str) or request.camera not in CAMERAS:
            raise ValueError(f"unknown camera {request.camera!r}")
        camera = "zoom_in" if request.camera == "auto" else request.camera  # auto: a gentle push in, as in V2
        legacy = CAMERA_TO_MOTION[request.camera]
        w, h = output_size(request.aspect, src_w, src_h, self.long_side, MULTIPLE)
        frames = ltx_frames(request.duration_s)
        if not 9 <= frames <= MAX_FRAMES:
            raise ValueError(f"duration gives {frames} frames (allowed 9..{MAX_FRAMES})")
        return VideoSettings(width=w, height=h, fps=FPS, frames=frames, duration_s=int(request.duration_s),
                             motion="zoom_in" if legacy == "auto" else legacy, seed=int(request.seed),
                             camera=camera, intensity=int(request.intensity), end_image=request.end_image)

    def make_video(self, image: Image.Image, prompt: str, settings: VideoSettings, out_path: Path,
                   ctx: RunContext) -> VideoFile:
        # V3: an end image on the settings means start + end frame conditioning.
        return self._run(image, settings.end_image, prompt, settings, out_path, ctx)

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
            "prompt": compose_prompt(prompt, settings.camera or settings.motion),
            "width": w,
            "height": h,
            "num_frames": settings.frames,
            "fps": settings.fps,
            "seed": settings.seed,
        }
        result = calls.run_remote(self.backend, "generate", kwargs, ctx, cap_s=self.remote_cap_s, environ=self._environ)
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


CLS_13B: Final[str] = "LtxVideo13B"
# Local cap for one 13B call: its Modal startup_timeout (600: the 13B weights load in @enter) + function timeout (420)
# + slack. == clipcart_worker.cloud.constants REMOTE_ENGINES["ltx13_modal"]["cap_s"].
REMOTE_CAP_13B_S: Final[float] = 1080.0


class LtxModal13Engine(LtxModalEngine):
    """LTX-Video 0.9.8 13B distilled on Modal (class LtxVideo13B, L40S): same sizes, frames, prompt and calls."""

    name = "ltx13_modal"
    version = "0.9.8-13b-distilled"
    cls_name = CLS_13B
    remote_cap_s = REMOTE_CAP_13B_S


CLS_25: Final[str] = "LtxVideo25"
# Local cap for one LTX-2.5 call: its Modal startup_timeout (900: ~70 GB load in @enter) + function timeout (720)
# + slack. == clipcart_worker.cloud.constants REMOTE_ENGINES["ltx25_modal"]["cap_s"].
REMOTE_CAP_25_S: Final[float] = 1680.0
# LTX-2.5's image-to-video pipeline conditions the start frame only.
LTX25_CAPABILITIES: Final[VideoCapabilities] = VideoCapabilities(frozenset(CAMERAS), intensity=False, end_frame=False)


class LtxModal25Engine(LtxModalEngine):
    """LTX-2.5 22B distilled on Modal (class LtxVideo25, H100): same sizes, frames, prompt and calls, start frame only
    (a story video's model ltx_2_5)."""

    name = "ltx25_modal"
    version = "2.5-22b-distilled"
    capabilities: VideoCapabilities = LTX25_CAPABILITIES
    cls_name = CLS_25
    remote_cap_s = REMOTE_CAP_25_S
