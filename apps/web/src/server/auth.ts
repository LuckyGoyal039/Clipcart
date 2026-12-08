import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { headers } from "next/headers";
import { db } from "./db";
import { env } from "./env";
import * as schema from "@/db/schema";

function createAuth() {
  return betterAuth({
  appName: "ClipCart",
  secret: env().BETTER_AUTH_SECRET,
  baseURL: env().BETTER_AUTH_URL,
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: {
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
    },
  }),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    autoSignIn: true,
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    // The DB is far away (Neon US East); a signed cookie cache saves a round trip per request.
    cookieCache: { enabled: true, maxAge: 5 * 60 },
  },
  telemetry: { enabled: false },
  plugins: [nextCookies()],
  });
}

type Auth = ReturnType<typeof createAuth>;
let instance: Auth | undefined;

/** The real Better Auth instance, created on first use (so `next build` never needs secrets). */
export function getAuth(): Auth {
  return (instance ??= createAuth());
}

/** Lazy stand-in: existing `auth.api...` call sites work unchanged. */
export const auth: Auth = new Proxy({} as Auth, {
  get(_target, prop) {
    const real = getAuth() as unknown as Record<PropertyKey, unknown>;
    const value = Reflect.get(real, prop, real);
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(real) : value;
  },
});

export type SessionUser = Auth["$Infer"]["Session"]["user"];

/**
 * Session for server components and route handlers, or null when signed out.
 * `fresh`: skip the 5-minute signed cookie cache and read the session row (used for writes, so a session that was
 * just deleted, e.g. by account deletion, is refused at once).
 */
export async function getSession(reqHeaders?: Headers, opts: { fresh?: boolean } = {}) {
  return auth.api.getSession({
    headers: reqHeaders ?? (await headers()),
    ...(opts.fresh ? { query: { disableCookieCache: true } } : {}),
  });
}
