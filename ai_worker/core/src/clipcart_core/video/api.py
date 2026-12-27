"""The video plug-in interface: `make_video(image, prompt, settings) -> mp4 file`.

A plug-in (a "video engine") only writes the mp4. Poster, probe, validation and upload are done
once, in the worker, for every plug-in. Model-specific size and frame rules stay inside the
plug-in's `plan()` (LTX needs multiples of 32 and 8k+1 frames, Wan needs 4k+1).

Argument rule (security), for every plug-in that shells out: argv holds only numbers,
enum-mapped strings and paths inside `RunContext.tmp_dir`. The prompt and `settings.extra`
never reach argv or logs.

The enum tuples here are a contract with apps/web/src/db/schema.ts (VIDEO_MOTIONS, VIDEO_CAMERAS,
VIDEO_CAMERA_MOTION, VIDEO_INTENSITY, VIDEO_ASPECTS, GENERATION_STATUSES) and docs/api/openapi.yaml;
a contract test checks them.

V3 (video controls): the user's choices live in `videos.settings` (jsonb, no migration):
`{"v": 1, "camera": ..., "intensity": 0..100, "end": {...ids only...}}`. `videos.motion` keeps one of
the five legacy values (CAMERA_TO_MOTION), so the 0007 CHECK and older readers keep working.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, Protocol

from clipcart_core.timing import Deadline

if TYPE_CHECKING:  # Pillow is only needed by callers; keep the import light
    from PIL import Image

MOTIONS: Final[tuple[str, ...]] = ("auto", "zoom_in", "zoom_out", "pan_left", "pan_right")
# Camera presets (V3). The five legacy motions come first, in the same order.
CAMERAS: Final[tuple[str, ...]] = (
    "auto", "zoom_in", "zoom_out", "pan_left", "pan_right",
    "static", "slow_push", "dolly_in", "dolly_out", "crash_zoom", "whip_pan",
    "tilt_up", "tilt_down", "crane_up", "crane_down", "orbit_left", "orbit_right", "handheld",
)
# The legacy `videos.motion` value written for each camera (the 0007 CHECK allows only MOTIONS).
CAMERA_TO_MOTION: Final[Mapping[str, str]] = {
    "auto": "auto",
    "zoom_in": "zoom_in",
    "zoom_out": "zoom_out",
    "pan_left": "pan_left",
    "pan_right": "pan_right",
    "static": "auto",
    "slow_push": "zoom_in",
    "dolly_in": "zoom_in",
    "dolly_out": "zoom_out",
    "crash_zoom": "zoom_in",
    "whip_pan": "pan_right",
    "tilt_up": "auto",
    "tilt_down": "auto",
    "crane_up": "zoom_out",
    "crane_down": "zoom_in",
    "orbit_left": "pan_left",
    "orbit_right": "pan_right",
    "handheld": "auto",
}
INTENSITY_MIN: Final[int] = 0
INTENSITY_MAX: Final[int] = 100
DEFAULT_INTENSITY: Final[int] = 50  # == the V2 amplitudes exactly
SOURCE_KINDS: Final[tuple[str, ...]] = ("generation_image", "character_photo")
SETTINGS_VERSION: Final[int] = 1
ASPECTS: Final[tuple[str, ...]] = ("source", "landscape", "portrait", "square")
# videos.stage values in order (apps/web/src/lib/video-types.ts VideoStage).
STAGES: Final[tuple[str, ...]] = ("queued", "preparing", "loading_model", "rendering", "uploading", "done")
STATUSES: Final[tuple[str, ...]] = ("queued", "running", "succeeded", "failed", "canceled")
DURATIONS: Final[tuple[int, ...]] = (3, 4, 5)

MAX_VIDEO_BYTES: Final[int] = 52_428_800  # == the videos_size_bytes_check CHECK
SCRIPT_MAX_VIDEO_BYTES: Final[int] = 209_715_200  # == its script branch (a 12-minute story video, 200 MiB)
MIN_SIDE: Final[int] = 256
MAX_SIDE: Final[int] = 1280
MAX_FRAMES: Final[int] = 300

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")


@dataclass(frozen=True)
class EndFrameRef:
    """`settings.end`: which image the clip ends on. Ids only, never a storage key (the worker reads the key
    from the live row, scoped to the video's user and character)."""

    kind: str
    image_id: str | None = None
    photo_id: str | None = None
    generation_id: str | None = None


@dataclass(frozen=True)
class VideoRequest:
    """What the user asked for: parsed, validated and typed (see parse_request)."""

    aspect: str
    duration_s: int
    seed: int
    camera: str = "auto"
    intensity: int = DEFAULT_INTENSITY
    end_image: Image.Image | None = field(default=None, compare=False, repr=False)


@dataclass(frozen=True)
class VideoSettings:
    """Resolved by the engine's plan(), then passed to make_video."""

    # V2 fields: names and order unchanged (V2 tests and fakes build VideoSettings(motion=...)).
    width: int
    height: int
    fps: int
    frames: int
    duration_s: int
    motion: str
    seed: int
    extra: Mapping[str, Any] = field(default_factory=dict)  # videos.settings jsonb
    # V3 additions, all defaulted. camera None -> the engine uses `motion` (a V2-built settings object).
    camera: str | None = None
    intensity: int = DEFAULT_INTENSITY
    end_image: Image.Image | None = field(default=None, compare=False, repr=False)


@dataclass(frozen=True)
class VideoCapabilities:
    """What an engine can do. The worker publishes it in its heartbeat (info.videoEngine); the web app takes the
    intersection over live workers, hides what is missing and refuses it (422); the worker is the last check."""

    cameras: frozenset[str]
    intensity: bool
    end_frame: bool
    durations: tuple[int, ...] = DURATIONS
    aspects: tuple[str, ...] = ASPECTS

    def unsupported(self, req: VideoRequest, has_end: bool) -> list[str]:
        """The request fields this engine cannot honour, in a fixed order. `intensity` is only listed when it
        differs from the default (an engine without intensity renders the default)."""
        bad = []
        if req.camera not in self.cameras:
            bad.append("camera")
        if has_end and not self.end_frame:
            bad.append("end_frame")
        if req.duration_s not in self.durations:
            bad.append("duration")
        if req.aspect not in self.aspects:
            bad.append("aspect")
        if not self.intensity and req.intensity != DEFAULT_INTENSITY:
            bad.append("intensity")
        return bad

    def to_json(self) -> dict[str, Any]:
        """The heartbeat shape (camelCase, like the web's VideoCapabilities)."""
        return {
            "cameras": [c for c in CAMERAS if c in self.cameras],
            "intensity": bool(self.intensity),
            "endFrame": bool(self.end_frame),
            "durations": [int(d) for d in self.durations],
            "aspects": [a for a in ASPECTS if a in self.aspects],
        }


FULL_CAPABILITIES: Final[VideoCapabilities] = VideoCapabilities(frozenset(CAMERAS), True, True)
# What a pre-V3 engine can do: the five motions, no intensity, no end frame.
LEGACY_CAPABILITIES: Final[VideoCapabilities] = VideoCapabilities(frozenset(MOTIONS), False, False)


def capabilities_of(engine: Any) -> VideoCapabilities:
    caps = getattr(engine, "capabilities", None)
    return caps if isinstance(caps, VideoCapabilities) else LEGACY_CAPABILITIES


def _uuid(value: Any, what: str) -> str:
    if not isinstance(value, str) or not _UUID.match(value):
        raise ValueError(f"{what} must be a uuid")
    return value


def _end_ref(raw: Any) -> EndFrameRef | None:
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise ValueError("settings.end must be an object")
    kind = raw.get("kind")
    if kind == "generation_image":
        if "photoId" in raw:
            raise ValueError("settings.end: photoId is not allowed for an image")
        gen = raw.get("generationId")
        return EndFrameRef(kind, image_id=_uuid(raw.get("imageId"), "settings.end.imageId"),
                           generation_id=None if gen is None else _uuid(gen, "settings.end.generationId"))
    if kind == "character_photo":
        if "imageId" in raw or "generationId" in raw:
            raise ValueError("settings.end: imageId/generationId are not allowed for a photo")
        return EndFrameRef(kind, photo_id=_uuid(raw.get("photoId"), "settings.end.photoId"))
    raise ValueError("settings.end.kind is unknown")


def parse_request(row: Mapping[str, Any]) -> tuple[VideoRequest, EndFrameRef | None]:
    """A videos row -> (request, end frame ref).

    `settings` {} (a V2 row) -> camera = row.motion, intensity 50, no end frame. Raises ValueError on: settings
    not an object; an unknown settings version; camera not in CAMERAS; intensity not an int (bool rejected) or
    outside 0..100; end not an object, a bad kind, a non-uuid id or an id of the other kind. Unknown extra keys
    are tolerated (a future engine may read them from VideoSettings.extra).
    """
    settings = row.get("settings")
    if settings is None:
        settings = {}
    if not isinstance(settings, Mapping):
        raise ValueError("settings must be an object")
    version = settings.get("v", SETTINGS_VERSION)
    if version != SETTINGS_VERSION or isinstance(version, bool):
        raise ValueError("unknown settings version")
    camera = settings.get("camera", row.get("motion"))
    if not isinstance(camera, str) or camera not in CAMERAS:
        raise ValueError("unknown camera")
    intensity = settings.get("intensity", DEFAULT_INTENSITY)
    if not isinstance(intensity, int) or isinstance(intensity, bool) or not (
            INTENSITY_MIN <= intensity <= INTENSITY_MAX):
        raise ValueError("intensity must be an int in 0..100")
    end = _end_ref(settings.get("end"))
    try:
        duration_s, seed = int(row["duration_s"]), int(row["seed"])
    except (KeyError, TypeError, ValueError):
        raise ValueError("duration_s and seed must be ints") from None
    req = VideoRequest(aspect=str(row.get("aspect")), duration_s=duration_s, seed=seed, camera=camera,
                       intensity=intensity)
    return req, end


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
    version: str  # "2" -> videos.engine = "kenburns@2"
    needs_gpu: bool
    # What this engine can do (cameras, intensity, end frame, durations, aspects). Set by check() at the latest;
    # the worker publishes it in its heartbeat and refuses jobs that need more. Missing = LEGACY_CAPABILITIES.
    capabilities: VideoCapabilities

    def check(self) -> None: ...  # startup; raises EngineUnavailable(reason)

    def load(self) -> None: ...  # heavy weights (a no-op for kenburns)

    def unload(self) -> None: ...

    # Sizes, frames and the resolved camera for one request; request.end_image (RGB, any size) rides along on
    # VideoSettings.end_image and the engine fits it to width x height. Raises ValueError for what it cannot do.
    def plan(self, src_w: int, src_h: int, request: VideoRequest) -> VideoSettings: ...

    def make_video(self, image: Image.Image, prompt: str, settings: VideoSettings, out_path: Path,
                   ctx: RunContext) -> VideoFile: ...


def engine_label(engine: Any) -> str:
    """videos.engine, e.g. 'kenburns@2'."""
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
