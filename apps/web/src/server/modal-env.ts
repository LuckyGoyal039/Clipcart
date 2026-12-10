import { z } from "zod";

/**
 * The Modal worker settings and their rules, shared by the runtime check (env.ts) and `next build`
 * (next.config.ts). Pure: no env file is read and nothing else is validated here.
 */

/** "" (an empty line in the env file) means "not set". */
const emptyToUndefined = (v: unknown) => (v === "" ? undefined : v);

/** Trims strings; blank or whitespace-only means "not set". */
const trimToUndefined = (v: unknown) => (typeof v === "string" ? v.trim() || undefined : v);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const modalShape = {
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
};

type ModalValues = {
  WORKER_MODE: "local" | "modal";
  MODAL_WAKE_URL?: string;
  MODAL_WAKE_TOKEN?: string;
  MODAL_PROXY_TOKEN_ID?: string;
  MODAL_PROXY_TOKEN_SECRET?: string;
  VERCEL_ENV?: string;
};

/** The Modal rules, as a zod refinement over already-parsed values. Messages never contain values. */
export function checkModalRules(v: ModalValues, ctx: z.RefinementCtx): void {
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
}

const modalSchema = z.object(modalShape).superRefine(checkModalRules);

/**
 * Checks only the Modal worker values, with the same rules as the runtime check (used by `next build`, so a
 * production deploy missing them fails to build instead of answering 500 everywhere). Returns the names of
 * missing or bad keys, never their values; [] means fine.
 */
export function parseModalEnv(raw: Record<string, string | undefined>): string[] {
  const parsed = modalSchema.safeParse(raw);
  return parsed.success ? [] : [...new Set(parsed.error.issues.map((i) => i.path.join(".")))];
}
