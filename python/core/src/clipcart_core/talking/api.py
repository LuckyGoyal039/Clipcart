"""The two talking plug-in interfaces: text-to-speech (`speak`) and the talking clip (`animate_talking`).

A TTS plug-in only writes a wav; a talking plug-in only writes the mp4 (with its audio). Checking the wav,
probing the mp4, the poster, the upload and the DB are done once, in the worker, for every plug-in.

Engine contract (security): `text` is PLAIN TEXT. An engine must turn off every markup, phoneme and
filename mode of its backend (SAPI: SVSFIsNotXML, never SVSFIsFilename). The script never reaches argv
or logs; argv holds only numbers, enum-mapped strings and paths inside `RunContext.tmp_dir`.

`RunContext`, `VideoFile` and the error classes are the video plug-in's (clipcart_core.video.api).
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, Protocol

from clipcart_core.video.api import RunContext, VideoError, VideoFile

if TYPE_CHECKING:  # Pillow is only needed by callers; keep the import light
    from PIL import Image

# videos.stage values of a talking video, in order (apps/web/src/lib/talking-schemas.ts TALKING_STAGES).
STAGES: Final[tuple[str, ...]] = ("queued", "preparing", "speaking", "loading_model", "rendering", "uploading", "done")

SCRIPT_MAX: Final[int] = 2500  # code points; == TS SCRIPT_MAX == the talking branch of the videos.prompt CHECK
MAX_AUDIO_MS: Final[int] = 180_000  # a hard cap on the spoken audio (3 minutes)
MIN_AUDIO_MS: Final[int] = 300  # shorter than this is not speech
MAX_WAV_BYTES: Final[int] = 16 * 2**20  # checked before the wav is parsed; 180 s of mono 16-bit up to 44.1 kHz fits
# (Kokoro 24 kHz = 8.6 MB, tones and SAPI 22.05 kHz = 7.9 MB)
SILENCE_DBFS: Final[float] = -50.0  # RMS below this is silence


@dataclass(frozen=True)
class Voice:
    id: str  # a catalogue slot, e.g. "en_us_female" (clipcart_core.talking.voices)
    label: str
    lang: str
    gender: str
    native: str  # the engine's own name, e.g. "Microsoft Zira Desktop"


@dataclass(frozen=True)
class TtsSettings:
    rate: float = 1.0
    sample_rate: int = 22050
    extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class AudioFile:
    path: Path
    sample_rate: int
    channels: int
    duration_ms: int


class TtsEngine(Protocol):
    name: str  # "sapi"
    version: str  # "1" -> videos.tts_engine = "sapi@1"
    needs_gpu: bool

    def check(self) -> None: ...  # startup; raises EngineUnavailable("tts_unavailable" | "no_voices")

    def voices(self) -> tuple[Voice, ...]: ...  # the catalogue slots this engine can speak

    def speak(self, text: str, voice: str, settings: TtsSettings, out_path: Path, ctx: RunContext) -> AudioFile: ...


@dataclass(frozen=True)
class TalkingSettings:
    width: int
    height: int
    fps: int
    frames: int
    audio_ms: int
    seed: int
    extra: Mapping[str, Any] = field(default_factory=dict)


class TalkingEngine(Protocol):
    name: str  # "audiopulse"
    version: str
    needs_gpu: bool

    def check(self) -> None: ...

    def load(self) -> None: ...

    def unload(self) -> None: ...

    def plan(self, src_w: int, src_h: int, aspect: str, audio_ms: int, seed: int) -> TalkingSettings: ...

    def animate_talking(self, image: Image.Image, wav: Path, settings: TalkingSettings, out_path: Path,
                        ctx: RunContext) -> VideoFile: ...


# ---------------------------------------------------------------------------- errors (all final)
class NoSpeech(VideoError):
    code = "NO_SPEECH"
    default_reason = "no_speech"
    default_message = "The voice could not read this script. Use words in English."
    retryable = False


class ScriptTooLong(VideoError):
    code = "SCRIPT_TOO_LONG"
    default_reason = "audio_too_long"
    default_message = "This script takes longer than 3 minutes to say. Shorten it."
    retryable = False


class VoiceUnavailable(VideoError):
    code = "VOICE_UNAVAILABLE"
    default_reason = "voice_missing"
    default_message = "This voice is not installed on the video worker."
    retryable = False


class NoFace(VideoError):
    """A talking-head model found no face in the source image (final). The placeholder never raises it."""

    code = "NO_FACE"
    default_reason = "no_face"
    default_message = "No face found in this image."
    retryable = False


class InvalidScript(VideoError):
    """The worker's re-check of the API's script rules failed (defence in depth)."""

    code = "VALIDATION_FAILED"
    default_reason = "invalid_script"
    default_message = "This script cannot be spoken."
    retryable = False


__all__ = [
    "MAX_AUDIO_MS", "MAX_WAV_BYTES", "MIN_AUDIO_MS", "SCRIPT_MAX", "SILENCE_DBFS", "STAGES", "AudioFile",
    "InvalidScript", "NoFace", "NoSpeech", "RunContext", "ScriptTooLong", "TalkingEngine", "TalkingSettings", "TtsEngine",
    "TtsSettings", "VideoFile", "Voice", "VoiceUnavailable",
]
