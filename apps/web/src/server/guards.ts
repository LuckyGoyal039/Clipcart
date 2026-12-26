/** App-level cost guards (design §8). The kill switch and the global daily budget come from env. */
import { and, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { faceCompares, generations, jobs, videos } from "@/db/schema";
import { SCRIPT_CAST_PACK, SCRIPT_KEYFRAME_PACK } from "@/lib/script-schemas";
import type { db } from "@/server/db";

export const MAX_ACTIVE_GENERATIONS = 3; // queued + running per user (outside photoshoot packs)
export const MAX_ACTIVE_IMAGES = 8; // sum(numImages) over queued + running per user (outside photoshoot packs)
/** Photoshoot packs (POST /packs) queued or running per user. A pack's 5 generations have this slot instead of the two above. */
export const MAX_ACTIVE_PACKS = 1;
export const MAX_CHARACTERS_PER_USER = 5; // design §8; POST /characters answers 429 CHARACTER_LIMIT past it
/**
 * Images per UTC day, the same for every signed-in user: sum(numImages) of today's queued, running
 * and succeeded generations.
 */
export const DAILY_IMAGE_LIMIT_PER_USER = 50;

/** db itself or a transaction handle. */
type Exec = Pick<typeof db, "select">;

/** Queued + running generations of a user, and the images they will make. A pack's generations are not counted (activePacks). */
export async function activeLoad(exec: Exec, userId: string): Promise<{ generations: number; images: number }> {
  const [row] = await exec
    .select({
      generations: sql<number>`count(*)::int`,
      images: sql<number>`coalesce(sum(${generations.numImages}), 0)::int`,
    })
    .from(generations)
    .where(and(eq(generations.userId, userId), inArray(generations.status, ["queued", "running"]), isNull(generations.packId)));
  return { generations: row?.generations ?? 0, images: row?.images ?? 0 };
}

/**
 * Photoshoot packs of a user with at least one generation still queued or running. A story script's keyframes
 * (SCRIPT_KEYFRAME_PACK) and cast portraits (SCRIPT_CAST_PACK) are packs too, but never take this slot.
 */
export async function activePacks(exec: Exec, userId: string): Promise<number> {
  const [row] = await exec
    .select({ n: sql<number>`count(distinct ${generations.packId})::int` })
    .from(generations)
    .where(
      and(
        eq(generations.userId, userId),
        inArray(generations.status, ["queued", "running"]),
        isNotNull(generations.packId),
        sql`coalesce(${generations.packName}, '') not in (${SCRIPT_KEYFRAME_PACK}, ${SCRIPT_CAST_PACK})`,
      ),
    );
  return row?.n ?? 0;
}

/**
 * Images requested today (UTC) by a user: queued, running and succeeded generations (a partial one
 * counts fully). The day start is computed in the DB and does not depend on the session TimeZone. A story script's
 * scene keyframes (SCRIPT_KEYFRAME_PACK) do not count (the video counts once, against the video cap).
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
        notKeyframe,
      ),
    );
  return row?.n ?? 0;
}

/** SQL condition: the generation is not a story script's scene keyframe (lists, galleries, pickers and caps leave them out). */
export const notKeyframe = sql`${generations.packName} IS DISTINCT FROM ${SCRIPT_KEYFRAME_PACK}`;

/** Seconds until the next 00:00 UTC (at least 1), for Retry-After. */
export function secondsUntilUtcMidnight(now: Date = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

// ---------------------------------------------------------------- videos (V2)
export const MAX_ACTIVE_VIDEOS = 2; // queued + running per user
/** Videos per UTC day per user: today's queued, running and succeeded videos (failed and canceled do not count). */
export const DAILY_VIDEO_LIMIT_PER_USER = 10;

/** Story script videos queued or running at once, per user (each holds a media container for up to an hour). */
export const MAX_ACTIVE_SCRIPTS = 1;

/** Queued + running story script videos of a user. */
export async function activeScripts(exec: Exec, userId: string): Promise<number> {
  const [row] = await exec
    .select({ n: sql<number>`count(*)::int` })
    .from(videos)
    .where(and(eq(videos.userId, userId), eq(videos.kind, "script"), inArray(videos.status, ["queued", "running"])));
  return row?.n ?? 0;
}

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

// ---------------------------------------------------------------- Face match game
export const MAX_ACTIVE_FACE_COMPARES = 1; // waiting + running per user
/** Face compares per UTC day per user: every one started today that did not fail. */
export const DAILY_FACE_COMPARE_LIMIT_PER_USER = 20;

/** Waiting + running face compares of a user, read from their jobs (the job has the compare's id). */
export async function activeFaceCompares(exec: Exec, userId: string): Promise<number> {
  const [row] = await exec
    .select({ n: sql<number>`count(*)::int` })
    .from(faceCompares)
    .innerJoin(jobs, eq(jobs.id, faceCompares.id))
    .where(and(eq(faceCompares.userId, userId), inArray(jobs.status, ["waiting", "running"])));
  return row?.n ?? 0;
}

/** Face compares started today (UTC) that did not fail: the same day start as imagesUsedToday. */
export async function faceComparesToday(exec: Exec, userId: string): Promise<number> {
  const [row] = await exec
    .select({ n: sql<number>`count(*)::int` })
    .from(faceCompares)
    .where(
      and(
        eq(faceCompares.userId, userId),
        inArray(faceCompares.status, ["waiting", "running", "done"]),
        gte(faceCompares.createdAt, sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`),
      ),
    );
  return row?.n ?? 0;
}

// ---------------------------------------------------------------- guests ("Try it free", server/guests.ts)
/** Images one guest can make in total (numImages is forced to 1); a 2nd generation is 403 SIGN_UP_REQUIRED. */
export const GUEST_IMAGES_PER_GUEST = 1;
/** Guest images per client IP per UTC day (a keyed hash of the IP is stored on the generation, never the IP). */
export const GUEST_IMAGES_PER_IP_PER_DAY = 1;
/** Guest images per UTC day across the whole site; past it every guest is asked to sign up. */
export const GUEST_IMAGES_PER_DAY = 30;
/** Characters a guest can have: the hidden "One photo" one. */
export const MAX_GUEST_CHARACTERS = 1;
/** Photos a guest character can hold (One photo uploads exactly one). */
export const MAX_GUEST_PHOTOS = 1;
