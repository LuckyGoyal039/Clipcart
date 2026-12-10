"""The voice catalogue: engine-neutral slots (a contract with apps/web/src/lib/voices.ts VOICE_IDS).

Each TTS engine maps a slot to its own voice (SAPI: female -> Zira, male -> David; tones: two pitches), so
swapping the engine never invalidates a stored videos.voice, and the web never needs to know the engine.
"""

from __future__ import annotations

from typing import Final

VOICES: Final[tuple[str, ...]] = ("en_us_female", "en_us_male")
DEFAULT_VOICE: Final[str] = "en_us_female"
LABELS: Final[dict[str, str]] = {"en_us_female": "Female", "en_us_male": "Male"}
GENDERS: Final[dict[str, str]] = {"en_us_female": "female", "en_us_male": "male"}
LANG: Final[str] = "en-US"
