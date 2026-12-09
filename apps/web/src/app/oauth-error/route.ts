import { NextResponse } from "next/server";
import { getSession } from "@/server/auth";
import { env } from "@/server/env";
import { isGoogleEnabled } from "@/server/google-auth";

/**
 * Better Auth's fallback error URL for Google (onAPIError.errorURL): used when a callback carries no usable
 * state, so it cannot know where the person started. Forwards the `error` code to the page that shows it:
 * /connect-google when signed in (a link attempt), /sign-in when not. /sign-in alone would bounce a signed-in
 * person to /create and hide the error. The pages turn the code into fixed text (src/lib/oauth-errors.ts).
 */
export async function GET(request: Request) {
  const raw = new URL(request.url).searchParams.get("error") ?? "";
  // Keep only a plain code; the target page never echoes it anyway.
  const code = /^[a-z_' ]{1,64}$/i.test(raw) ? raw : "unknown";
  const signedIn = !!(await getSession(request.headers));
  const path = signedIn ? (isGoogleEnabled(env()) ? "/connect-google" : "/create") : "/sign-in";
  const target = new URL(path, request.url);
  if (path !== "/create") target.searchParams.set("error", code);
  return NextResponse.redirect(target, 303);
}
