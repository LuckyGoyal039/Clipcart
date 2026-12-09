import { z } from "zod";
import { REAUTH_REQUIRED_DETAIL, decideDelete } from "@/lib/account-delete";
import type { DeleteAccountResponse } from "@/lib/api-types";
import { FILES_PENDING_MESSAGE, WRONG_PASSWORD_DELAY_MS, eraseUser, hasPassword, reauth } from "@/server/account-erasure";
import { auth } from "@/server/auth";
import { ApiError, authed, json, readJson } from "@/server/http";
import { log } from "@/server/log";

const deleteAccountSchema = z.strictObject({
  confirmEmail: z.string().min(1).max(320),
  // Required for users with a password; users with no password (Google sign-up) leave it out.
  password: z.string().min(1).max(128).optional(),
});

/** Expire every Better Auth cookie (names from the auth context, so a cookie prefix change is followed). */
async function expiredCookies(): Promise<string[]> {
  const c = (await auth.$context).authCookies;
  const names = [c.sessionToken.name, c.sessionData.name, c.dontRememberToken.name, c.accountData.name];
  return names.map(
    // Expires as well as Max-Age=0: Next.js re-serializes Set-Cookie headers and drops a zero Max-Age.
    (n) => `${n}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; SameSite=Lax${n.startsWith("__Secure-") ? "; Secure" : ""}`,
  );
}

/**
 * Delete the signed-in user's account and everything it owns (rows and stored files). Needs the account email
 * typed again, plus the password, or for a user with no password (Google sign-up) a sign-in from the last few
 * minutes (src/lib/account-delete.ts). Never blocked by a running generation: its worker simply loses the job.
 */
export const DELETE = authed(async ({ req, user, session, requestId }) => {
  const body = await readJson(req, deleteAccountSchema);
  // `authed` read this session from the database (a write skips the cookie cache), so createdAt is the real one.
  const decision = decideDelete({
    email: user.email,
    confirmEmail: body.confirmEmail,
    password: body.password,
    hasPassword: await hasPassword(user.id),
    sessionCreatedAt: session.createdAt,
  });
  if (!decision.ok) {
    if (decision.code === "CONFIRMATION_MISMATCH") {
      throw new ApiError(422, "CONFIRMATION_MISMATCH", "Email does not match", "Type your account email exactly to confirm.");
    }
    if (decision.code === "PASSWORD_REQUIRED") {
      throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", "1 field is invalid.", {
        errors: [{ path: "password", message: "Enter your password" }],
      });
    }
    log.info("account_delete_reauth_required", { requestId, userId: user.id });
    throw new ApiError(403, "REAUTH_REQUIRED", "Sign in again to delete", REAUTH_REQUIRED_DETAIL);
  }
  if (decision.verify === "password" && !(await reauth(user.id, decision.password))) {
    await new Promise((r) => setTimeout(r, WRONG_PASSWORD_DELAY_MS));
    throw new ApiError(403, "INVALID_PASSWORD", "Wrong password", "That password is not right. Nothing was deleted.");
  }
  let result;
  try {
    result = await eraseUser(user, requestId);
  } catch (e) {
    if (e instanceof ApiError) throw e; // 503 STORAGE_UNAVAILABLE: nothing was deleted from the database
    log.error("account_delete_failed", { requestId, userId: user.id, err: String(e) });
    throw new ApiError(
      500,
      "ACCOUNT_DELETE_FAILED",
      "Account not deleted",
      "Your files may have been removed but your account was not deleted. Try again.",
    );
  }
  log.info("account_deleted", {
    requestId,
    userId: user.id,
    verify: decision.verify,
    objects: result.deleted.objects,
    filesPending: result.filesPending,
  });
  const out: DeleteAccountResponse = {
    deleted: result.deleted,
    filesPending: result.filesPending,
    ...(result.filesPending ? { message: FILES_PENDING_MESSAGE } : {}),
  };
  const res = json(out);
  for (const c of await expiredCookies()) res.headers.append("Set-Cookie", c);
  return res;
});
