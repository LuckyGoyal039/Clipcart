import { z } from "zod";
import { loadEnvFile } from "./load-env";

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

/** "" (an empty line in the env file) means "not set". */
const emptyToUndefined = (v: unknown) => (v === "" ? undefined : v);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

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
  // pool or a Ditto clip on an L4). Unset: 0.15 with ditto_modal (up to 60 s of speech: Ditto's 300 s cap + idle
  // tail on an L4 is about $0.11, plus Kokoro and the media pool), else 0.10. 0 turns it off.
  TALKING_RESERVE_USD: z.preprocess(emptyToUndefined, z.coerce.number().nonnegative().optional()),
  // Who drains the jobs queue. "modal" (the default): the Modal cloud worker, woken over HTTP after every
  // enqueue. "local" (being retired): the laptop worker polls; wakes are no-ops.
  WORKER_MODE: z.preprocess(emptyToUndefined, z.enum(["local", "modal"]).default("modal")),
  // The Modal wake endpoint (ops deploy prints it) and its bearer token (the Secret's MODAL_WAKE_TOKEN).
  // In modal mode, without them no wake is sent (logged once): jobs then start on the Modal sweep only
  // (every 30 min in prod). A Vercel production deploy (VERCEL_ENV=production) requires both.
  MODAL_WAKE_URL: z.preprocess(emptyToUndefined, z.string().optional()),
  MODAL_WAKE_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  // Modal proxy auth on the wake endpoint (deployed with proxy auth on in prod): a workspace proxy token.
  MODAL_PROXY_TOKEN_ID: z.preprocess(trimToUndefined, z.string().optional()),
  MODAL_PROXY_TOKEN_SECRET: z.preprocess(trimToUndefined, z.string().optional()),
  VERCEL_ENV: z.string().optional(),
  // M4 LoRA training and the LoRA face methods. Off by default; it needs the paid cloud GPU (WORKER_MODE=modal).
  LORA_ENABLED: bool,
  ...googleShape,
}).superRefine((v, ctx) => {
  if (v.LORA_ENABLED && v.WORKER_MODE !== "modal") {
    ctx.addIssue({ code: "custom", path: ["LORA_ENABLED"], message: "needs WORKER_MODE=modal (LoRA runs on Modal only)" });
  }
  if (!!v.MODAL_PROXY_TOKEN_ID !== !!v.MODAL_PROXY_TOKEN_SECRET) {
    ctx.addIssue({
      code: "custom",
      path: [v.MODAL_PROXY_TOKEN_ID ? "MODAL_PROXY_TOKEN_SECRET" : "MODAL_PROXY_TOKEN_ID"],
      message: "set both Modal proxy token values or neither",
    });
  }
  if (v.WORKER_MODE !== "modal") return;
  const required = v.VERCEL_ENV === "production"; // a production deploy on Vercel must wake the worker
  if (!v.MODAL_WAKE_URL) {
    if (required) ctx.addIssue({ code: "custom", path: ["MODAL_WAKE_URL"], message: "required when WORKER_MODE=modal" });
  } else {
    let url: URL | null = null;
    try {
      url = new URL(v.MODAL_WAKE_URL);
    } catch {
      url = null;
    }
    const ok = url !== null && (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)));
    if (!ok) {
      ctx.addIssue({ code: "custom", path: ["MODAL_WAKE_URL"], message: "must be an https URL (http only on loopback)" });
    }
  }
  if (!v.MODAL_WAKE_TOKEN) {
    if (required || v.MODAL_WAKE_URL) {
      ctx.addIssue({ code: "custom", path: ["MODAL_WAKE_TOKEN"], message: "required when WORKER_MODE=modal" });
    }
  } else if (v.MODAL_WAKE_TOKEN.length < 32) {
    ctx.addIssue({ code: "custom", path: ["MODAL_WAKE_TOKEN"], message: "must be at least 32 characters" });
  }
  // The production wake endpoint is deployed with Modal proxy auth on (ops deploy --env main): without the token
  // pair every wake would get a 401 and jobs would only start on the 30-minute sweep.
  if (required && !v.MODAL_PROXY_TOKEN_ID && !v.MODAL_PROXY_TOKEN_SECRET) {
    for (const k of ["MODAL_PROXY_TOKEN_ID", "MODAL_PROXY_TOKEN_SECRET"] as const) {
      ctx.addIssue({ code: "custom", path: [k], message: "required on a production deploy (the wake endpoint has proxy auth)" });
    }
  }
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
