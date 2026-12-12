/**
 * API plumbing: request ids, RFC 9457 problem+json errors, JSON responses, auth guard.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { auth, getSession } from "./auth";
import { signUpRequired } from "./guests";
import { log } from "./log";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public title: string,
    public detail?: string,
    public extra: Record<string, unknown> = {},
    public headers: Record<string, string> = {},
  ) {
    super(detail ?? title);
  }
}

export const notFound = (what = "Resource") =>
  new ApiError(404, "NOT_FOUND", "Not found", `${what} does not exist.`);

export function newRequestId(): string {
  return `req_${randomBytes(10).toString("hex")}`;
}

function kebab(code: string) {
  return code.toLowerCase().replace(/_/g, "-");
}

export function problem(err: ApiError, requestId: string): Response {
  const body = {
    type: `https://clipcart.dev/errors/${kebab(err.code)}`,
    title: err.title,
    status: err.status,
    code: err.code,
    ...(err.detail ? { detail: err.detail } : {}),
    requestId,
    ...err.extra,
  };
  return new Response(JSON.stringify(body), {
    status: err.status,
    headers: {
      "Content-Type": "application/problem+json",
      "X-Request-Id": requestId,
      "Cache-Control": "no-store",
      ...err.headers,
    },
  });
}

export function zodToApiError(e: z.ZodError): ApiError {
  const errors = e.issues.map((i) => ({
    path: i.path.join("."),
    message: i.code === "unrecognized_keys" ? `Unknown field: ${i.keys.join(", ")}` : i.message,
  }));
  const n = errors.length;
  return new ApiError(422, "VALIDATION_FAILED", "Request validation failed", `${n} field${n === 1 ? " is" : "s are"} invalid.`, {
    errors,
  });
}

export async function readJson<T extends z.ZodType>(req: Request, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", "Body must be valid JSON.", {
      errors: [{ path: "", message: "Must be a JSON object" }],
    });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw zodToApiError(parsed.error);
  return parsed.data;
}

export function parseQuery<T extends z.ZodType>(req: Request, schema: T): z.infer<T> {
  const params = Object.fromEntries(new URL(req.url).searchParams.entries());
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw zodToApiError(parsed.error);
  return parsed.data;
}

export type Ctx = {
  req: Request;
  requestId: string;
  params: Record<string, string>;
};

export type AuthedCtx = Ctx & {
  /** isAnonymous: a guest ("Try it free", server/guests.ts). */
  user: { id: string; email: string; name: string; image?: string | null; isAnonymous?: boolean | null };
  /** The session row (read from the database on writes). createdAt is when this sign-in happened. */
  session: { id: string; createdAt: Date };
};

type RouteContextLike = { params: Promise<Record<string, string | string[]>> };

/** Wraps a route handler: request id, JSON errors, logging. */
export function route(handler: (ctx: Ctx) => Promise<Response>) {
  return async (req: Request, rc?: RouteContextLike): Promise<Response> => {
    const requestId = req.headers.get("x-request-id")?.slice(0, 64) || newRequestId();
    const started = Date.now();
    const raw = rc?.params ? await rc.params : {};
    const params = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v.join("/") : v]));
    let res: Response;
    try {
      res = await handler({ req, requestId, params });
      res.headers.set("X-Request-Id", requestId);
    } catch (e) {
      if (e instanceof ApiError) {
        res = problem(e, requestId);
      } else {
        log.error("unhandled", {
          requestId,
          method: req.method,
          path: new URL(req.url).pathname,
          err: e instanceof Error ? { message: e.message, stack: e.stack } : String(e),
        });
        res = problem(new ApiError(500, "INTERNAL", "Something went wrong", "Unexpected server error."), requestId);
      }
    }
    log.info("request", {
      requestId,
      method: req.method,
      path: new URL(req.url).pathname,
      status: res.status,
      durationMs: Date.now() - started,
    });
    return res;
  };
}

/**
 * CSRF guard for cookie-authenticated writes, the same rule Better Auth applies to its own /api/auth routes: a
 * write sent by a browser from another origin (Origin not trusted, Origin "null", or Sec-Fetch-Site cross-site)
 * is 403 INVALID_ORIGIN before the session is read. SameSite=Lax already stops most cross-site posts; this also
 * covers same-site neighbours (another port or subdomain). Browsers always send Origin on writes, so a request
 * without one is a non-browser client, which cannot be forged into sending the victim's cookies.
 */
async function assertSameOriginWrite(req: Request): Promise<void> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;
  const origin = req.headers.get("origin");
  const crossSite = req.headers.get("sec-fetch-site") === "cross-site";
  if (origin === null && !crossSite) return;
  if (!crossSite && origin !== null && origin !== "null" && (await auth.$context).isTrustedOrigin(origin)) return;
  throw new ApiError(403, "INVALID_ORIGIN", "Request refused", "This request came from another site.");
}

/**
 * Like route(), but 401 UNAUTHENTICATED unless signed in. Writes (anything but GET/HEAD) skip the session cookie
 * cache, so a replayed cookie of a deleted session or account gets 401 at once (one extra DB read per write).
 * Guests (anonymous users, server/guests.ts) may read, but a write is 403 SIGN_UP_REQUIRED unless the route passes
 * `{ guests: true }` (only the free image and its "One photo" character do).
 */
export function authed(handler: (ctx: AuthedCtx) => Promise<Response>, opts: { guests?: boolean } = {}) {
  return route(async (ctx) => {
    await assertSameOriginWrite(ctx.req);
    const fresh = ctx.req.method !== "GET" && ctx.req.method !== "HEAD";
    const session = await getSession(ctx.req.headers, { fresh });
    if (!session) throw new ApiError(401, "UNAUTHENTICATED", "Sign in required", "You need to sign in.");
    if (fresh && session.user.isAnonymous && !opts.guests) throw signUpRequired();
    return handler({ ...ctx, user: session.user, session: { id: session.session.id, createdAt: new Date(session.session.createdAt) } });
  });
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

// ---------------------------------------------------------------- cursors

export type Cursor = { t: string; id: string };

export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: createdAt.toISOString(), id })).toString("base64url");
}

/**
 * Only what encodeCursor() writes: an ISO time to the millisecond (1970-9999) and a uuid. A forged time that
 * JavaScript parses but Postgres cannot store (year 0, year 275760) would otherwise reach the query as a 500.
 */
export function isCursorTime(t: unknown): t is string {
  if (typeof t !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(t)) return false;
  const d = new Date(t);
  return !Number.isNaN(d.getTime()) && d.toISOString() === t && d.getUTCFullYear() >= 1970;
}

export function decodeCursor(cursor: string | undefined): Cursor | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (isCursorTime(v?.t) && z.uuid().safeParse(v?.id).success) return { t: v.t, id: v.id };
  } catch {
    /* fall through */
  }
  throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", "1 field is invalid.", {
    errors: [{ path: "cursor", message: "Invalid cursor" }],
  });
}

/** Postgres unique_violation (23505) on `constraint`, also when wrapped by drizzle (`cause`). */
export function isUniqueViolation(err: unknown, constraint: string): boolean {
  for (let e = err as { code?: string; constraint_name?: string; cause?: unknown } | undefined, i = 0; e && i < 5; i++) {
    if (e.code === "23505" && (e.constraint_name === undefined || e.constraint_name === constraint)) return true;
    e = e.cause as typeof e;
  }
  return false;
}

export const uuidParam = (value: string | undefined, what: string): string => {
  if (!value || !z.uuid().safeParse(value).success) throw notFound(what);
  return value;
};
