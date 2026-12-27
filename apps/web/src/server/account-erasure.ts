/**
 * "Delete my account": re-auth, then erase every row and stored file of one user.
 *
 * Order (docs/02-system-design.md, "Account deletion"):
 *  1. The re-check (src/lib/account-delete.ts): the account email typed again, then reauth(): the password is
 *     checked with Better Auth's own verifier ($context.password.verify, the same hasher the sign-in route uses).
 *     Nothing is deleted on a wrong password. A user with no password (Google sign-up) must instead have signed
 *     in within the last few minutes (the session row's createdAt); an older session gets 403 REAUTH_REQUIRED.
 *  2. Storage pass 1: every object under u/{userId}/ (retried a few times inside the request). If storage still
 *     fails: 503 STORAGE_UNAVAILABLE and the database is not touched, so the account stays and a retry is safe.
 *  3. One transaction: the user's jobs (every type and status: generate jobs by generationId, analyze_photos and
 *     generate_video jobs by characterId, video jobs also by videoId: a story script has no character), verification rows, then the user row, which cascades to sessions,
 *     accounts, characters, photos (with face embeddings), generations, images and videos (videos.user_id and
 *     videos.character_id both cascade). usage_events rows stay for cost totals but lose their user
 *     (ON DELETE SET NULL). Video files live under u/{userId}/ too, so both storage passes cover them.
 *  4. Storage pass 2 (best effort): catches a file a worker uploaded while step 3 ran. Anything still left is
 *     removed automatically by the laptop sweeper's daily pass for users that no longer exist; the response says
 *     filesPending.
 * A worker running one of the user's jobs loses its row; its next guarded write raises LostLock and it moves on.
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { ApiError } from "./http";
import { log } from "./log";
import { countPrefix, deletePrefix, keys } from "./storage";
import { auth } from "./auth";

export type ErasureCounts = {
  characters: number;
  photos: number;
  generations: number;
  images: number;
  jobs: number;
  objects: number;
};

export type ErasureResult = { deleted: ErasureCounts; filesPending: boolean };

export const WRONG_PASSWORD_DELAY_MS = 1000;
export const FILES_PENDING_MESSAGE =
  "Your account is deleted. A few image files could not be removed yet; the cleanup job removes them automatically (usually within 2 days).";
const STORAGE_TRIES = 3;

/** True when this user has a password (a credential account with a hash). Google-only users have none. */
export async function hasPassword(userId: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    select 1 as one from account where user_id = ${userId} and provider_id = 'credential' and password is not null
    limit 1`)) as unknown as { one: number }[];
  return rows.length > 0;
}

/** True when `password` is this user's password. Users without a password (no credential account) get false. */
export async function reauth(userId: string, password: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    select password from account where user_id = ${userId} and provider_id = 'credential' and password is not null
    limit 1`)) as unknown as { password: string }[];
  const hash = rows[0]?.password;
  if (!hash) return false;
  const ctx = await auth.$context;
  try {
    return await ctx.password.verify({ hash, password });
  } catch {
    return false;
  }
}

/** Storage calls, injectable so a test can make storage fail. */
export type ErasureStorage = { deletePrefix: (prefix: string) => Promise<number>; countPrefix: (prefix: string) => Promise<number> };
const realStorage: ErasureStorage = { deletePrefix, countPrefix };

export const STORAGE_UNAVAILABLE_DETAIL = "Could not delete your files. Nothing was removed; try again.";

async function deleteFiles(st: ErasureStorage, prefix: string, requestId: string, retryDelayMs: number): Promise<{ deleted: number; ok: boolean }> {
  let deleted = 0;
  for (let i = 0; i < STORAGE_TRIES; i++) {
    try {
      deleted += await st.deletePrefix(prefix);
      return { deleted, ok: true };
    } catch (e) {
      log.warn("account_files_delete_retry", { requestId, attempt: i + 1, err: String(e) });
      if (i < STORAGE_TRIES - 1) await new Promise((r) => setTimeout(r, retryDelayMs * (i + 1)));
    }
  }
  return { deleted, ok: false };
}

export async function eraseUser(
  user: { id: string; email: string },
  requestId: string,
  st: ErasureStorage = realStorage,
  retryDelayMs = 500,
): Promise<ErasureResult> {
  const prefix = keys.userPrefix(user.id);
  const pass1 = await deleteFiles(st, prefix, requestId, retryDelayMs);
  if (!pass1.ok) {
    // Storage is down: stop before the database, so the account is untouched and a retry is safe.
    log.error("account_files_delete_failed", { requestId, userId: user.id, deleted: pass1.deleted });
    throw new ApiError(503, "STORAGE_UNAVAILABLE", "Storage unavailable", STORAGE_UNAVAILABLE_DETAIL, {}, { "Retry-After": "60" });
  }

  const counts = await db.transaction(async (tx) => {
    // Lock the user's characters first: the photo analyzer locks a character before its photos and its job,
    // so taking the character rows before the jobs keeps the same order and the two wait instead of deadlocking.
    await tx.execute(sql`select id from characters where user_id = ${user.id} order by id for update`);
    const one = async (q: ReturnType<typeof sql>) =>
      Number(((await tx.execute(q)) as unknown as { n: number }[])[0]?.n ?? 0);
    const characters = await one(sql`select count(*)::int as n from characters where user_id = ${user.id}`);
    const photos = await one(sql`select count(*)::int as n from character_photos p join characters c on c.id = p.character_id
                                  where c.user_id = ${user.id}`);
    const generations = await one(sql`select count(*)::int as n from generations where user_id = ${user.id}`);
    const images = await one(sql`select count(*)::int as n from generation_images i join generations g on g.id = i.generation_id
                                  where g.user_id = ${user.id}`);
    const jobs = await one(sql`
      with gone as (
        delete from jobs
         where payload->>'generationId' in (select id::text from generations where user_id = ${user.id})
            or payload->>'characterId' in (select id::text from characters where user_id = ${user.id})
            or payload->>'videoId' in (select id::text from videos where user_id = ${user.id})
            or (type = 'face_compare' and payload->>'userId' = ${user.id})
        returning 1)
      select count(*)::int as n from gone`);
    await tx.execute(sql`delete from verification where identifier = ${user.email} or value = ${user.id}`);
    await tx.execute(sql`delete from "user" where id = ${user.id}`);
    return { characters, photos, generations, images, jobs };
  });

  // Pass 2 (best effort): a worker may have uploaded an image while the transaction ran.
  const pass2 = await deleteFiles(st, prefix, requestId, retryDelayMs);
  let left = 0;
  try {
    left = await st.countPrefix(prefix);
  } catch {
    left = pass2.ok ? 0 : 1;
  }
  const filesPending = left > 0;
  return { deleted: { ...counts, objects: pass1.deleted + pass2.deleted }, filesPending };
}
