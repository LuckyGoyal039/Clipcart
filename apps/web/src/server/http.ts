/**
 * API plumbing: request ids, RFC 9457 problem+json errors, JSON responses, auth guard.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { getSession } from "./auth";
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

export type AuthedCtx = Ctx & { user: { id: string; email: string; name: string; image?: string | null } };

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
 * Like route(), but 401 UNAUTHENTICATED unless signed in. Writes (anything but GET/HEAD) skip the session cookie
 * cache, so a replayed cookie of a deleted session or account gets 401 at once (one extra DB read per write).
 */
export function authed(handler: (ctx: AuthedCtx) => Promise<Response>) {
  return route(async (ctx) => {
    const fresh = ctx.req.method !== "GET" && ctx.req.method !== "HEAD";
    const session = await getSession(ctx.req.headers, { fresh });
    if (!session) throw new ApiError(401, "UNAUTHENTICATED", "Sign in required", "You need to sign in.");
    return handler({ ...ctx, user: session.user });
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

export function decodeCursor(cursor: string | undefined): Cursor | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    // The time must be one Postgres can read back: a forged year outside 1..9999 (e.g. "275760-09-13" or
    // "-001000-01-01") parses in JS but would fail in SQL (a 500), so it is a validation error here.
    const ms = typeof v?.t === "string" ? Date.parse(v.t) : NaN;
    const year = Number.isNaN(ms) ? NaN : new Date(ms).getUTCFullYear();
    if (z.uuid().safeParse(v?.id).success && year >= 1 && year <= 9999) return { t: new Date(ms).toISOString(), id: v.id };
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
