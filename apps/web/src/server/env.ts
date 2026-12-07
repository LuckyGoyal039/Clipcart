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
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

/** Validated env. Throws (and so refuses to boot) when a required value is missing. */
export function env(): Env {
  if (cached) return cached;
  loadEnvFile();
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`ClipCart env is invalid or missing: ${names}. Set CLIPCART_ENV_FILE or fill .env.local.`);
  }
  cached = parsed.data;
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
