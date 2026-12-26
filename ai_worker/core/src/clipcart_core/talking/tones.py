"""The `tones` TTS engine: a deterministic, speech-like tone burst per word. The test double for every
talking test and CI (no Windows voices, no model, no network). Choose it with CLIPCART_TTS_ENGINE=tones.

Rules that mirror a real voice closely enough for the worker's checks:
- only letters and digits make sound, so an emoji- or punctuation-only script gives a 0-frame wav (NoSpeech),
  as SAPI does;
- a digit takes 0.3 s (SAPI: 60 digits = 17.9 s), a letter 0.06 s, so 600 digits run past 180 s (ScriptTooLong);
- markup is just text: `<silence msec="60000"/>` is three short words, never a minute of silence.
"""

from __future__ import annotations

import math
import zlib
from pathlib import Path

from clipcart_core.talking import voices as V
from clipcart_core.talking.api import AudioFile, RunContext, TtsSettings, Voice, VoiceUnavailable
from clipcart_core.talking.wav import write_pcm16

SAMPLE_RATE = 22050
LETTER_S = 0.06
DIGIT_S = 0.30
WORD_GAP_S = 0.07
LINE_GAP_S = 0.25
AMPLITUDE = 0.3 * 32767
FADE_S = 0.01
# One pitch per catalogue slot, by gender: the first female / male slot keeps V4's pitch, every next one of the
# same gender is a little higher, so two characters of one gender still sound apart in a test video.
_BASE_HZ = {
    **{v: 220.0 + 10.0 * i for i, v in enumerate(s for s in V.VOICES if V.GENDERS[s] == "female")},
    **{v: 120.0 + 8.0 * i for i, v in enumerate(s for s in V.VOICES if V.GENDERS[s] == "male")},
}


def _units(word: str) -> float:
    secs = 0.0
    for ch in word:
        if ch.isdigit():
            secs += DIGIT_S
        elif ch.isalpha():
            secs += LETTER_S
    return secs


class TonesTts:
    name = "tones"
    version = "1"
    needs_gpu = False

    def check(self) -> None:
        return None

    def voices(self) -> tuple[Voice, ...]:
        return tuple(Voice(id=v, label=V.LABELS[v], lang=V.LANG, gender=V.GENDERS[v], native=f"tones-{V.GENDERS[v]}")
                     for v in V.VOICES)

    def speak(self, text: str, voice: str, settings: TtsSettings, out_path: Path, ctx: RunContext) -> AudioFile:
        import numpy as np

        if voice not in _BASE_HZ:
            raise VoiceUnavailable("voice_missing")
        ctx.on_progress("speaking", 0.0)
        rate = SAMPLE_RATE
        parts: list[np.ndarray] = []
        spoken = False
        for li, line in enumerate(text.split("\n")):
            if li and spoken:
                parts.append(np.zeros(int(LINE_GAP_S * rate)))
            for word in line.split():
                secs = _units(word)
                if secs <= 0:
                    continue
                hz = _BASE_HZ[voice] * (1.0 + (zlib.crc32(word.encode("utf-8")) % 7) / 10.0)
                n = int(secs * rate)
                t = np.arange(n) / rate
                burst = np.sin(2 * math.pi * hz * t) * (0.6 + 0.4 * np.sin(2 * math.pi * 3.0 * t))
                fade = min(n // 2, int(FADE_S * rate))
                if fade:
                    ramp = np.linspace(0.0, 1.0, fade)
                    burst[:fade] *= ramp
                    burst[-fade:] *= ramp[::-1]
                if spoken:
                    parts.append(np.zeros(int(WORD_GAP_S * rate)))
                parts.append(burst)
                spoken = True
        pcm = (np.concatenate(parts) * AMPLITUDE).astype("<i2").tobytes() if spoken else b""
        write_pcm16(out_path, pcm, rate)
        ctx.on_progress("speaking", 1.0)
        return AudioFile(path=out_path, sample_rate=rate, channels=1, duration_ms=len(pcm) // 2 * 1000 // rate)
