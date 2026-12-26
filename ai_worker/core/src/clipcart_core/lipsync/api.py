"""The lip-sync engine interface (story-to-video, kind "script"): a finished silent clip + one speaker's wav ->
the same clip with that speaker's mouth moving to the speech.

The contract (shared with the script job, clipcart_local.script_job):
- sync() returns a LipSyncResult whose mp4 has NO audio and the SAME frame count, size and fps as the input
  clip; the caller checks that and keeps the plain clip otherwise.
- speaker_embedding (512 floats, ArcFace) picks the speaker's face when the clip shows several; None = the
  largest face.
- Every failure is a LipSyncError with one of CODES. The caller treats each one as "keep the plain clip"
  (no_face, validation_failed, timeout, engine_unavailable, gpu_oom, modal_limit) or as a stop (stopped).
- check() raises LipSyncError("engine_unavailable") when the engine cannot be used on this worker.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Final, Protocol

CODES: Final[tuple[str, ...]] = (
    "no_face",
    "validation_failed",
    "gpu_oom",
    "timeout",
    "engine_unavailable",
    "modal_limit",
    "stopped",
)


class LipSyncError(Exception):
    """A lip-sync failure. `code` is one of CODES; `reason` is a short machine string (never user text)."""

    def __init__(self, code: str, reason: str = "") -> None:
        if code not in CODES:
            code = "engine_unavailable"
        self.code = code
        self.reason = reason or code
        super().__init__(f"{self.code}/{self.reason}")


@dataclass(frozen=True)
class LipSyncResult:
    video_mp4: bytes
    face_found: bool
    match: float | None  # cosine of the synced face to speaker_embedding (None: no embedding given / pass-through)


class LipSyncEngine(Protocol):
    name: str

    def check(self) -> None: ...  # raises LipSyncError("engine_unavailable") when unusable

    def sync(self, video_mp4: bytes, wav: bytes, *, speaker_embedding: list[float] | None, fps: int, seed: int,
             should_stop: Callable[[], bool], on_progress: Callable[[float], None] | None = None) -> LipSyncResult: ...
