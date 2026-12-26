/**
 * The voice catalogue (V4 talking videos; widened for story scripts): engine-neutral slots, a contract with Python
 * clipcart_core.talking.voices.VOICES (contract-tested, same ids in the same order). Each TTS engine maps a slot to
 * its own voice (Kokoro: the comment after each id; the Windows placeholder: every female slot -> Zira, every male
 * slot -> David), so swapping the engine never invalidates a stored video. The first two are V4's and stay first.
 * `gender` picks a character's default voice in a story script (lib/script-cast.ts); the narrator counts as male
 * there but pickers label it "Narrator" and never give it to a character by default.
 */
export const VOICES = [
  { id: "en_us_female", label: "Female", description: "US English", gender: "female" }, // af_heart
  { id: "en_us_male", label: "Male", description: "US English", gender: "male" }, // am_michael
  { id: "en_us_female_2", label: "Female 2", description: "US English", gender: "female" }, // af_bella
  { id: "en_us_female_3", label: "Female 3", description: "US English", gender: "female" }, // af_nicole
  { id: "en_gb_female", label: "British female", description: "British English", gender: "female" }, // bf_emma
  { id: "en_gb_female_2", label: "British female 2", description: "British English", gender: "female" }, // bf_isabella
  { id: "en_us_male_2", label: "Male 2", description: "US English", gender: "male" }, // am_adam
  { id: "en_us_male_3", label: "Male 3", description: "US English", gender: "male" }, // am_eric
  { id: "en_gb_male", label: "British male", description: "British English", gender: "male" }, // bm_george
  { id: "en_gb_male_2", label: "British male 2", description: "British English", gender: "male" }, // bm_lewis
  { id: "en_narrator", label: "Narrator", description: "British English", gender: "male" }, // bm_fable
] as const;

export type VoiceId = (typeof VOICES)[number]["id"];
export const VOICE_IDS = VOICES.map((v) => v.id) as [VoiceId, ...VoiceId[]];
export const DEFAULT_VOICE: VoiceId = "en_us_female";
/** The story script narrator's default voice; never given to a character by default. */
export const NARRATOR_VOICE: VoiceId = "en_narrator";

export const voiceLabel = (id: string): string => VOICES.find((v) => v.id === id)?.label ?? id;
/** "female" | "male" of a voice id, or null for an unknown id. */
export const voiceGender = (id: string): "female" | "male" | null => VOICES.find((v) => v.id === id)?.gender ?? null;
