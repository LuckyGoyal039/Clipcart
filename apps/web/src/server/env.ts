import { z } from "zod";
import { loadEnvFile } from "./load-env";
import { checkModalRules, modalShape } from "./modal-env";

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

/** "" (an empty line in the env file) means "not set". */
const emptyToUndefined = (v: unknown) => (v === "" ? undefined : v);

/** Trims strings; blank or whitespace-only means "not set". */
const trimToUndefined = (v: unknown) => (typeof v === "string" ? v.trim() || undefined : v);

/**
 * Google sign-in is optional: set both values or neither. With neither, the app has no Google button,
 * sign-in/social and link-social answer 404, and the callback only redirects to an error page. Values come
 * from the Google Cloud console (docs/runbooks/google-oauth.md).
 */
const googleShape = {
  GOOGLE_CLIENT_ID: z.preprocess(
    trimToUndefined,
    z.string().regex(/^[0-9A-Za-z-]+\.apps\.googleusercontent\.com$/, "must look like <digits>-<id>.apps.googleusercontent.com").optional(),
  ),
  GOOGLE_CLIENT_SECRET: z.preprocess(trimToUndefined, z.string().min(10).regex(/^\S+$/).optional()),
};

function checkGooglePair(v: { GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string }, ctx: z.RefinementCtx) {
  if (!!v.GOOGLE_CLIENT_ID === !!v.GOOGLE_CLIENT_SECRET) return;
  ctx.addIssue({
    code: "custom",
    path: [v.GOOGLE_CLIENT_ID ? "GOOGLE_CLIENT_SECRET" : "GOOGLE_CLIENT_ID"],
    message: "set both Google values or neither",
  });
}

const schema = z.object({
  DATABASE_URL: z.string().url(),
  BETTER_AUTH_SECRET: z.string().min(16),
  BETTER_AUTH_URL: z.string().url(),
  S3_ENDPOINT: z.string().url(),
  S3_REGION: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  GENERATION_ENABLED: bool,
  // Image -> video (V2) kill switch; unset = off, the same semantics as GENERATION_ENABLED.
  VIDEO_ENABLED: bool,
  // Talking videos (V4) kill switch; unset = off. Needs GENERATION_ENABLED and VIDEO_ENABLED as well.
  TALKING_ENABLED: bool,
  DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(1),
  // The cloud worker's monthly gate (same value as the Modal Secret's MONTHLY_BUDGET_USD): prod 16, dev 10.
  MONTHLY_BUDGET_USD: z.coerce.number().nonnegative().default(10),
  // The video engine of the Modal media pool (the same value as the Secret's CLIPCART_VIDEO_ENGINE): kenburns or
  // ltx_modal. Here it only sets the default video reserve below.
  CLIPCART_VIDEO_ENGINE: z.preprocess(trimToUndefined, z.string().optional()),
  // What one video may cost: a video is only queued while (videos already queued or running + 1) x this, plus the
  // reserve of every queued or running LoRA training, still fits under today's and this month's budget. Unset:
  // 0.30 with ltx_modal (one worst-case clip on an L4), else 0.10. 0 turns the reserve off.
  VIDEO_RESERVE_USD: z.preprocess(emptyToUndefined, z.coerce.number().nonnegative().optional()),
  // The talking engine of the Modal media pool (the same value as the Secret's CLIPCART_TALKING_ENGINE): audiopulse
  // or ditto_modal. Here it only sets the default talking reserve below.
  CLIPCART_TALKING_ENGINE: z.preprocess(trimToUndefined, z.string().optional()),
  // The same as VIDEO_RESERVE_USD for one talking video (V4: Kokoro on a Modal CPU, then audiopulse on the media
  // pool or a Ditto clip on an L4). Unset: 0.45 with ditto_modal (up to 180 s of speech: Ditto's 1260 s cap + idle
  // tail on an L4 is about $0.39, plus Kokoro and the media pool), else 0.10. 0 turns it off.
  TALKING_RESERVE_USD: z.preprocess(emptyToUndefined, z.coerce.number().nonnegative().optional()),
  // WORKER_MODE, MODAL_WAKE_URL, MODAL_WAKE_TOKEN, the Modal proxy token pair and VERCEL_ENV (see modal-env.ts).
  ...modalShape,
  // M4 LoRA training and the LoRA face methods. Off by default; it needs the paid cloud GPU (WORKER_MODE=modal).
  LORA_ENABLED: bool,
  ...googleShape,
}).superRefine((v, ctx) => {
  if (v.LORA_ENABLED && v.WORKER_MODE !== "modal") {
    ctx.addIssue({ code: "custom", path: ["LORA_ENABLED"], message: "needs WORKER_MODE=modal (LoRA runs on Modal only)" });
  }
  checkModalRules(v, ctx);
}).superRefine(checkGooglePair);

export type Env = z.infer<typeof schema>;

export type ParsedEnv = { ok: true; env: Env } | { ok: false; names: string[] };

/** Pure: validates a raw env object (process.env or a test fixture). Never echoes values. */
export function parseServerEnv(raw: Record<string, string | undefined>): ParsedEnv {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, env: parsed.data };
  return { ok: false, names: [...new Set(parsed.error.issues.map((i) => i.path.join(".")))] };
}

const googleSchema = z.object(googleShape).superRefine(checkGooglePair);

/**
 * Checks only the two Google values (used by `next build`, which skips the full check because build machines
 * have no runtime secrets). Returns the names of bad keys, never their values; [] means fine.
 */
export function parseGoogleEnv(raw: Record<string, string | undefined>): string[] {
  const parsed = googleSchema.safeParse(raw);
  return parsed.success ? [] : [...new Set(parsed.error.issues.map((i) => i.path.join(".")))];
}

let cached: Env | undefined;

/** Validated env. Throws (and so refuses to boot) when a required value is missing. */
export function env(): Env {
  if (cached) return cached;
  loadEnvFile();
  const parsed = parseServerEnv(process.env);
  if (!parsed.ok) {
    throw new Error(`ClipCart env is invalid or missing: ${parsed.names.join(", ")}. Set CLIPCART_ENV_FILE or fill .env.local.`);
  }
  cached = parsed.env;
  return cached;
}

/** Validates without returning secrets; used by next.config at startup. */
export function assertEnv(): void {
  env();
}
