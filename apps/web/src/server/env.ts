import { z } from "zod";
import { loadEnvFile } from "./load-env";

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

const emailList = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

/** "" (an empty line in the env file) means "not set". */
const emptyToUndefined = (v: unknown) => (v === "" ? undefined : v);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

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
  DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(1),
  // Exact emails, or "@domain" entries that allow a whole domain.
  ALLOWED_EMAILS: emailList,
  // Extra allowlist entries for local test runs (e.g. "@test.clipcart.local"); never set in prod.
  CLIPCART_EXTRA_ALLOWED_EMAILS: emailList,
  // Who drains the jobs queue: the laptop worker (local, polls) or the Modal worker (modal, woken over HTTP).
  WORKER_MODE: z.preprocess(emptyToUndefined, z.enum(["local", "modal"]).default("local")),
  // Checked only when WORKER_MODE=modal; any value (or none) is accepted in local mode.
  MODAL_WAKE_URL: z.preprocess(emptyToUndefined, z.string().optional()),
  MODAL_WAKE_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
}).superRefine((v, ctx) => {
  if (v.WORKER_MODE !== "modal") return;
  if (!v.MODAL_WAKE_URL) {
    ctx.addIssue({ code: "custom", path: ["MODAL_WAKE_URL"], message: "required when WORKER_MODE=modal" });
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
    ctx.addIssue({ code: "custom", path: ["MODAL_WAKE_TOKEN"], message: "required when WORKER_MODE=modal" });
  } else if (v.MODAL_WAKE_TOKEN.length < 32) {
    ctx.addIssue({ code: "custom", path: ["MODAL_WAKE_TOKEN"], message: "must be at least 32 characters" });
  }
});

export type Env = z.infer<typeof schema>;

export type ParsedEnv = { ok: true; env: Env } | { ok: false; names: string[] };

/** Pure: validates a raw env object (process.env or a test fixture). Never echoes values. */
export function parseServerEnv(raw: Record<string, string | undefined>): ParsedEnv {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, env: parsed.data };
  return { ok: false, names: [...new Set(parsed.error.issues.map((i) => i.path.join(".")))] };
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

export function isEmailAllowed(email: string): boolean {
  const e = env();
  const list = [...e.ALLOWED_EMAILS, ...e.CLIPCART_EXTRA_ALLOWED_EMAILS];
  if (list.length === 0) return true;
  const lower = email.toLowerCase();
  return list.some((entry) => (entry.startsWith("@") ? lower.endsWith(entry) : lower === entry));
}
