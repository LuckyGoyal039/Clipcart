import { z } from "zod";
import type { DeleteAccountResponse } from "@/lib/api-types";
import { FILES_PENDING_MESSAGE, WRONG_PASSWORD_DELAY_MS, eraseUser, reauth } from "@/server/account-erasure";
import { auth } from "@/server/auth";
import { ApiError, authed, json, readJson } from "@/server/http";
import { log } from "@/server/log";

const deleteAccountSchema = z.strictObject({
  confirmEmail: z.string().min(1).max(320),
  password: z.string().min(1).max(128),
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
 * typed again and the password. Never blocked by a running generation: its worker simply loses the job.
 */
export const DELETE = authed(async ({ req, user, requestId }) => {
  const body = await readJson(req, deleteAccountSchema);
  if (body.confirmEmail.trim().toLowerCase() !== user.email.toLowerCase()) {
    throw new ApiError(422, "CONFIRMATION_MISMATCH", "Email does not match", "Type your account email exactly to confirm.");
  }
  if (!(await reauth(user.id, body.password))) {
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
  log.info("account_deleted", { requestId, userId: user.id, objects: result.deleted.objects, filesPending: result.filesPending });
  const out: DeleteAccountResponse = {
    deleted: result.deleted,
    filesPending: result.filesPending,
    ...(result.filesPending ? { message: FILES_PENDING_MESSAGE } : {}),
  };
  const res = json(out);
  for (const c of await expiredCookies()) res.headers.append("Set-Cookie", c);
  return res;
});
