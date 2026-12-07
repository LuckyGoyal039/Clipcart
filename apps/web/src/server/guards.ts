/** App-level cost guards (design §8). The kill switch and allowlist come from env. */
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { generations } from "@/db/schema";
import type { Me } from "@/lib/api-types";
import type { db } from "@/server/db";
import { env, isEmailAllowed } from "@/server/env";

export const MAX_ACTIVE_GENERATIONS = 3; // queued + running per user
export const MAX_ACTIVE_IMAGES = 8; // sum(numImages) over queued + running per user
/** Images per UTC day: sum(numImages) of today's queued, running and succeeded generations. */
export const DAILY_IMAGE_LIMIT: Record<Me["tier"], number> = { owner: 50, invited: 50, demo: 5 };

/** db itself or a transaction handle. */
type Exec = Pick<typeof db, "select">;

/** owner = first allowlist entry; invited = anyone else the allowlist lets generate. */
export function userTier(email: string): Me["tier"] {
  const e = env();
  const allowed = isEmailAllowed(email);
  return e.ALLOWED_EMAILS[0] === email.toLowerCase() ? "owner" : allowed ? "invited" : "demo";
}

/** Queued + running generations of a user, and the images they will make. */
export async function activeLoad(exec: Exec, userId: string): Promise<{ generations: number; images: number }> {
  const [row] = await exec
    .select({
      generations: sql<number>`count(*)::int`,
      images: sql<number>`coalesce(sum(${generations.numImages}), 0)::int`,
    })
    .from(generations)
    .where(and(eq(generations.userId, userId), inArray(generations.status, ["queued", "running"])));
  return { generations: row?.generations ?? 0, images: row?.images ?? 0 };
}

/**
 * Images requested today (UTC) by a user: queued, running and succeeded generations (a partial one
 * counts fully). The day start is computed in the DB and does not depend on the session TimeZone.
 */
export async function imagesUsedToday(exec: Exec, userId: string): Promise<number> {
  const [row] = await exec
    .select({ n: sql<number>`coalesce(sum(${generations.numImages}), 0)::int` })
    .from(generations)
    .where(
      and(
        eq(generations.userId, userId),
        inArray(generations.status, ["queued", "running", "succeeded"]),
        gte(generations.createdAt, sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`),
      ),
    );
  return row?.n ?? 0;
}

/** Seconds until the next 00:00 UTC (at least 1), for Retry-After. */
export function secondsUntilUtcMidnight(now: Date = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}
