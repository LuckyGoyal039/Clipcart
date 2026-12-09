/** App-level cost guards (design §8). The kill switch and the global daily budget come from env. */
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { generations, videos } from "@/db/schema";
import type { db } from "@/server/db";

export const MAX_ACTIVE_GENERATIONS = 3; // queued + running per user
export const MAX_ACTIVE_IMAGES = 8; // sum(numImages) over queued + running per user
export const MAX_CHARACTERS_PER_USER = 5; // design §8; POST /characters answers 429 CHARACTER_LIMIT past it
/**
 * Images per UTC day, the same for every signed-in user: sum(numImages) of today's queued, running
 * and succeeded generations.
 */
export const DAILY_IMAGE_LIMIT_PER_USER = 50;

/** db itself or a transaction handle. */
type Exec = Pick<typeof db, "select">;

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

// ---------------------------------------------------------------- videos (V2)
export const MAX_ACTIVE_VIDEOS = 2; // queued + running per user
/** Videos per UTC day per user: today's queued, running and succeeded videos (failed and canceled do not count). */
export const DAILY_VIDEO_LIMIT_PER_USER = 10;

/** Queued + running videos of a user. */
export async function activeVideos(exec: Exec, userId: string): Promise<number> {
  const [row] = await exec
    .select({ n: sql<number>`count(*)::int` })
    .from(videos)
    .where(and(eq(videos.userId, userId), inArray(videos.status, ["queued", "running"])));
  return row?.n ?? 0;
}

/** Videos requested today (UTC): the same day start as imagesUsedToday. */
export async function videosUsedToday(exec: Exec, userId: string): Promise<number> {
  const [row] = await exec
    .select({ n: sql<number>`count(*)::int` })
    .from(videos)
    .where(
      and(
        eq(videos.userId, userId),
        inArray(videos.status, ["queued", "running", "succeeded"]),
        gte(videos.createdAt, sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`),
      ),
    );
  return row?.n ?? 0;
}
