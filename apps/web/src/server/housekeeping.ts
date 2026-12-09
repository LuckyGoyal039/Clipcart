/**
 * Request-time housekeeping. expireOverdueForUser: when no worker (and so no sweeper) is running, a user's
 * generations would wait forever; this fails the ones a worker would have timed out anyway (same rule and
 * message as the sweeps). Normal case: one tiny EXISTS query. Never throws: a failure is logged and ignored.
 */
import { getDb } from "./db";
import { log } from "./log";
import {
  EXPIRE_OVERDUE_SQL,
  EXPIRE_OVERDUE_VIDEOS_SQL,
  OVERDUE_PRECHECK_SQL,
  VIDEO_OVERDUE_PRECHECK_SQL,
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
