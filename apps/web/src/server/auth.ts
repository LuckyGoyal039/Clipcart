import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { anonymous } from "better-auth/plugins/anonymous";
import { headers } from "next/headers";
import { db } from "./db";
import { env } from "./env";
import { accountOptions, authErrorURL, googleRedirectUri, isGoogleEnabled, socialProviders, userOptions } from "./google-auth";
import { GUEST_DETAIL, moveGuestData } from "./guests";
import { PROFILE_PATHS, profileProblem } from "./profile-rules";
import * as schema from "@/db/schema";
import { FRESH_SIGN_IN_MINUTES } from "@/lib/account-delete";

function createAuth() {
  if (process.env.NODE_ENV !== "production" && isGoogleEnabled(env())) {
    console.info(`[auth] Google sign-in is on. Redirect URI to register in Google Cloud: ${googleRedirectUri(env().BETTER_AUTH_URL)}`);
  }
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
  // Google sign-in only when both GOOGLE_* values are set; the linking rule lives in google-auth.ts.
  socialProviders: socialProviders(env()),
  account: accountOptions,
  user: userOptions,
  onAPIError: { errorURL: authErrorURL(env().BETTER_AUTH_URL) },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    // The DB is far away (Neon US East); a signed cookie cache saves a round trip per request.
    cookieCache: { enabled: true, maxAge: 5 * 60 },
    // "Fresh" = signed in within the last few minutes. Our account deletion uses the same window for users with
    // no password (src/lib/account-delete.ts); Better Auth's own fresh-only endpoints follow it too.
    freshAge: FRESH_SIGN_IN_MINUTES * 60,
  },
  // Name and image limits on sign-up and profile updates (Better Auth accepts any string by itself).
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      // A guest connects Google by signing up with it (which moves their image), never by linking it to the guest.
      if (ctx.path === "/link-social" && (await getSessionFromCtx(ctx))?.user.isAnonymous) {
        throw new APIError("FORBIDDEN", { message: GUEST_DETAIL.action, code: "SIGN_UP_REQUIRED" });
      }
      if (!PROFILE_PATHS.has(ctx.path)) return;
      const problem = profileProblem(ctx.body);
      if (problem) throw new APIError("BAD_REQUEST", { message: problem, code: "INVALID_PROFILE" });
    }),
  },
  telemetry: { enabled: false },
  plugins: [
    // "Try it free" (server/guests.ts): a guest session without an account. Signing up or in while a guest runs
    // onLinkAccount (the guest's image and photo move to the account), then the plugin deletes the guest user.
    anonymous({
      generateName: () => "Guest",
      onLinkAccount: async ({ anonymousUser, newUser }) => {
        if (newUser.user.isAnonymous) return;
        await moveGuestData(anonymousUser.user.id, newUser.user.id);
      },
    }),
    nextCookies(),
  ],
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
