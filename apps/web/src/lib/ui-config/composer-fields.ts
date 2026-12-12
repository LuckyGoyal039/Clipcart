import type { FieldConfig } from "@/components/ds/form-fields/form-fields";
import type { FaceMethod } from "@/lib/api-types";
import { LIMITS, MAX_SEED, SIZES } from "@/lib/schemas";

/** "Layout": the image shapes the composer offers (width x height). Labels are e2e contracts (the Layout select). */
export const LAYOUT_PRESETS: { label: string; w: number; h: number }[] = [
  { label: "Square", w: 1024, h: 1024 },
  { label: "Portrait", w: 896, h: 1152 },
  { label: "Landscape", w: 1152, h: 896 },
  { label: "Tall", w: 768, h: 1216 },
  { label: "Wide", w: 1216, h: 768 },
];

/** "How many": images per generation (test ids num-images-N). A reused draft with another count also shows it. */
export const COUNT_CHOICES: number[] = [1, 2, 4];

/** Who is in the image: nobody (plain text-to-image), one photo (a quick character made behind the scenes), or a saved character. */
export type Subject = "character" | "nobody" | "photo";

/** The "Who's in it?" picker's fixed choices (saved characters follow as chips, test id character-chip). */
// "Nobody" (plain text-to-image) is no longer offered in the UI: every image has a person in it. The API still
// accepts a generation without a character (prompt_only), so old links and scripts keep working.
export const WHO_CHOICES: { value: Exclude<Subject, "character">; label: string; testId: string }[] = [
  { value: "photo", label: "One photo", testId: "who-photo" },
];

/** The draft's method: `auto` picks for the person (autoFaceMethod); the rest are the Advanced override. */
export type MethodChoice = FaceMethod | "auto";

/** Advanced > Method (test ids method-<id>). LoRA ones show only while the character has a ready LoRA. */
export const METHOD_CHOICES: { id: MethodChoice; label: string; note: string; lora?: boolean }[] = [
  { id: "auto", label: "Auto", note: "best for this person" },
  { id: "instantid", label: "InstantID", note: "locks the face" },
  { id: "prompt_only", label: "Prompt only", note: "no face lock, a baseline to compare" },
  { id: "lora", label: "LoRA", note: "the trained LoRA alone", lora: true },
  { id: "lora_instantid", label: "LoRA + InstantID", note: "trained LoRA and face lock", lora: true },
];

export const isLoraMethod = (m: string) => m === "lora" || m === "lora_instantid";

/**
 * The method a generation is sent with. Nobody: prompt_only (no face to lock). Auto: LoRA + InstantID when the
 * character has a ready LoRA, else InstantID. A LoRA override without a ready LoRA falls back to InstantID.
 */
export function effectiveFaceMethod(subject: Subject, choice: MethodChoice, loraReady: boolean): FaceMethod {
  if (subject === "nobody") return "prompt_only";
  if (choice === "auto") return loraReady ? "lora_instantid" : "instantid";
  if (isLoraMethod(choice) && !loraReady) return "instantid";
  return choice;
}

/** The composer's advanced settings as flat form values (composer.tsx maps them to and from the draft). */
export type AdvancedValues = {
  negativePrompt: string;
  steps: number;
  guidance: number;
  identity: number;
  loraStrength: number;
  width: string;
  height: string;
  seed: string;
  /** Not rendered: the seed check and the identity / LoRA sliders read them. */
  numImages: number;
  promptOnly: boolean;
  /** faceMethod 'lora' (the LoRA alone): the InstantID identity slider is not rendered at all. */
  identityHidden: boolean;
  /** A LoRA method is picked and the character has a ready LoRA: only then the LoRA strength slider shows. */
  loraUsable: boolean;
};

const SIZE_OPTIONS = SIZES.map((s) => ({ value: String(s), label: String(s) }));

/** Image i uses seed + i, so the whole span must fit under MAX_SEED. */
export function seedInvalid(seed: string, numImages: number): boolean {
  if (seed.trim() === "") return false;
  const n = Number(seed);
  return !Number.isInteger(n) || n < 0 || n > MAX_SEED - (numImages - 1);
}

/**
 * Advanced settings. Ids and test ids are e2e contracts: `#steps`, `#identity` (a native range,
 * disabled for prompt-only, not rendered for the LoRA-alone method), `#lora-strength` / `lora-strength`
 * (only while a LoRA is usable), Width / Height (native selects found by label) and `seed-input`
 * (gets `border-bad` when invalid). The seed's dice button is added by the composer (`trailing`).
 */
export const ADVANCED_FIELDS: FieldConfig<AdvancedValues>[] = [
  {
    name: "negativePrompt",
    kind: "textarea",
    label: "Negative prompt",
    rows: 2,
    maxLength: LIMITS.negativePrompt.max,
    placeholder: "blurry, extra fingers, watermark",
    testId: "negative-prompt-input",
    className: "sm:col-span-2",
  },
  {
    name: "steps",
    kind: "range",
    label: "Steps",
    id: "steps",
    min: LIMITS.steps.min,
    max: LIMITS.steps.max,
    step: 1,
    hint: "More steps = more detail, slower. 25-35 is a good range.",
  },
  {
    name: "guidance",
    kind: "range",
    label: "Guidance",
    id: "guidance",
    min: LIMITS.guidanceScale.min,
    max: LIMITS.guidanceScale.max,
    step: 0.5,
    format: (v) => v.toFixed(1),
    hint: "How strictly to follow the prompt. Around 5 works well with InstantID.",
  },
  {
    name: "identity",
    kind: "range",
    label: "Identity strength",
    id: "identity",
    min: LIMITS.identityStrength.min,
    max: LIMITS.identityStrength.max,
    step: 0.05,
    format: (v) => v.toFixed(2),
    visibleWhen: (v) => !v.identityHidden,
    disabledWhen: (v) => v.promptOnly,
    hint: "How hard InstantID pushes the reference face. Higher = closer face, less freedom.",
  },
  {
    name: "loraStrength",
    kind: "range",
    label: "LoRA strength",
    id: "lora-strength",
    testId: "lora-strength",
    min: LIMITS.loraStrength.min,
    max: LIMITS.loraStrength.max,
    step: 0.05,
    format: (v) => v.toFixed(2),
    visibleWhen: (v) => v.loraUsable,
    hint: "How strongly the trained LoRA shapes the person. 0.8-1.0 is a good range.",
  },
  {
    name: "seed",
    kind: "text",
    label: "Seed",
    id: "seed",
    inputMode: "numeric",
    placeholder: "random",
    testId: "seed-input",
    controlClassName: "font-mono",
    invalid: (v) => (seedInvalid(v.seed, v.numImages) ? v.numImages > 1 ? "Too large for this many images (image n uses seed + n)." : "Too large." : false),
  },
  { name: "width", kind: "select", label: "Width", id: "width", options: SIZE_OPTIONS },
  { name: "height", kind: "select", label: "Height", id: "height", options: SIZE_OPTIONS },
];

/** The identity hint changes for prompt-only ("Only used by InstantID" is an e2e contract). */
export function advancedFields(promptOnly: boolean): FieldConfig<AdvancedValues>[] {
  return ADVANCED_FIELDS.map((f) => (f.name === "identity" && promptOnly ? { ...f, hint: "Only used by InstantID" } : f));
}
