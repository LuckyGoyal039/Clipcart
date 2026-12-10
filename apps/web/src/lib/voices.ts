/**
 * The voice catalogue for talking videos (V4): engine-neutral slots, a contract with Python
 * clipcart_core.talking.voices.VOICES (contract-tested). Each TTS engine maps a slot to its own voice (the
 * Windows placeholder: Female -> Zira, Male -> David), so swapping the engine never invalidates a stored video.
 * No preview samples yet: those come with the Kokoro voice.
 */
export const VOICES = [
  { id: "en_us_female", label: "Female", description: "US English" },
  { id: "en_us_male", label: "Male", description: "US English" },
] as const;

export type VoiceId = (typeof VOICES)[number]["id"];
export const VOICE_IDS = VOICES.map((v) => v.id) as [VoiceId, ...VoiceId[]];
export const DEFAULT_VOICE: VoiceId = "en_us_female";

export const voiceLabel = (id: string): string => VOICES.find((v) => v.id === id)?.label ?? id;
