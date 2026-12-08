/**
 * Text for the `?error=` codes that Google sign-in and Google linking can land on. An allowlist: the page
 * shows only these fixed strings, never the incoming value and never `error_description`, so a crafted URL
 * cannot put its own words (or markup) on the page. Client-safe (no server imports).
 */

const EXPIRED = "That Google sign-in expired or was started in another tab. Please try again.";

export const ACCOUNT_NOT_LINKED_MESSAGE =
  "This email already has a ClipCart password. Sign in with it below and we'll connect Google next.";

/** Better Auth answered 429 (its per-IP rate limit) before we ever reached Google. */
export const TOO_MANY_REQUESTS_MESSAGE = "Too many sign-in attempts in a short time. Wait a minute, then try again.";

export const GENERIC_OAUTH_ERROR = "Google sign-in failed. Try again, or use email and password.";

const MESSAGES: Record<string, string> = {
  // Sent by Google when the person presses Cancel.
  access_denied: "Google sign-in was cancelled.",
  // Sent by Better Auth ("account not linked", spaces become underscores).
  account_not_linked: ACCOUNT_NOT_LINKED_MESSAGE,
  state_not_found: EXPIRED,
  state_mismatch: EXPIRED,
  state_invalid: EXPIRED,
  invalid_callback_request: EXPIRED,
  no_code: EXPIRED,
  email_not_verified: "Google says this email is not verified yet. Verify it with Google, then try again.",
  unable_to_link_account: "Google could not be connected. Use a Google account with the same, verified email as your ClipCart account.",
  email_does_not_match: "That Google account uses a different email. Choose the Google account with the same email as your ClipCart account.",
  // Harmless alias seen in older Better Auth releases.
  "email_doesn't_match": "That Google account uses a different email. Choose the Google account with the same email as your ClipCart account.",
  account_already_linked_to_different_user: "That Google account is already connected to a different ClipCart account.",
  oauth_provider_not_found: "Google sign-in is not available right now. Use email and password.",
  // Ours: the request that starts linking failed before we reached Google (network, expired session).
  link_start_failed: "We couldn't start connecting Google. Press Connect Google to try again.",
  // Ours: starting the link was refused with 429 (too many requests).
  too_many_requests: TOO_MANY_REQUESTS_MESSAGE,
};

/** Codes that Better Auth 1.7.x itself emits (node-tests check each one still exists in its dist). */
export const BETTER_AUTH_CODES = Object.keys(MESSAGES).filter(
  (k) => k !== "access_denied" && k !== "email_doesn't_match" && k !== "link_start_failed" && k !== "too_many_requests",
);

/** Fixed text for an OAuth error code; null when there is no error (missing, empty or not a string). */
export function oauthErrorMessage(code: unknown): string | null {
  if (typeof code !== "string" || code === "") return null;
  return Object.prototype.hasOwnProperty.call(MESSAGES, code) ? MESSAGES[code] : GENERIC_OAUTH_ERROR;
}
