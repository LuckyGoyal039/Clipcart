"""The voice catalogue: engine-neutral slots (a contract with apps/web/src/lib/voices.ts VOICE_IDS).

Each TTS engine maps a slot to its own voice (Kokoro: realtalk/kokoro_modal.VOICE_TABLE and rm_app.KOKORO_VOICES;
SAPI: every female slot -> Zira, every male slot -> David; tones: a pitch per slot), so swapping the engine never
invalidates a stored videos.voice, and the web never needs to know the engine.

The first two are V4's (talking videos) and stay first. The others came with story scripts (kind "script"): a
voice per character, picked by gender (female / male; a neutral character alternates between the two pools), and
the narrator. `en_narrator` counts as male in GENDERS (the engines map it like a male voice) but the pickers label
it "Narrator" and never give it to a character by default.
"""

from __future__ import annotations

from typing import Final

VOICES: Final[tuple[str, ...]] = (
    "en_us_female", "en_us_male", "en_us_female_2", "en_us_female_3", "en_gb_female", "en_gb_female_2",
    "en_us_male_2", "en_us_male_3", "en_gb_male", "en_gb_male_2", "en_narrator",
)
DEFAULT_VOICE: Final[str] = "en_us_female"
NARRATOR_VOICE: Final[str] = "en_narrator"
LABELS: Final[dict[str, str]] = {
    "en_us_female": "Female", "en_us_male": "Male", "en_us_female_2": "Female 2", "en_us_female_3": "Female 3",
    "en_gb_female": "British female", "en_gb_female_2": "British female 2", "en_us_male_2": "Male 2",
    "en_us_male_3": "Male 3", "en_gb_male": "British male", "en_gb_male_2": "British male 2",
    "en_narrator": "Narrator",
}
GENDERS: Final[dict[str, str]] = {
    v: ("female" if "female" in v else "male") for v in VOICES
}
LANG: Final[str] = "en-US"
