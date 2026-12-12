/**
 * "Create an ad": a short script in which the user's character presents a product. Pure and deterministic: no LLM,
 * no randomness. Each tone has three templates; the product name's stable hash picks one, so the same inputs always
 * give the same words.
 *
 * Every field is cleaned first (the talking script rules in talking-schemas.ts): control characters, lone
 * surrogates and text-direction controls are removed, letters and digits outside the Latin range are dropped
 * (the voices speak English only), runs of whitespace become one space, and each field is clipped to its limit.
 * So the script always passes scriptProblem and stays far below SCRIPT_MAX. The form also flags a field the user
 * must fix (adFieldProblem), so nothing typed disappears silently.
 */
import { SCRIPT_MAX, SCRIPT_MESSAGES, scriptLength, scriptProblem } from "@/lib/talking-schemas";

export const AD_TONES = ["friendly", "professional", "excited"] as const;
export type AdTone = (typeof AD_TONES)[number];

export const AD_LIMITS = { product: 60, point: 80, cta: 60, minPoints: 2, maxPoints: 3 } as const;
export const DEFAULT_CTA = "Try it today";

export type AdInput = { product: string; points: string[]; cta?: string; tone: AdTone };

// The same character classes as talking-schemas.ts (scriptProblem); the unit tests run every result through it.
const CONTROL = /[\u0000-\u001F\u007F-\u009F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const BIDI = /[‪-‮⁦-⁩]/g;
const WORD = /[\p{L}\p{N}]/u;
const latin = (ch: string) => {
  const cp = ch.codePointAt(0)!;
  return cp <= 0x024f || (cp >= 0x1e00 && cp <= 0x1eff);
};

/** One field, made safe to speak: no controls, Latin letters only, single spaces, at most `max` code points. */
export function cleanAdText(s: string, max: number): string {
  const kept = [...s.replace(CONTROL, " ").replace(BIDI, "")].filter((ch) => !WORD.test(ch) || latin(ch)).join("");
  const one = kept.replace(/\s+/g, " ").trim();
  return [...one].slice(0, max).join("").trim();
}

/** A stable 32-bit FNV-1a hash of the product name (case-insensitive), over code points. */
export function productHash(product: string): number {
  let h = 0x811c9dc5;
  for (const ch of product.toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Ends a fragment with `end`, replacing whatever sentence punctuation it already had. */
const sentence = (s: string, end: "." | "!") => {
  const bare = s.replace(/[\s.!?,;:]+$/u, "");
  return bare ? `${bare.charAt(0).match(/[a-z]/) ? bare.charAt(0).toUpperCase() + bare.slice(1) : bare}${end}` : "";
};

type Parts = { product: string; points: string; cta: string };
type Template = (p: Parts) => string;

/** Three templates per tone. The order is part of the contract (the hash picks by index): append, never reorder. */
export const AD_TEMPLATES: Record<AdTone, readonly Template[]> = {
  friendly: [
    (p) => `Hi there! Let me tell you about ${p.product}. ${p.points} ${p.cta}`,
    (p) => `Hey! I found something you might like: ${p.product}. ${p.points} ${p.cta}`,
    (p) => `Hello! Can I share a little favourite of mine? It is ${p.product}. ${p.points} ${p.cta}`,
  ],
  professional: [
    (p) => `Introducing ${p.product}. ${p.points} ${p.cta}`,
    (p) => `Looking for something that simply works? Meet ${p.product}. ${p.points} ${p.cta}`,
    (p) => `Here is why people choose ${p.product}. ${p.points} ${p.cta}`,
  ],
  excited: [
    (p) => `Wow, you have to see this! ${p.product} is here! ${p.points} ${p.cta}`,
    (p) => `Big news, everyone! Say hello to ${p.product}! ${p.points} ${p.cta}`,
    (p) => `Get ready, because ${p.product} changes everything! ${p.points} ${p.cta}`,
  ],
};

const END: Record<AdTone, "." | "!"> = { friendly: "!", professional: ".", excited: "!" };
const POINT_END: Record<AdTone, "." | "!"> = { friendly: ".", professional: ".", excited: "!" };

/** The ad script for these inputs: always valid for the talking API, and the same every time. */
export function buildAdScript({ product, points, cta, tone }: AdInput): string {
  const name = cleanAdText(product, AD_LIMITS.product).replace(/[\s.!?,;:]+$/u, "") || "this";
  const lines = points
    .map((s) => sentence(cleanAdText(s, AD_LIMITS.point), POINT_END[tone]))
    .filter(Boolean)
    .slice(0, AD_LIMITS.maxPoints);
  const close = sentence(cleanAdText(cta ?? "", AD_LIMITS.cta) || DEFAULT_CTA, END[tone]);
  const list = AD_TEMPLATES[tone];
  const script = list[productHash(name) % list.length]({ product: name, points: lines.join(" "), cta: close })
    .replace(/\s+/g, " ")
    .trim();
  // Unreachable with the limits above (the longest ad is about 450 characters), kept as the rule's last guard.
  return scriptLength(script) > SCRIPT_MAX ? [...script].slice(0, SCRIPT_MAX).join("").trim() : script;
}

/**
 * What is wrong with one ad field, or null. Required fields must have a word; every field must fit its limit and
 * follow the script rules (English letters only, no control or direction characters).
 */
export function adFieldProblem(value: string, max: number, required: boolean): string | null {
  if (scriptLength(value) > max) return `Up to ${max} characters`;
  if (value.trim() === "") return required ? "Required" : null;
  const p = scriptProblem(value);
  return p && p !== "length" ? SCRIPT_MESSAGES[p] : null;
}
