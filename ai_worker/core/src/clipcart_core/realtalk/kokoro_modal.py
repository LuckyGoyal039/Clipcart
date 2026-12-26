"""`kokoro_modal`: Kokoro-82M text -> speech on a Modal CPU container (TEST ONLY, CLIPCART_REAL_MODELS=1).

The script (plain text) and the voice slot go to the Modal class `KokoroTts` (kokoro-onnx, pinned model
files); the 24 kHz mono 16-bit wav comes back and is written to out_path. The script is never logged.
Voice slots (the catalogue in clipcart_core.talking.voices) -> Kokoro voices: see VOICE_TABLE (US "a" voices,
British "b" voices; the story narrator is bm_fable).
"""

from __future__ import annotations

import io
import wave
from pathlib import Path
from typing import Any, Final

from clipcart_core.remote import calls
from clipcart_core.talking.api import (
    MAX_AUDIO_MS,
    MAX_WAV_BYTES,
    SCRIPT_MAX,
    AudioFile,
    NoSpeech,
    ScriptTooLong,
    TtsSettings,
    Voice,
    VoiceUnavailable,
)
from clipcart_core.video.api import EngineFailed, RunContext

CLS_NAME: Final[str] = "KokoroTts"
REMOTE_CAP_S: Final[float] = 120.0 + 300.0 + 30.0  # startup + timeout (rm_app KOKORO_TIMEOUT_S) + slack
# Same slots and order as clipcart_core.talking.voices.VOICES and rm_app.KOKORO_VOICES (a contract test checks).
VOICE_TABLE: Final[tuple[Voice, ...]] = (
    Voice("en_us_female", "Female (US)", "en-US", "female", "af_heart"),
    Voice("en_us_male", "Male (US)", "en-US", "male", "am_michael"),
    Voice("en_us_female_2", "Female 2 (US)", "en-US", "female", "af_bella"),
    Voice("en_us_female_3", "Female 3 (US)", "en-US", "female", "af_nicole"),
    Voice("en_gb_female", "Female (UK)", "en-GB", "female", "bf_emma"),
    Voice("en_gb_female_2", "Female 2 (UK)", "en-GB", "female", "bf_isabella"),
    Voice("en_us_male_2", "Male 2 (US)", "en-US", "male", "am_adam"),
    Voice("en_us_male_3", "Male 3 (US)", "en-US", "male", "am_eric"),
    Voice("en_gb_male", "Male (UK)", "en-GB", "male", "bm_george"),
    Voice("en_gb_male_2", "Male 2 (UK)", "en-GB", "male", "bm_lewis"),
    Voice("en_narrator", "Narrator (UK)", "en-GB", "male", "bm_fable"),
)
ERRORS: Final[calls.ErrorMap] = {
    "NO_SPEECH": lambda r: NoSpeech(r),
    "SCRIPT_TOO_LONG": lambda r: ScriptTooLong(r),
    "VOICE_UNAVAILABLE": lambda r: VoiceUnavailable(r),
}
# For V4's tts_registry when it merges.
REGISTRY_ENTRIES: Final[dict[str, str]] = {"kokoro_modal": "clipcart_core.realtalk.kokoro_modal:KokoroModalTts"}


class KokoroModalTts:
    name = "kokoro_modal"
    version = "kokoro-82m-v1.0"
    needs_gpu = False

    def __init__(self, backend: Any = None, environ: Any = None) -> None:
        if backend is None:
            from clipcart_core.remote.modal_backend import ModalBackend

            backend = ModalBackend(CLS_NAME)
        self.backend = backend
        self._environ = environ
        self.last_timings: dict[str, Any] = {}

    def check(self) -> None:
        calls.require_opt_in(self._environ)
        try:
            self.backend.check()
        except calls.RemoteUnavailable as exc:
            raise calls.unavailable(exc.reason) from None

    def voices(self) -> tuple[Voice, ...]:
        return VOICE_TABLE

    def speak(self, text: str, voice: str, settings: TtsSettings, out_path: Path, ctx: RunContext) -> AudioFile:
        calls.require_opt_in(self._environ)
        if voice not in {v.id for v in VOICE_TABLE}:
            raise VoiceUnavailable("unknown_voice")
        text = str(text or "")
        if not text.strip():
            raise NoSpeech("empty_script")
        if len(text) > SCRIPT_MAX:
            raise ScriptTooLong("script_too_long")
        ctx.on_progress("speaking", 0.0)
        result = calls.run_remote(self.backend, "speak", {"text": text, "voice": voice, "rate": float(settings.rate)},
                                  ctx, cap_s=REMOTE_CAP_S, errors=ERRORS, environ=self._environ)
        data = result.get("wav")
        if not isinstance(data, (bytes, bytearray)) or not 44 <= len(data) <= MAX_WAV_BYTES:
            raise EngineFailed("bad_audio", "The voice could not be made.")
        audio = _wav_info(bytes(data), out_path)
        if audio.duration_ms > MAX_AUDIO_MS:
            raise ScriptTooLong("audio_too_long")
        out_path.write_bytes(bytes(data))
        self.last_timings = dict(result.get("timings") or {})
        ctx.on_progress("speaking", 1.0)
        return audio


def _wav_info(data: bytes, path: Path) -> AudioFile:
    try:
        with wave.open(io.BytesIO(data), "rb") as wf:
            sr, ch, width, n = wf.getframerate(), wf.getnchannels(), wf.getsampwidth(), wf.getnframes()
    except (wave.Error, EOFError):
        raise EngineFailed("bad_audio", "The voice could not be made.") from None
    if width != 2 or not 1 <= ch <= 2 or not 8000 <= sr <= 48000:
        raise EngineFailed("bad_audio", "The voice could not be made.")
    if n == 0:
        raise NoSpeech("silent_audio")
    return AudioFile(path=path, sample_rate=sr, channels=ch, duration_ms=round(n * 1000 / sr))
