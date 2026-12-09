import { NextResponse } from "next/server";
import { getSession } from "@/server/auth";
import { env } from "@/server/env";
import { isGoogleEnabled, oauthErrorTarget } from "@/server/google-auth";

/**
 * Better Auth's fallback error URL for Google (onAPIError.errorURL): used when a callback carries no usable
 * state, so it cannot know where the person started. Forwards the `error` code to the page that shows it:
 * /connect-google when signed in (a link attempt), /sign-in when not. /sign-in alone would bounce a signed-in
 * person to /create and hide the error. The pages turn the code into fixed text (src/lib/oauth-errors.ts).
 */
export async function GET(request: Request) {
  const raw = new URL(request.url).searchParams.get("error");
  const signedIn = !!(await getSession(request.headers));
  // Absolute URL from the configured origin only: request.url carries the server's own host and port (and a
  // client can forge Host), so it must never decide where the redirect goes.
  const target = oauthErrorTarget(env().BETTER_AUTH_URL, raw, signedIn, isGoogleEnabled(env()));
  return NextResponse.redirect(target, 303);
}
