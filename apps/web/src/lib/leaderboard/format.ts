/**
 * Pure formatting for the leaderboard (unit-tested in format.test.ts). Every function takes null
 * and returns an em dash, so a missing number never prints "NaN" or "null".
 */
export type Ci = readonly [number, number] | null;

export const DASH = "—";
const ok = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

/** 0.9375 → "94%". */
export function pct(v: number | null | undefined, digits = 0): string {
  return ok(v) && ok(v * 100) ? `${(v * 100).toFixed(digits)}%` : DASH;
}

/** [0.8125, 1] → "81–100%". */
export function pctRange(ci: Ci | undefined, digits = 0): string {
  return ci && ok(ci[0] * 100) && ok(ci[1] * 100) ? `${(ci[0] * 100).toFixed(digits)}–${(ci[1] * 100).toFixed(digits)}%` : DASH;
}

/** 0.51612 → "0.52". */
export function fixed(v: number | null | undefined, digits = 2): string {
  return ok(v) ? v.toFixed(digits) : DASH;
}

/** [0.458, 0.578] → "0.46–0.58" (a minus sign, not a hyphen, for negatives). */
export function range(ci: Ci | undefined, digits = 2): string {
  if (!ci || !ok(ci[0]) || !ok(ci[1])) return DASH;
  return `${minus(ci[0].toFixed(digits))}–${minus(ci[1].toFixed(digits))}`;
}

const minus = (s: string) => s.replace(/^-/, "−");

/** Signed number: 0.41 → "+0.41", -3.06 → "−3.06". */
export function signed(v: number | null | undefined, digits = 2): string {
  if (!ok(v)) return DASH;
  const s = Math.abs(v).toFixed(digits);
  if (Number(s) === 0) return s;
  return `${v > 0 ? "+" : "−"}${s}`;
}

/** A difference of two rates in percentage points: 0.9375 → "+94 pts". */
export function signedPts(v: number | null | undefined, digits = 0): string {
  return ok(v) && ok(v * 100) ? `${signed(v * 100, digits)} pts` : DASH;
}

/** Signed CI of a rate difference in points: [0.81, 1] → "+81 to +100". */
export function ptsRange(ci: Ci | undefined, digits = 0): string {
  return ci ? `${signed(ci[0] * 100, digits)} to ${signed(ci[1] * 100, digits)}` : DASH;
}

/** Signed CI: [-3.97, -2.22] → "−3.97 to −2.22". */
export function signedRange(ci: Ci | undefined, digits = 2): string {
  return ci ? `${signed(ci[0], digits)} to ${signed(ci[1], digits)}` : DASH;
}

/** 45.29 → "45.3 s". */
export function seconds(v: number | null | undefined): string {
  if (!ok(v)) return DASH;
  return v >= 100 ? `${Math.round(v)} s` : `${v.toFixed(1)} s`;
}

/** Dollars per image: 0 → "$0", 0.0123 → "$0.012". */
export function usd(v: number | null | undefined): string {
  if (!ok(v)) return DASH;
  if (v === 0) return "$0";
  return v < 0.01 ? `$${v.toFixed(4)}` : v < 1 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`;
}

/** True when the images ran on the owner's laptop GPU (the bench writes "local_gpu (…)"). */
export const isLocalGpu = (costBasis: string) => costBasis.startsWith("local_gpu");

/** 1234 → "1,234" (fixed locale so server and client render the same text). */
export function int(v: number | null | undefined): string {
  return ok(v) ? Math.round(v).toLocaleString("en-US") : DASH;
}

/** First 7 characters of a git sha. */
export const shortSha = (sha: string) => (/^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 7) : sha.slice(0, 12));

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** ISO date → "8 Dec 2026" (UTC, so the server and every browser print the same day). */
export function date(iso: string | null | undefined): string {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return DASH;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** Plain-words value with its interval for screen readers: "94%, 95% interval 81 to 100%". */
export function spokenPct(v: number | null | undefined, ci: Ci | undefined): string {
  if (!ok(v)) return "no value";
  return ci ? `${pct(v)}, 95% interval ${(ci[0] * 100).toFixed(0)} to ${pct(ci[1])}` : pct(v);
}

export function spokenFixed(v: number | null | undefined, ci: Ci | undefined, digits = 2): string {
  if (!ok(v)) return "no value";
  return ci ? `${fixed(v, digits)}, 95% interval ${fixed(ci[0], digits)} to ${fixed(ci[1], digits)}` : fixed(v, digits);
}

// ------------------------------------------------------------------ labels

const METHOD_LABELS: Record<string, string> = {
  instantid: "InstantID",
  prompt_only: "Prompt only",
  lora: "LoRA",
  reference: "Reference photo",
};

/** "instantid" → "InstantID"; unknown keys are title-cased ("pulid_v2" → "Pulid v2"). */
export function methodLabel(key: string): string {
  return METHOD_LABELS[key] ?? titleCase(key);
}

const CATEGORY_LABELS: Record<string, string> = {
  closeup: "Close-up",
  upper_body: "Upper body",
  full_body: "Full body",
  profile: "Profile",
  expression: "Expression",
  style: "Style",
  lighting: "Lighting",
  accessories: "Accessories",
};

export function categoryLabel(key: string): string {
  return CATEGORY_LABELS[key] ?? titleCase(key);
}

/** The bench's category order (prompts/v1.json); unknown categories go last, alphabetically. */
export const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS);

function titleCase(key: string): string {
  const s = key.replace(/[_-]+/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : key;
}

/** Chart colour slot (1..8 → var(--chart-N)) per method; stable across runs. */
export type ChartSlot = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
const FIXED_SLOTS: Record<string, ChartSlot> = { instantid: 1, prompt_only: 2, lora: 3 };

export function methodSlot(key: string, all: readonly string[]): ChartSlot {
  if (FIXED_SLOTS[key]) return FIXED_SLOTS[key];
  const others = all.filter((k) => !FIXED_SLOTS[k]).sort();
  return (4 + (Math.max(0, others.indexOf(key)) % 5)) as ChartSlot;
}
