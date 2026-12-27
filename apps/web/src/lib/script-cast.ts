/**
 * Default cast of a parsed story: a gender and a voice per on-screen character (the user can change both).
 *
 * Gender: cue words in the character's description (whole word, any case; "a tall woman in red" -> female). More
 * female than male cues -> female, more male -> male, otherwise neutral. (Pronouns in action lines are not read.)
 * Voices: round-robin through the gender's pool in order of first appearance; a neutral character alternates between
 * the female and the male pool. The narrator's voice is never given to a character.
 */
import type { ParsedScript } from "@/lib/script-parse";
import type { ScriptGender } from "@/lib/script-schemas";
import { NARRATOR_VOICE, VOICES, type VoiceId } from "@/lib/voices";

const FEMALE = [
  "woman", "women", "girl", "lady", "she", "her", "mother", "mom", "mum", "daughter", "sister", "wife", "queen", "princess",
  "aunt", "grandma", "mrs", "ms", "miss", "female", "actress", "bride", "girlfriend",
];
const MALE = [
  "man", "men", "boy", "guy", "gentleman", "he", "him", "his", "father", "dad", "son", "brother", "husband", "king",
  "prince", "uncle", "grandpa", "mr", "sir", "male", "actor", "groom", "boyfriend",
];
const count = (words: string[], cues: string[]) => words.filter((w) => cues.includes(w)).length;

/** The gender a description suggests ("neutral" when it says nothing or both equally). */
export function genderOf(description: string): ScriptGender {
  const words = description.toLowerCase().match(/[\p{L}]+/gu) ?? [];
  const f = count(words, FEMALE);
  const m = count(words, MALE);
  return f > m ? "female" : m > f ? "male" : "neutral";
}

/** A gender's voice pool, in round-robin order (never the narrator's voice, never `exclude`). */
export function voicesFor(gender: "female" | "male", exclude: VoiceId | null = null): VoiceId[] {
  return VOICES.filter((v) => v.gender === gender && v.id !== NARRATOR_VOICE && v.id !== exclude).map((v) => v.id);
}

export type CastDefault = { key: string; name: string; description: string; gender: ScriptGender; voice: VoiceId };

/** The default cast of the on-screen characters, in cast order. `narratorVoice` is kept off every character. */
export function assignCast(parsed: Pick<ParsedScript, "characters">, narratorVoice: VoiceId | null = NARRATOR_VOICE): CastDefault[] {
  const pools = { female: voicesFor("female", narratorVoice), male: voicesFor("male", narratorVoice) };
  const next = { female: 0, male: 0 };
  let neutral = 0;
  return parsed.characters
    .filter((c) => c.index !== null)
    .sort((a, b) => a.index! - b.index!)
    .map((c) => {
      const gender = genderOf(c.description);
      const pool: "female" | "male" = gender === "neutral" ? (neutral++ % 2 === 0 ? "female" : "male") : gender;
      const voices = pools[pool];
      const voice = voices[next[pool]++ % voices.length];
      return { key: c.key, name: c.name, description: c.description, gender, voice };
    });
}
