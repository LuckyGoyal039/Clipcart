/**
 * Talking videos (V4): script rules and the create body, shared by the form and the API.
 *
 * `scriptProblem` is a line-for-line twin of Python clipcart_core.talking.script.script_problem (the worker
 * re-checks every script). Both run over one corpus, src/lib/__fixtures__/script-cases.json, in vitest and
 * pytest, so the two cannot drift. Checks in order; the first that fails is the problem:
 *   length      1..2500 code points (JS [...s].length == Python len == Postgres char_length)
 *   control     a C0 control other than \n and \t, or a lone surrogate (the V2 text() rule)
 *   blank       whitespace only
 *   control     DEL or a C1 control
 *   bidi        bidi embedding, override or isolate controls (display spoofing; real RTL text needs none)
 *   no_word     no letter or digit at all (emoji-only, punctuation-only)
 *   not_english a letter or digit outside the Latin range: the placeholder voices speak English only
 * Markup is NOT stripped: <, > and & are data; the voice engines never read markup.
 */
import { z } from "zod";
import { MAX_SEED, int } from "@/lib/schemas";
import { VIDEO_ASPECTS, videoSourceSchema } from "@/lib/video-schemas";
import { VOICE_IDS } from "@/lib/voices";

// The script is stored in videos.prompt: its CHECK allows 2500 for a talking row (an animate prompt stays VIDEO_PROMPT_MAX).
export const SCRIPT_MAX = 2500; // about 3 minutes of speech at CHARS_PER_SECOND
export const MAX_AUDIO_S = 180;
export const CHARS_PER_SECOND = 14;

/** videos.stage values of a talking video, in order (Python clipcart_core.talking.api.STAGES). */
export const TALKING_STAGES = ["queued", "preparing", "speaking", "loading_model", "rendering", "uploading", "done"] as const;

export const SCRIPT_MESSAGES = {
  length: `Must be 1-${SCRIPT_MAX} characters`,
  control: "Must not contain control characters (other than newline and tab) or lone surrogates",
  blank: "Must not be empty or whitespace only",
  bidi: "Must not contain text direction controls",
  no_word: "The script needs at least one word.",
  not_english: "English only for now with this voice",
} as const;
export type ScriptProblem = keyof typeof SCRIPT_MESSAGES;

const C0_OR_LONE_SURROGATE = /[\u0000-\u0008\u000B-\u001F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const C1 = /[\u007F-\u009F]/;
const BIDI = /[‪-‮⁦-⁩]/;
const WORD = /[\p{L}\p{N}]/u;

/** Length in code points. */
export const scriptLength = (s: string) => [...s].length;

const latin = (ch: string) => {
  const cp = ch.codePointAt(0)!;
  return cp <= 0x024f || (cp >= 0x1e00 && cp <= 0x1eff);
};

/** The first rule the script breaks, or null when it is valid. */
export function scriptProblem(s: unknown): ScriptProblem | null {
  if (typeof s !== "string") return "length";
  const n = scriptLength(s);
  if (n < 1 || n > SCRIPT_MAX) return "length";
  if (C0_OR_LONE_SURROGATE.test(s)) return "control";
  if (s.trim().length === 0) return "blank";
  if (C1.test(s)) return "control";
  if (BIDI.test(s)) return "bidi";
  const chars = [...s];
  if (!chars.some((ch) => WORD.test(ch))) return "no_word";
  if (chars.some((ch) => WORD.test(ch) && !latin(ch))) return "not_english";
  return null;
}

export const scriptSchema = z.string({ error: "Must be a string" }).superRefine((s, ctx) => {
  const p = scriptProblem(s);
  if (p) ctx.addIssue({ code: "custom", message: SCRIPT_MESSAGES[p] });
});

export const createTalkingSchema = z.strictObject({
  source: videoSourceSchema,
  script: scriptSchema,
  voice: z.enum(VOICE_IDS, { error: `Must be one of ${VOICE_IDS.join(", ")}` }),
  aspect: z.enum(VIDEO_ASPECTS, { error: `Must be one of ${VIDEO_ASPECTS.join(", ")}` }).default("source"),
  seed: int(0, MAX_SEED).nullish(),
});
export type CreateTalkingInput = z.input<typeof createTalkingSchema>;
export type CreateTalkingBody = z.output<typeof createTalkingSchema>;

/** Seconds of speech a script will roughly take (code points / 14, 1..180). Digits take much longer. */
export const estimateSpeechSeconds = (script: string) =>
  Math.min(MAX_AUDIO_S, Math.max(1, Math.ceil(scriptLength(script) / CHARS_PER_SECOND)));
