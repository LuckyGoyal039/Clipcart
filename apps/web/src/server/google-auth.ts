/**
 * Google sign-in settings for Better Auth. Pure on purpose (no db, no next/*): auth.ts uses these objects and
 * the node tests (node-tests/) run the real OAuth callback with the very same objects.
 *
 * Linking rule: Google joins an existing password account only after two proofs, the password (a live
 * session that starts `linkSocial`) and Google's verified, matching email. So no trusted providers, no
 * different emails, and the deprecated `requireLocalEmailVerified` is never set (its default keeps the
 * pre-hijack gate on: an attacker who registers victim@gmail.com never receives the victim's Google login).
 * Implicit linking is off too: once an account is verified, a second, different Google identity with the
 * same email must still go through the password and /connect-google, it never joins on its own.
 */
import type { BetterAuthOptions } from "better-auth";
import type { Env } from "./env";

export type GoogleEnv = Pick<Env, "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET">;

export const isGoogleEnabled = (e: GoogleEnv): boolean => !!(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET);

/** The redirect URI to register in Google Cloud for a given BETTER_AUTH_URL. */
export const googleRedirectUri = (base: string): string => new URL("/api/auth/callback/google", base).toString();

/**
 * Where Better Auth sends OAuth errors that have no per-request error URL (for example an expired or forged
 * state). A small route that forwards to /connect-google when signed in, or /sign-in when not, so the error
 * text is always shown.
 */
export const authErrorURL = (base: string): string => new URL("/oauth-error", base).toString();

/** The `error` value /oauth-error forwards: a plain code only (the pages map it to fixed text), else "unknown". */
export const safeOAuthErrorCode = (raw: string | null | undefined): string =>
  raw && /^[a-z_' ]{1,64}$/i.test(raw) ? raw : "unknown";

/**
 * Where /oauth-error sends the person: /connect-google when signed in with Google on (a link attempt), /create
 * when signed in with Google off, /sign-in when signed out. The URL is built ONLY from the configured app origin
 * (BETTER_AUTH_URL), never from the request's Host, X-Forwarded-Host or server port, so a forged header or a
 * proxy in front of the server can never move the redirect to another host.
 */
export function oauthErrorTarget(base: string, rawError: string | null | undefined, signedIn: boolean, googleOn: boolean): URL {
  const path = signedIn ? (googleOn ? "/connect-google" : "/create") : "/sign-in";
  const target = new URL(path, new URL(base).origin);
  if (path !== "/create") target.searchParams.set("error", safeOAuthErrorCode(rawError));
  return target;
}

/**
 * `{}` when Google is off: Better Auth then has no Google provider, so sign-in/social and link-social answer
 * 404 and the callback only redirects to an error page.
 */
export function socialProviders(e: GoogleEnv) {
  if (!isGoogleEnabled(e)) return {};
  return {
    google: {
      clientId: e.GOOGLE_CLIENT_ID!,
      clientSecret: e.GOOGLE_CLIENT_SECRET!,
      // Always show Google's account chooser (people often have several Google accounts).
      prompt: "select_account" as const,
      // Only the redirect flow: no id-token sign-in endpoint to defend.
      disableIdTokenSignIn: true,
    },
  };
}

export const accountOptions = {
  // Google tokens are stored encrypted with BETTER_AUTH_SECRET (we never call Google APIs with them).
  encryptOAuthTokens: true,
  accountLinking: {
    enabled: true,
    allowDifferentEmails: false,
    updateUserInfoOnLink: false,
    // "Continue with Google" never joins an existing user. Only a returning Google identity (same sub) signs
    // in; a new one is linked from a live session through link-social, which this option does not affect.
    disableImplicitLinking: true,
    // Never set requireLocalEmailVerified (deprecated; its default is the safe gate) or trustedProviders.
  },
} satisfies BetterAuthOptions["account"];

/**
 * A Google sign-up whose email Google has not verified is refused (`?error=email_not_verified`), so nobody
 * can claim an address they do not own and lock its real owner out of it.
 */
export const userOptions = {
  validateUserInfo: ({ user, source }) => {
    if (source.action !== "create-user" || source.method !== "oauth" || source.oauth?.providerId !== "google") return;
    if (user.emailVerified !== true) return { error: "email_not_verified" };
  },
} satisfies BetterAuthOptions["user"];
