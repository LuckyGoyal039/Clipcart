/**
 * The re-check before "Delete my account". Pure (no db, no next/*), so the route, the Account page, the dialog
 * and the unit tests all use the very same rule.
 *
 * - Everyone types their account email again (the confirmation phrase).
 * - A user with a password types the password (unchanged). A fresh session never replaces it.
 * - A user with no password (signed up with Google) must have signed in within the last FRESH_SIGN_IN_MINUTES:
 *   the session row's createdAt, the same freshness rule Better Auth uses for its own delete-user. A session
 *   refresh only moves expiresAt, never createdAt, so a stolen old cookie stays stale; signing in with Google
 *   again makes a new session and is the only way to get a fresh one.
 */

export const FRESH_SIGN_IN_MINUTES = 10;
export const FRESH_SIGN_IN_MS = FRESH_SIGN_IN_MINUTES * 60_000;
/** createdAt may be a little ahead of this clock (another server's clock); more than this is not trusted. */
const CLOCK_SKEW_MS = 60_000;

/** Where the dialog sends a Google-only user to sign in again (and where Google errors land, with ?error=). */
export const REAUTH_RETURN_PATH = "/account?deleting=1";

/** How this user proves it is them: their password, a fresh sign-in, or they must sign in again first. */
export type DeleteCheck = "password" | "fresh-session" | "sign-in-again";

/** True when the typed text is the account email (case and surrounding spaces ignored). */
export function confirmationMatches(typed: string, email: string): boolean {
  return typed.trim().toLowerCase() === email.trim().toLowerCase() && email.trim() !== "";
}

/** True when a session created at `createdAt` is still fresh at `now`. Unknown or invalid dates are stale. */
export function isFreshSignIn(createdAt: Date | string | number | null | undefined, now = Date.now()): boolean {
  if (createdAt == null) return false;
  const t = new Date(createdAt).getTime();
  if (!Number.isFinite(t)) return false;
  const age = now - t;
  return age > -CLOCK_SKEW_MS && age < FRESH_SIGN_IN_MS;
}

export function deleteCheckFor(hasPassword: boolean, sessionCreatedAt: Date | string | null | undefined, now = Date.now()): DeleteCheck {
  if (hasPassword) return "password";
  return isFreshSignIn(sessionCreatedAt, now) ? "fresh-session" : "sign-in-again";
}

export type DeleteDecision =
  | { ok: true; verify: "password"; password: string }
  | { ok: true; verify: "fresh-session" }
  | { ok: false; code: "CONFIRMATION_MISMATCH" | "PASSWORD_REQUIRED" | "REAUTH_REQUIRED" };

/**
 * What the server does with a delete request, before the password itself is checked. A request that carries a
 * password always goes through the password check (a user with no password then simply fails it), so sending a
 * password never skips anything.
 */
export function decideDelete(input: {
  email: string;
  confirmEmail: string;
  password?: string;
  hasPassword: boolean;
  sessionCreatedAt: Date | string | null | undefined;
  now?: number;
}): DeleteDecision {
  if (!confirmationMatches(input.confirmEmail, input.email)) return { ok: false, code: "CONFIRMATION_MISMATCH" };
  if (input.password) return { ok: true, verify: "password", password: input.password };
  if (input.hasPassword) return { ok: false, code: "PASSWORD_REQUIRED" };
  if (!isFreshSignIn(input.sessionCreatedAt, input.now)) return { ok: false, code: "REAUTH_REQUIRED" };
  return { ok: true, verify: "fresh-session" };
}

/** Shown when a no-password user's sign-in is too old (server error detail and dialog text). */
export const REAUTH_REQUIRED_DETAIL = `For your safety, sign in with Google again first. Then you have ${FRESH_SIGN_IN_MINUTES} minutes to delete your account. Nothing was deleted.`;
