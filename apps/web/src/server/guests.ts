/**
 * "Try it free": a visitor makes ONE image without an account (Better Auth's anonymous plugin, server/auth.ts).
 *
 * - A guest is a real user row with is_anonymous = true and a session cookie. Every /api/v1 write refuses guests
 *   with 403 SIGN_UP_REQUIRED unless the route opts in (authed(..., { guests: true }) in server/http.ts): the image
 *   generation and the hidden "One photo" character (create, photo upload and check, delete).
 * - Caps (code constants in guards.ts): 1 image per guest, 1 guest image per client IP per UTC day, 30 guest images
 *   per UTC day site-wide. All three answer 403 SIGN_UP_REQUIRED: signing up is the way past them.
 * - Signing up (or signing in) while a guest moves the guest's data to the account: moveGuestData, called from the
 *   plugin's onLinkAccount before the plugin deletes the guest user.
 * - Guests never linked are deleted after 24 h by the Modal sweep (ai_worker/worker .../cloud/sweep.py, step
 *   `guests`); their files go with the daily orphan pass (files of users that no longer exist).
 */
import { createHmac } from "node:crypto";
import { getIP } from "better-auth/api";
import { sql } from "drizzle-orm";
import { auth } from "./auth";
import { db } from "./db";
import { env } from "./env";
import { ApiError } from "./http";
import { log } from "./log";
import { GUEST_IMAGES_PER_DAY, GUEST_IMAGES_PER_GUEST, GUEST_IMAGES_PER_IP_PER_DAY } from "./guards";
import { copyObject, deleteObject, keys, listKeys } from "./storage";

export const SIGN_UP_TITLE = "Sign up required";

export const GUEST_DETAIL = {
  action: "Sign up to do this. Guests can make one free image.",
  used: "You have made your free image. Sign up to keep it and make more.",
  ip: "A free image was already made from this network today. Sign up to make more.",
  site: "Today's free images are all used up. Sign up to keep creating.",
  characters: "Guests can use one photo. Sign up to add characters.",
  photos: "Guests can add one photo. Sign up to add more.",
} as const;

export function signUpRequired(detail: string = GUEST_DETAIL.action): ApiError {
  return new ApiError(403, "SIGN_UP_REQUIRED", SIGN_UP_TITLE, detail);
}

/**
 * A keyed hash of the client IP (the same IP Better Auth's rate limiter uses: getIP with this app's options).
 * The raw IP is never stored. No IP (no x-forwarded-for in production): every such request shares one bucket.
 */
export async function guestIpHash(req: Request): Promise<string> {
  const ip = getIP(req, (await auth.$context).options) ?? "unknown";
  return createHmac("sha256", env().BETTER_AUTH_SECRET).update(`guest-ip:${ip}`).digest("hex").slice(0, 32);
}

type Exec = Pick<typeof db, "execute">;
const count = async (exec: Exec, q: ReturnType<typeof sql>) =>
  Number(((await exec.execute(q)) as unknown as { n: number }[])[0]?.n ?? 0);
const TODAY = sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`;
const LIVE = sql`status in ('queued', 'running', 'succeeded')`;

/**
 * The guest caps, inside the generation's transaction. One global lock: guest generations are few, and the per-IP
 * and site-wide counts must not let two parallel requests through together.
 */
export async function assertGuestCanGenerate(tx: Exec, userId: string, ipHash: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('guest-generations'))`);
  const mine = await count(tx, sql`select count(*)::int as n from generations where user_id = ${userId} and ${LIVE}`);
  if (mine >= GUEST_IMAGES_PER_GUEST) throw signUpRequired(GUEST_DETAIL.used);
  const ip = await count(
    tx,
    sql`select count(*)::int as n from generations where guest_ip_hash = ${ipHash} and created_at >= ${TODAY} and ${LIVE}`,
  );
  if (ip >= GUEST_IMAGES_PER_IP_PER_DAY) throw signUpRequired(GUEST_DETAIL.ip);
  const site = await count(
    tx,
    sql`select count(*)::int as n from generations where guest_ip_hash is not null and created_at >= ${TODAY} and ${LIVE}`,
  );
  if (site >= GUEST_IMAGES_PER_DAY) throw signUpRequired(GUEST_DETAIL.site);
}

/**
 * The guest signed up or signed in: everything of `guestId` becomes `userId`'s, before Better Auth deletes the guest.
 * 1. Files: each object under u/{guestId}/ is copied to u/{userId}/ (a guest has a handful at most).
 * 2. One transaction: characters (a clashing name gets " (guest xxxx)"), generations, videos and usage rows change
 *    owner; when every copy worked, the stored keys point at the copies.
 * 3. The old objects are deleted (best effort). If a copy failed, the keys and files stay where they were; the
 *    orphan pass keeps files whose row still exists, so nothing is lost.
 * Never throws: a failure is logged and the sign-up still succeeds.
 */
export async function moveGuestData(guestId: string, userId: string): Promise<void> {
  if (!guestId || !userId || guestId === userId) return;
  const from = keys.userPrefix(guestId);
  const to = keys.userPrefix(userId);
  const copied: string[] = [];
  let allCopied = false;
  try {
    const found = await listKeys(from);
    for (const k of found) {
      await copyObject(k, to + k.slice(from.length));
      copied.push(k);
    }
    allCopied = true;
  } catch (e) {
    log.warn("guest_files_copy_failed", { guestId, userId, copied: copied.length, err: String(e) });
  }
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        update characters c set name = left(c.name, 46) || ' (guest ' || left(c.id::text, 4) || ')'
         where c.user_id = ${guestId}
           and exists (select 1 from characters x where x.user_id = ${userId} and x.name = c.name)`);
      await tx.execute(sql`update characters set user_id = ${userId} where user_id = ${guestId}`);
      await tx.execute(sql`update generations set user_id = ${userId} where user_id = ${guestId}`);
      await tx.execute(sql`update videos set user_id = ${userId} where user_id = ${guestId}`);
      await tx.execute(sql`update usage_events set user_id = ${userId} where user_id = ${guestId}`);
      if (!allCopied) return;
      const n = from.length + 1;
      const moved = (col: ReturnType<typeof sql>) => sql`${to} || substr(${col}, ${n})`;
      await tx.execute(sql`
        update character_photos p set storage_key = ${moved(sql`p.storage_key`)}
          from characters c where c.id = p.character_id and c.user_id = ${userId} and starts_with(p.storage_key, ${from})`);
      await tx.execute(sql`
        update generation_images i
           set storage_key = case when starts_with(i.storage_key, ${from}) then ${moved(sql`i.storage_key`)} else i.storage_key end,
               thumb_key = case when starts_with(i.thumb_key, ${from}) then ${moved(sql`i.thumb_key`)} else i.thumb_key end
          from generations g
         where g.id = i.generation_id and g.user_id = ${userId}
           and (starts_with(i.storage_key, ${from}) or starts_with(i.thumb_key, ${from}))`);
    });
  } catch (e) {
    log.error("guest_link_move_failed", { guestId, userId, err: String(e) });
    return;
  }
  // Old objects go only when the rows point at the copies.
  for (const k of allCopied ? copied : []) {
    try {
      await deleteObject(k);
    } catch {
      // left for the orphan pass (its user is gone once Better Auth deletes the guest)
    }
  }
  log.info("guest_linked", { guestId, userId, files: copied.length });
}
