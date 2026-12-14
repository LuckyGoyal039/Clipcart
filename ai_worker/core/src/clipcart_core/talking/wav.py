"""`check_wav`: the worker's check of every TTS engine's output (stdlib `wave` plus numpy for the RMS).

Order matters:
- the file size is checked BEFORE parsing (a huge wav is a too-long script, not a parser workload);
- 0 frames is checked before any division: SAPI writes a header-only wav (44-46 bytes) for text it cannot
  read (Arabic, Hindi, emoji-only; measured), which is NoSpeech, not a crash.
"""

from __future__ import annotations

import math
import wave
from pathlib import Path

from clipcart_core.talking.api import (
    MAX_AUDIO_MS,
    MAX_WAV_BYTES,
    MIN_AUDIO_MS,
    SILENCE_DBFS,
    AudioFile,
    NoSpeech,
    ScriptTooLong,
)
from clipcart_core.video.api import EngineFailed

MIN_RATE, MAX_RATE = 8000, 48000


def rms_dbfs(pcm16: bytes) -> float:
    """RMS of little-endian 16-bit PCM in dBFS (-inf for silence or no samples)."""
    import numpy as np

    n = len(pcm16) // 2
    if n == 0:
        return float("-inf")
    samples = np.frombuffer(pcm16[: n * 2], dtype="<i2").astype(np.float64)
    rms = math.sqrt(float(np.mean(samples * samples)))
    return 20.0 * math.log10(rms / 32768.0) if rms > 0 else float("-inf")


def check_wav(path: Path) -> AudioFile:
    """Raises ScriptTooLong (over 16 MB or over 180 s), NoSpeech (0 frames, under 0.3 s, or silent) or
    EngineFailed('bad_audio') (not 16-bit PCM, 8-48 kHz, 1-2 channels, or unreadable)."""
    try:
        size = path.stat().st_size
    except OSError:
        raise EngineFailed("bad_audio", "The voice engine made no audio file.") from None
    if size > MAX_WAV_BYTES:
        raise ScriptTooLong("audio_too_large")
    try:
        with wave.open(str(path), "rb") as w:
            channels, width, rate = w.getnchannels(), w.getsampwidth(), w.getframerate()
            if width != 2 or not MIN_RATE <= rate <= MAX_RATE or channels not in (1, 2):
                raise EngineFailed("bad_audio", "The voice engine made an invalid audio file.")
            data = w.readframes(w.getnframes())
    except (wave.Error, EOFError, OSError, ValueError):
        raise EngineFailed("bad_audio", "The voice engine made an invalid audio file.") from None
    frames = len(data) // (width * channels)  # what is really there, not what the header claims
    if frames == 0:
        raise NoSpeech("empty_audio")
    duration_ms = frames * 1000 // rate
    if duration_ms > MAX_AUDIO_MS:
        raise ScriptTooLong("audio_too_long")
    if duration_ms < MIN_AUDIO_MS:
        raise NoSpeech("audio_too_short")
    if rms_dbfs(data) < SILENCE_DBFS:
        raise NoSpeech("silent_audio")
    return AudioFile(path=path, sample_rate=rate, channels=channels, duration_ms=duration_ms)


def write_pcm16(path: Path, pcm16: bytes, sample_rate: int, channels: int = 1) -> None:
    """A plain 16-bit PCM wav (used by the tones engine and tests)."""
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm16)
