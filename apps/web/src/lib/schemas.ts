/**
 * Zod schemas shared by the UI and the API. Limits mirror docs/api/openapi.yaml and
 * ai_worker/core/src/clipcart_core/request.py (the worker validates the same request again).
 */
import { z } from "zod";

export const SIZES = [768, 832, 896, 1024, 1152, 1216] as const;
export const CONSENT_VERSION = "2026-12-v1";
export const MAX_PHOTO_BYTES = 5_242_880;
export const MAX_PHOTOS_PER_CHARACTER = 20;
export const PHOTO_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
/** Seeds the browser can represent exactly. The contract allows int64, but JSON numbers in JS stop at 2^53. */
export const MAX_SEED = Number.MAX_SAFE_INTEGER;
/** Face methods the app offers now (to switch one off in the web, delete it here). */
export const FACE_METHODS_AVAILABLE = ["instantid", "prompt_only"] as const;
export type AvailableFaceMethod = (typeof FACE_METHODS_AVAILABLE)[number];
export const MAX_IMAGES = 4;

export const LIMITS = {
  prompt: { min: 1, max: 1000 },
  negativePrompt: { max: 500 },
  steps: { min: 1, max: 50, default: 30 },
  guidanceScale: { min: 1, max: 15, default: 5 },
  identityStrength: { min: 0, max: 1.5, default: 0.8 },
  loraStrength: { min: 0, max: 1.5, default: 0.9 },
  size: { default: 1024 },
} as const;

