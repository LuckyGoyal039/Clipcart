"""`latentsync_modal`: LatentSync 1.5 lip-sync on a Modal L4 GPU (TEST ONLY, CLIPCART_REAL_MODELS=1).

A finished silent clip (25 fps H.264 mp4) and one speaker's wav go to the Modal class `LipSync` in the deployed
app `clipcart-real-models` (ai_worker/real_models/rm_app.py). There the speaker's face is found (InsightFace,
matched to speaker_embedding, else the largest face), a fixed padded box around it is cut out, LatentSync
redraws the mouth inside that box only, and the box is pasted back with a soft edge. The mp4 that comes back
has no audio and the same frames, size and fps as the input clip (the caller checks that).

Every failure becomes a clipcart_core.lipsync.api.LipSyncError; the caller keeps the plain clip. Like the
other real-model engines the remote call goes through calls.run_remote (progress, stop -> cancel, local cap).
"""

from __future__ import annotations

import math
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final

from clipcart_core.lipsync.api import LipSyncError, LipSyncResult
from clipcart_core.remote import calls
from clipcart_core.talking.api import MAX_WAV_BYTES
from clipcart_core.timing import Deadline
from clipcart_core.video.api import (
    MAX_VIDEO_BYTES,
    EngineUnavailable,
    GpuOutOfMemory,
    RunContext,
    VideoError,
    VideoStopped,
    VideoTimeout,
)

CLS_NAME: Final[str] = "LipSync"
FPS: Final[int] = 25  # LatentSync works at 25 fps (its whisper chunks are 25 per second)
EMBEDDING_DIM: Final[int] = 512  # buffalo_l w600k_r50 (clipcart_core.face scoring embedding)
REMOTE_CAP_S: Final[float] = 300.0 + 600.0 + 60.0  # startup + rm_app LIPSYNC_TIMEOUT_S + slack


class _RemoteNoFace(VideoError):
    code = "NO_FACE"
    default_reason = "no_face"


class _RemoteInvalid(VideoError):
    code = "VALIDATION_FAILED"
    default_reason = "validation_failed"


ERRORS: Final[calls.ErrorMap] = {
    "NO_FACE": lambda r: _RemoteNoFace(r),
    "VALIDATION_FAILED": lambda r: _RemoteInvalid(r),
}


def to_lipsync_error(exc: VideoError) -> LipSyncError:
    """The shared loop's VideoError -> the lip-sync contract's codes."""
    reason = str(getattr(exc, "reason", "") or "")[:80]
    if isinstance(exc, VideoStopped):
        return LipSyncError("stopped", reason)
    if isinstance(exc, VideoTimeout):
        return LipSyncError("timeout", reason)
    if isinstance(exc, GpuOutOfMemory):
        return LipSyncError("gpu_oom", reason)
    if isinstance(exc, EngineUnavailable):
        return LipSyncError("modal_limit" if reason == "modal_limit" else "engine_unavailable", reason)
    if exc.code == "NO_FACE":
        return LipSyncError("no_face", reason)
    return LipSyncError("validation_failed", reason)  # bad input, bad result or a model error on this clip


def _embedding(raw: Any) -> list[float] | None:
    if raw is None:
        return None
    try:
        vec = [float(x) for x in raw]
    except (TypeError, ValueError):
        raise LipSyncError("validation_failed", "bad_embedding") from None
    if len(vec) != EMBEDDING_DIM or not all(math.isfinite(x) for x in vec):
        raise LipSyncError("validation_failed", "bad_embedding")
    return vec


def _is_mp4(data: Any) -> bool:
    return isinstance(data, (bytes, bytearray)) and 64 <= len(data) <= MAX_VIDEO_BYTES and data[4:8] == b"ftyp"


class LatentSyncModal:
    name = "latentsync_modal"
    version = "latentsync-1.5"

    def __init__(self, backend: Any = None, environ: Any = None) -> None:
        if backend is None:
            from clipcart_core.remote.modal_backend import ModalBackend

            backend = ModalBackend(CLS_NAME)
        self.backend = backend
        self._environ = environ
        self.last_timings: dict[str, Any] = {}

    def check(self) -> None:
        if not calls.real_models_enabled(self._environ):
            raise LipSyncError("engine_unavailable", "real_models_disabled")
        try:
            self.backend.check()
        except calls.RemoteUnavailable as exc:
            raise LipSyncError("modal_limit" if exc.reason == "modal_limit" else "engine_unavailable",
                               exc.reason) from None

    def sync(self, video_mp4: bytes, wav: bytes, *, speaker_embedding: list[float] | None, fps: int, seed: int,
             should_stop: Callable[[], bool], on_progress: Callable[[float], None] | None = None) -> LipSyncResult:
        if not calls.real_models_enabled(self._environ):
            raise LipSyncError("engine_unavailable", "real_models_disabled")
        if not _is_mp4(video_mp4):
            raise LipSyncError("validation_failed", "bad_video")
        if not isinstance(wav, (bytes, bytearray)) or not 44 < len(wav) <= MAX_WAV_BYTES or wav[:4] != b"RIFF":
            raise LipSyncError("validation_failed", "bad_wav")
        if int(fps) != FPS:
            raise LipSyncError("validation_failed", "bad_fps")
        emb = _embedding(speaker_embedding)

        def note(_stage: str, p: float) -> None:
            if on_progress is not None:
                on_progress(float(p))

        ctx = RunContext(on_progress=note, deadline=Deadline(REMOTE_CAP_S), should_stop=should_stop,
                         tmp_dir=Path(tempfile.gettempdir()))
        kwargs = {"video_mp4": bytes(video_mp4), "wav": bytes(wav), "speaker_emb": emb, "fps": FPS,
                  "seed": int(seed)}
        try:
            result = calls.run_remote(self.backend, "sync", kwargs, ctx, cap_s=REMOTE_CAP_S, errors=ERRORS,
                                      environ=self._environ)
        except VideoError as exc:
            raise to_lipsync_error(exc) from None
        mp4 = result.get("mp4")
        if not _is_mp4(mp4):
            raise LipSyncError("validation_failed", "bad_remote_video")
        face = result.get("face") if isinstance(result.get("face"), dict) else {}
        match = face.get("match")
        try:
            match = None if match is None else float(match)
        except (TypeError, ValueError):
            match = None
        self.last_timings = dict(result.get("timings") or {})
        if on_progress is not None:
            on_progress(1.0)
        return LipSyncResult(video_mp4=bytes(mp4), face_found=bool(face.get("found", True)), match=match)
