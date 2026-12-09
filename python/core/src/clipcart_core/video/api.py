"""The video plug-in interface: `make_video(image, prompt, settings) -> mp4 file`.

A plug-in (a "video engine") only writes the mp4. Poster, probe, validation and upload are done
once, in the worker, for every plug-in. Model-specific size and frame rules stay inside the
plug-in's `plan()` (LTX needs multiples of 32 and 8k+1 frames, Wan needs 4k+1).

Argument rule (security), for every plug-in that shells out: argv holds only numbers,
enum-mapped strings and paths inside `RunContext.tmp_dir`. The prompt and `settings.extra`
never reach argv or logs.

The enum tuples here are a contract with apps/web/src/db/schema.ts (VIDEO_MOTIONS,
VIDEO_ASPECTS, GENERATION_STATUSES) and docs/api/openapi.yaml; a contract test checks them.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, Protocol

from clipcart_core.timing import Deadline

if TYPE_CHECKING:  # Pillow is only needed by callers; keep the import light
    from PIL import Image

MOTIONS: Final[tuple[str, ...]] = ("auto", "zoom_in", "zoom_out", "pan_left", "pan_right")
ASPECTS: Final[tuple[str, ...]] = ("source", "landscape", "portrait", "square")
# videos.stage values in order (apps/web/src/lib/video-types.ts VideoStage).
STAGES: Final[tuple[str, ...]] = ("queued", "preparing", "loading_model", "rendering", "uploading", "done")
STATUSES: Final[tuple[str, ...]] = ("queued", "running", "succeeded", "failed", "canceled")
DURATIONS: Final[tuple[int, ...]] = (3, 4, 5)

MAX_VIDEO_BYTES: Final[int] = 52_428_800  # == the videos_size_bytes_check CHECK
MIN_SIDE: Final[int] = 256
MAX_SIDE: Final[int] = 1280
MAX_FRAMES: Final[int] = 300


@dataclass(frozen=True)
class VideoSettings:
    """Resolved by the engine's plan(), then passed to make_video."""

    width: int
    height: int
    fps: int
    frames: int
    duration_s: int
    motion: str
    seed: int
    extra: Mapping[str, Any] = field(default_factory=dict)  # videos.settings jsonb


@dataclass(frozen=True)
class VideoFile:
    path: Path
    width: int
    height: int
    fps: int
    frames: int
    duration_ms: int


@dataclass
class RunContext:
    on_progress: Callable[[str, float], None]  # stage in {"loading_model", "rendering"}, fraction 0..1
    deadline: Deadline
    should_stop: Callable[[], bool]  # polled; True -> raise VideoStopped
    tmp_dir: Path


class VideoEngine(Protocol):
    name: str  # "kenburns"
    version: str  # "1" -> videos.engine = "kenburns@1"
    needs_gpu: bool

    def check(self) -> None: ...  # startup; raises EngineUnavailable(reason)

    def load(self) -> None: ...  # heavy weights (a no-op for kenburns)

    def unload(self) -> None: ...

    def plan(self, src_w: int, src_h: int, aspect: str, duration_s: int, motion: str, seed: int) -> VideoSettings: ...

    def make_video(self, image: Image.Image, prompt: str, settings: VideoSettings, out_path: Path,
                   ctx: RunContext) -> VideoFile: ...


def engine_label(engine: Any) -> str:
    """videos.engine, e.g. 'kenburns@1'."""
    return f"{engine.name}@{engine.version}"


# ---------------------------------------------------------------------------- errors
class VideoError(Exception):
    """A video failure with the same fields as the worker's Failure. `message` is safe to show users."""

    code = "INTERNAL"
    default_reason = "video_failed"
    default_message = "The video could not be made."
    retryable = False

    def __init__(self, reason: str | None = None, message: str | None = None, *, code: str | None = None,
                 retryable: bool | None = None) -> None:
        self.reason = reason or self.default_reason
        self.message = message or self.default_message
        if code is not None:
            self.code = code
        if retryable is not None:
            self.retryable = retryable
        super().__init__(f"{self.code}/{self.reason}: {self.message}")


class EngineUnavailable(VideoError):
    code = "ENGINE_UNAVAILABLE"
    default_reason = "engine_unavailable"
    default_message = "The video engine is not available on this worker. It will be retried."
    retryable = True


class VideoTimeout(VideoError):
    code = "TIMEOUT"
    default_reason = "soft_deadline"
    default_message = "The video took too long to make. It will be retried."
    retryable = True


class VideoStopped(VideoError):
    code = "CANCELED"
    default_reason = "stopped"
    default_message = "The video was stopped."
    retryable = False


class EngineFailed(VideoError):
    code = "INTERNAL"
    default_reason = "encode_failed"
    default_message = "The video could not be encoded."
    retryable = False


class GpuOutOfMemory(VideoError):
    code = "GPU_OUT_OF_MEMORY"
    default_reason = "cuda_oom"
    default_message = "The GPU ran out of memory. It will be retried."
    retryable = True


class SourceInvalid(VideoError):
    """The source image cannot be used (final)."""

    code = "VALIDATION_FAILED"
    default_reason = "source_unreadable"
    default_message = "The source image could not be read."
    retryable = False
