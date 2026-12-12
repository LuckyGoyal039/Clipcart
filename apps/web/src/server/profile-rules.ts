/**
 * Limits on the profile fields a person can set through Better Auth's own routes (`/sign-up/email`,
 * `/update-user`). Better Auth itself accepts any string: a 200 kB name or a `javascript:` image link would be
 * stored and returned by /api/v1/me. Pure on purpose (no db, no next/*) so unit tests can call it.
 */
import { AVATAR_PATH_RE } from "../lib/avatar";

export const MAX_USER_NAME = 100;
export const MAX_IMAGE_URL = 2048;

const CONTROL = /[\u0000-\u001F\u007F]/;

/** The paths whose body is checked. */
export const PROFILE_PATHS = new Set(["/sign-up/email", "/update-user"]);

/** null when the body is fine, else a short reason shown to the person. */
export function profileProblem(body: unknown): string | null {
  if (!body || typeof body !== "object") return null; // Better Auth rejects a missing body itself
  const { name, image } = body as Record<string, unknown>;
  if (name !== undefined) {
    if (typeof name !== "string") return "Name must be text.";
    if ([...name].length > MAX_USER_NAME) return `Name must be at most ${MAX_USER_NAME} characters.`;
    if (CONTROL.test(name)) return "Name must not contain control characters.";
  }
  if (image !== undefined && image !== null) {
    if (typeof image !== "string" || image.length > MAX_IMAGE_URL) return "Image must be an https link.";
    // One of the person's own character photos, by its fixed same-origin path (lib/avatar.ts; the route checks the owner).
    if (AVATAR_PATH_RE.test(image)) return null;
    let url: URL;
    try {
      url = new URL(image);
    } catch {
      return "Image must be an https link.";
    }
    if (url.protocol !== "https:") return "Image must be an https link.";
  }
  return null;
}
