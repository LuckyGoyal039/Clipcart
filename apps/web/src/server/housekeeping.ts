/**
 * Request-time housekeeping. expireOverdueForUser: when no worker (and so no sweeper) is running, a user's
 * generations would wait forever; this fails the ones a worker would have timed out anyway (same rule and
 * message as the sweeps). Normal case: one tiny EXISTS query. Never throws: a failure is logged and ignored.
 */
import { getDb } from "./db";
import { log } from "./log";
import {
  ANALYZE_OVERDUE_PRECHECK_SQL,
  EXPIRE_OVERDUE_ANALYZE_SQL,
  EXPIRE_OVERDUE_FACE_COMPARES_SQL,
  EXPIRE_OVERDUE_SQL,
  EXPIRE_OVERDUE_VIDEOS_SQL,
  OVERDUE_PRECHECK_SQL,
  VIDEO_OVERDUE_PRECHECK_SQL,
  expireAnalyzeParams,
  expireFaceCompareParams,
  expireParams,
  expireVideoParams,
} from "./overdue-sql";

type Client = { unsafe: (q: string, params?: unknown[]) => Promise<Record<string, unknown>[]> };

export async function expireOverdueForUser(userId: string, requestId?: string): Promise<number> {
  try {
    // The raw postgres-js client (not through the `db` proxy, which binds functions and so hides `.unsafe`).
    const client = (getDb() as unknown as { $client: Client }).$client;
    const [pre] = await client.unsafe(OVERDUE_PRECHECK_SQL, [userId]);
    if (!pre?.due) return 0;
    const rows = await client.unsafe(EXPIRE_OVERDUE_SQL, expireParams(userId));
    if (rows.length) log.info("overdue_expired", { requestId, userId, generations: rows.length });
    return rows.length;
  } catch (e) {
    log.warn("overdue_expiry_failed", { requestId, userId, err: String(e) });
    return 0;
  }
}

/** The same for videos (generate_video jobs). Never throws. */
export async function expireOverdueVideosForUser(userId: string, requestId?: string): Promise<number> {
  try {
    const client = (getDb() as unknown as { $client: Client }).$client;
    const [pre] = await client.unsafe(VIDEO_OVERDUE_PRECHECK_SQL, [userId]);
    if (!pre?.due) return 0;
    const rows = await client.unsafe(EXPIRE_OVERDUE_VIDEOS_SQL, expireVideoParams(userId));
    if (rows.length) log.info("overdue_videos_expired", { requestId, userId, videos: rows.length });
    return rows.length;
  } catch (e) {
    log.warn("overdue_video_expiry_failed", { requestId, userId, err: String(e) });
    return 0;
  }
}

/**
 * A character's photo check that waited 30 minutes for a worker fails, and its photos show "Check failed" with
 * Re-check (TIMEOUT) instead of "being checked" forever. Runs on the character and photo-list reads.
 */
export async function expireOverdueAnalysis(characterId: string, requestId?: string): Promise<number> {
  try {
    const client = (getDb() as unknown as { $client: Client }).$client;
    const [pre] = await client.unsafe(ANALYZE_OVERDUE_PRECHECK_SQL, [characterId]);
    if (!pre?.due) return 0;
    const rows = await client.unsafe(EXPIRE_OVERDUE_ANALYZE_SQL, expireAnalyzeParams(characterId));
    if (rows.length) log.info("overdue_photo_checks_expired", { requestId, characterId, photos: rows.length });
    return rows.length;
  } catch (e) {
    log.warn("overdue_photo_check_expiry_failed", { requestId, characterId, err: String(e) });
    return 0;
  }
}

/** A face compare whose job waited 30 minutes for a worker fails (TIMEOUT). Runs on face compare reads and creates. */
export async function expireOverdueFaceCompares(userId: string, requestId?: string): Promise<number> {
  try {
    const client = (getDb() as unknown as { $client: Client }).$client;
    const rows = await client.unsafe(EXPIRE_OVERDUE_FACE_COMPARES_SQL, expireFaceCompareParams(userId));
    if (rows.length) log.info("overdue_face_compares_expired", { requestId, userId, compares: rows.length });
    return rows.length;
  } catch (e) {
    log.warn("overdue_face_compare_expiry_failed", { requestId, userId, err: String(e) });
    return 0;
  }
}
