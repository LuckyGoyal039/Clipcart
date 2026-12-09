"""The V4 talking-avatar plug-in interfaces, copied by name from the V4 plan (§4.2, §5.1).

TEMPORARY: reconcile with clipcart_core.talking.api when the V4 branch (avatar-v4) merges; the names
and signatures here are meant to be identical so the engines need no change.

- TTS:     speak(text, voice, settings, out_path, ctx) -> AudioFile    (a wav file)
- Talking: animate_talking(image, wav, settings, out_path, ctx) -> VideoFile   (an mp4 with audio)
Both reuse RunContext, VideoFile and the error classes from clipcart_core.video.api.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, Protocol

from clipcart_core.video.api import RunContext, VideoError, VideoFile

if TYPE_CHECKING:
    from PIL import Image

STAGES: Final[tuple[str, ...]] = ("queued", "preparing", "speaking", "loading_model", "rendering", "uploading", "done")
SCRIPT_MAX: Final[int] = 500
MAX_AUDIO_MS: Final[int] = 60_000
MIN_AUDIO_MS: Final[int] = 300
MAX_WAV_BYTES: Final[int] = 16 * 2**20
VOICES: Final[tuple[str, ...]] = ("en_us_female", "en_us_male")


@dataclass(frozen=True)
class Voice:
    id: str
    label: str
    lang: str
    gender: str
    native: str  # the engine's own name, e.g. "af_heart"


@dataclass(frozen=True)
class TtsSettings:
    rate: float = 1.0
    sample_rate: int = 22050  # the engine may return its native rate (Kokoro: 24 kHz); check_wav accepts 8-48 kHz
    extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class AudioFile:
    path: Path
    sample_rate: int
    channels: int
    duration_ms: int


@dataclass(frozen=True)
class TalkingSettings:
    width: int
    height: int
    fps: int
    frames: int
    audio_ms: int
    seed: int
    extra: Mapping[str, Any] = field(default_factory=dict)


class TtsEngine(Protocol):
    name: str
    version: str
    needs_gpu: bool

    def check(self) -> None: ...

    def voices(self) -> tuple[Voice, ...]: ...

    def speak(self, text: str, voice: str, settings: TtsSettings, out_path: Path, ctx: RunContext) -> AudioFile: ...


class TalkingEngine(Protocol):
    name: str
    version: str
    needs_gpu: bool

    def check(self) -> None: ...

    def load(self) -> None: ...

    def unload(self) -> None: ...

    def plan(self, src_w: int, src_h: int, aspect: str, audio_ms: int, seed: int) -> TalkingSettings: ...

    def animate_talking(self, image: Image.Image, wav: Path, settings: TalkingSettings, out_path: Path,
                        ctx: RunContext) -> VideoFile: ...


class NoSpeech(VideoError):
    code = "NO_SPEECH"
    default_reason = "no_speech"
    default_message = "The script has nothing the voice can say."
    retryable = False


class ScriptTooLong(VideoError):
    code = "SCRIPT_TOO_LONG"
    default_reason = "script_too_long"
    default_message = "The script is too long."
    retryable = False


class VoiceUnavailable(VideoError):
    code = "VOICE_UNAVAILABLE"
    default_reason = "voice_unavailable"
    default_message = "This voice is not available."
    retryable = False


class NoFace(VideoError):
    """V4 §10.2: a face-detector miss is final NO_FACE."""

    code = "NO_FACE"
    default_reason = "no_face"
    default_message = "No face found in this image."
    retryable = False