// Control characters other than \n and \t, or lone surrogates (same rule as the Python worker).
const BAD_CHARS = /[\u0000-\u0008\u000B-\u001F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Length in code points (matches Python len and Postgres char_length). */
const cpLen = (s: string) => [...s].length;

/** No control character (other than \n and \t) and no lone surrogate: the API's character rule. */
export const textCharsOk = (s: string) => !BAD_CHARS.test(s);

/** Blank as the Python worker's str.strip() sees it: String.trim() whitespace plus U+0085 (NEXT LINE), which
 * Python strips and String.trim() keeps. (U+001C..U+001F, also Python whitespace, are refused by BAD_CHARS.) */
export const isBlankText = (s: string) => s.replace(/\u0085/g, "").trim() === "";

export const text = (max: number, min: number, allowBlank: boolean) =>
  z
    .string({ error: "Must be a string" })
    .refine((s) => cpLen(s) >= min && cpLen(s) <= max, {
      message: min > 0 ? `Must be ${min}-${max} characters` : `Must be at most ${max} characters`,
    })
    .refine(textCharsOk, {
      message: "Must not contain control characters (other than newline and tab) or lone surrogates",
    })
    .refine((s) => allowBlank || !isBlankText(s), { message: "Must not be empty or whitespace only" });

const num = (min: number, max: number) =>
  z
    .number({ error: "Must be a number" })
    .refine((v) => Number.isFinite(v) && v >= min && v <= max, { message: `Must be between ${min} and ${max}` });

export const int = (min: number, max: number) =>
  z
    .number({ error: "Must be an integer" })
    .refine((v) => Number.isInteger(v), { message: "Must be an integer" })
    .refine((v) => v >= min && v <= max, { message: `Must be between ${min} and ${max}` });

const size = z
  .number({ error: "Must be an integer" })
  .refine((v) => (SIZES as readonly number[]).includes(v), { message: `Must be one of ${SIZES.join(", ")}` });

export const generationSettingsSchema = z.strictObject({
  steps: int(LIMITS.steps.min, LIMITS.steps.max).default(LIMITS.steps.default),
  guidanceScale: num(LIMITS.guidanceScale.min, LIMITS.guidanceScale.max).default(LIMITS.guidanceScale.default),
  width: size.default(LIMITS.size.default),
  height: size.default(LIMITS.size.default),
  identityStrength: num(LIMITS.identityStrength.min, LIMITS.identityStrength.max).default(
    LIMITS.identityStrength.default,
  ),
  loraStrength: num(LIMITS.loraStrength.min, LIMITS.loraStrength.max).default(LIMITS.loraStrength.default),
});

/** The face methods LoRA adds when it is switched on (LORA_ENABLED). */
export const LORA_FACE_METHODS = ["lora", "lora_instantid"] as const;

const buildGenerationSchema = (available: readonly string[]) =>
  z
  .strictObject({
    // Omitted (or null) = plain text-to-image: no character, no reference photo, no face score.
    characterId: z.uuid({ error: "Must be a UUID" }).nullish(),
    baseModel: z.literal("sdxl", { error: "Only sdxl is available" }).default("sdxl"),
    // Default: instantid with a character, prompt_only without one (set in the transform below).
    faceMethod: z
      .enum(["prompt_only", "instantid", "lora", "lora_instantid"], { error: "Unknown face method" })
      .refine((v) => available.includes(v), {
        message: `Only ${available.join(" and ")} are available right now`,
      })
      .optional(),
    prompt: text(LIMITS.prompt.max, LIMITS.prompt.min, false),
    negativePrompt: text(LIMITS.negativePrompt.max, 0, true).nullish(),
    numImages: int(1, MAX_IMAGES).default(1),
    seed: int(0, MAX_SEED).nullish(),
    settings: generationSettingsSchema.default(generationSettingsSchema.parse({})),
  })
  .superRefine((v, ctx) => {
    // Image i uses seed + i, so the whole span must stay exact in a JS number.
    const n = v.numImages;
    const seedOk = typeof v.seed === "number" && Number.isInteger(v.seed) && v.seed >= 0 && v.seed <= MAX_SEED;
    const nOk = typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_IMAGES;
    if (seedOk && nOk && (v.seed as number) > MAX_SEED - (n - 1)) {
      ctx.addIssue({
        code: "custom",
        path: ["seed"],
        message: `Must be at most ${MAX_SEED - n + 1} when numImages is ${n}`,
      });
    }
    // Every method but prompt_only copies a face from the character's photos.
    // (Only for a method that is otherwise valid, so one bad faceMethod gives one error.)
    const m = v.faceMethod;
    if (!v.characterId && typeof m === "string" && m !== "prompt_only" && available.includes(m)) {
      ctx.addIssue({
        code: "custom",
        path: ["faceMethod"],
        message: "Needs a character. Without one, only prompt_only is available.",
      });
    }
  })
  .transform((v) => ({
    ...v,
    characterId: v.characterId ?? null,
    faceMethod: v.faceMethod ?? (v.characterId ? ("instantid" as const) : ("prompt_only" as const)),
  }));

/** LoRA switched off (the default): lora methods are 422, with today's message and path. */
export const createGenerationSchema = buildGenerationSchema(FACE_METHODS_AVAILABLE);
/** LoRA switched on: the lora methods pass validation (the route then checks for a ready LoRA). */
export const createGenerationSchemaWithLora = buildGenerationSchema([...FACE_METHODS_AVAILABLE, ...LORA_FACE_METHODS]);
export type CreateGenerationInput = z.input<typeof createGenerationSchema>;

export const createLoraSchema = z.strictObject({
  baseModel: z.literal("sdxl", { error: "Only sdxl is available" }),
  preset: z.enum(["quick", "standard"], { error: "Must be quick or standard" }).default("standard"),
});

export const createCharacterSchema = z.strictObject({
  name: z
    .string({ error: "Must be a string" })
    .transform((s) => s.trim())
    .refine((s) => cpLen(s) >= 1 && cpLen(s) <= 60, { message: "Must be 1-60 characters" })
    .refine((s) => !BAD_CHARS.test(s), { message: "Must not contain control characters" }),
  consent: z.strictObject({
    accepted: z.literal(true, { error: "You must accept the consent statement" }),
    version: z.string().min(1).max(40),
  }),
});

export const createUploadsSchema = z.strictObject({
  files: z
    .array(
      z.strictObject({
        fileName: z.string().min(1).max(200),
        contentType: z.enum(PHOTO_CONTENT_TYPES, { error: "Must be image/jpeg, image/png or image/webp" }),
        sizeBytes: int(1, MAX_PHOTO_BYTES),
      }),
    )
    .min(1, { error: "Add at least 1 file" })
    .max(MAX_PHOTOS_PER_CHARACTER, { error: `At most ${MAX_PHOTOS_PER_CHARACTER} files` }),
});

// ---------------------------------------------------------------- Face match game
const faceMatchFile = z.strictObject({
  contentType: z.enum(PHOTO_CONTENT_TYPES, { error: "Must be image/jpeg, image/png or image/webp" }),
  sizeBytes: int(1, MAX_PHOTO_BYTES),
});

/** POST /face-compares/uploads: the two photos to upload (A and B). */
export const createFaceCompareUploadsSchema = z.strictObject({ a: faceMatchFile, b: faceMatchFile });

/** POST /face-compares: the keys the uploads step returned, and the consent tick. */
export const createFaceCompareSchema = z.strictObject({
  keyA: z.string({ error: "Must be a string" }).min(1).max(200),
  keyB: z.string({ error: "Must be a string" }).min(1).max(200),
  consent: z.literal(true, { error: "Confirm you have permission to use both photos" }),
});

/** A uuid, lowercased (the same id in two letter cases is one photo). */
const photoId = z.uuid().transform((s) => s.toLowerCase());

export const completeUploadsSchema = z.strictObject({
  photoIds: z.array(photoId).min(1).max(MAX_PHOTOS_PER_CHARACTER),
});

/** POST /photos/analyze: re-check these photos (or every uploaded photo when omitted). */
export const analyzePhotosSchema = z.strictObject({
  photoIds: z.array(photoId).min(1).max(MAX_PHOTOS_PER_CHARACTER).optional(),
});

/** Accepted photos a LoRA needs (M4). Shown in the readiness summary. */
export const LORA_MIN_ACCEPTED_PHOTOS = 10;

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(500).optional(),
});

export const listGenerationsQuerySchema = listQuerySchema.extend({
  characterId: z.uuid().optional(),
  status: z.enum(["queued", "running", "succeeded", "failed", "canceled"]).optional(),
  /** Only the generations of one photoshoot pack (Generation.pack.id). */
  packId: z.uuid().optional(),
});
