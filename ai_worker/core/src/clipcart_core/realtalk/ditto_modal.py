"""`ditto_modal`: Ditto talking head (image + wav -> mp4 with audio) on a Modal L4 GPU (TEST ONLY).

Ditto (antgroup/ditto-talkinghead, PyTorch backend, Apache-2.0 code and weights) animates the whole head:
lips, head motion and blinks, at 25 fps. The fitted source image and the wav go to the Modal class
`DittoTalker`; the mp4 (H.264 yuv420p + AAC mono 48 kHz, faststart, length = frames / 25) comes back.
A face-detector miss is final NO_FACE (V4 §10.2). CLIPCART_REAL_MODELS=1 is required, as for every
real-model engine.
"""

from __future__ import annotations

import io
import math
import wave
from pathlib import Path
from typing import Any, Final

from PIL import Image

from clipcart_core.remote import calls
from clipcart_core.talking.api import (
    MAX_WAV_BYTES,
    NoFace,
    NoSpeech,
    ScriptTooLong,
    TalkingSettings,
)
from clipcart_core.video import ffmpeg
from clipcart_core.video.api import ASPECTS, MAX_VIDEO_BYTES, EngineFailed, RunContext, VideoFile
from clipcart_core.video.prepare import fit, output_size

CLS_NAME: Final[str] = "DittoTalker"
FPS: Final[int] = 25
LONG_SIDE: Final[int] = 512
MULTIPLE: Final[int] = 16
MAX_TALK_FRAMES: Final[int] = 4500  # 180 s x 25 fps (MAX_AUDIO_MS)
REMOTE_CAP_S: Final[float] = 300.0 + 900.0 + 60.0  # startup + rm_app DITTO_TIMEOUT_S + slack
ERRORS: Final[calls.ErrorMap] = {
    "NO_FACE": lambda r: NoFace(r),
    "NO_SPEECH": lambda r: NoSpeech(r),
    "SCRIPT_TOO_LONG": lambda r: ScriptTooLong(r),
}
# For V4's animate_registry when it merges.
REGISTRY_ENTRIES: Final[dict[str, str]] = {"ditto_modal": "clipcart_core.realtalk.ditto_modal:DittoModalTalker"}


def wav_ms(path: Path) -> int:
    with wave.open(str(path), "rb") as wf:
        return round(wf.getnframes() * 1000 / wf.getframerate())


class DittoModalTalker:
    name = "ditto_modal"
    version = "ditto-v0.4-pytorch"
    needs_gpu = False  # the GPU is on Modal

    def __init__(self, backend: Any = None, long_side: int = LONG_SIDE, environ: Any = None) -> None:
        if backend is None:
            from clipcart_core.remote.modal_backend import ModalBackend

            backend = ModalBackend(CLS_NAME)
        self.backend = backend
        self.long_side = int(long_side)
        self._environ = environ
        self.last_timings: dict[str, Any] = {}

    def check(self) -> None:
        calls.require_opt_in(self._environ)
        ffmpeg.find_tools()
        try:
            self.backend.check()
        except calls.RemoteUnavailable as exc:
            raise calls.unavailable(exc.reason) from None

    def load(self) -> None:
        return None

    def unload(self) -> None:
        return None

    def plan(self, src_w: int, src_h: int, aspect: str, audio_ms: int, seed: int) -> TalkingSettings:
        if aspect not in ASPECTS:
            raise ValueError(f"unknown aspect {aspect!r}")
        w, h = output_size(aspect, src_w, src_h, self.long_side, MULTIPLE)
        frames = math.ceil(int(audio_ms) * FPS / 1000)
        if not 2 <= frames <= MAX_TALK_FRAMES:
            raise ValueError(f"audio gives {frames} frames (allowed 2..{MAX_TALK_FRAMES})")
        return TalkingSettings(width=w, height=h, fps=FPS, frames=frames, audio_ms=int(audio_ms), seed=int(seed))

    def animate_talking(self, image: Image.Image, wav: Path, settings: TalkingSettings, out_path: Path,
                        ctx: RunContext) -> VideoFile:
        calls.require_opt_in(self._environ)
        data = Path(wav).read_bytes()
        if not 44 < len(data) <= MAX_WAV_BYTES:
            raise EngineFailed("bad_audio", "The voice could not be used.")
        buf = io.BytesIO()
        fit(image, settings.width, settings.height).save(buf, format="PNG")
        result = calls.run_remote(self.backend, "animate",
                                  {"image_png": buf.getvalue(), "wav": data, "width": settings.width,
                                   "height": settings.height, "seed": settings.seed},
                                  ctx, cap_s=REMOTE_CAP_S, errors=ERRORS, environ=self._environ)
        mp4 = result.get("mp4")
        if not isinstance(mp4, (bytes, bytearray)) or len(mp4) < 64 or mp4[4:8] != b"ftyp":
            raise EngineFailed("bad_remote_video", "The cloud model returned an unreadable video.")
        if len(mp4) > MAX_VIDEO_BYTES:
            raise EngineFailed("video_too_large", "The video came out too large.")
        out_path.write_bytes(bytes(mp4))
        self.last_timings = dict(result.get("timings") or {})
        ctx.on_progress("rendering", 1.0)
        n = int(result.get("frames") or settings.frames)
        return VideoFile(path=out_path, width=settings.width, height=settings.height, fps=FPS, frames=n,
                         duration_ms=round(n * 1000 / FPS))
