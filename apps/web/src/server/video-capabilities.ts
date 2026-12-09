/**
 * The video capabilities of the live workers (V3): one small query on worker_heartbeats (DB clock), memoized for
 * 15 s per server instance like server/worker-status.ts. Any error (including the table not existing) reads as the
 * default set and is logged. Rows whose worker_id starts with "test:" are ignored. Raw heartbeat data (host, worker
 * id) never leaves this module: only the resolved capabilities do.
 */
import { sql } from "drizzle-orm";
import { DEFAULT_VIDEO_CAPABILITIES, resolveVideoCapabilities, type VideoCapabilities } from "@/lib/video-capabilities";
import { db } from "./db";
import { log } from "./log";

const MEMO_MS = 15_000;
let memo: { at: number; value: VideoCapabilities } | null = null;

type Row = { worker_id: string; kind: string; state: string; job_types: string[] | null; info: unknown; age_s: number };

export async function getVideoCapabilities(now = Date.now()): Promise<VideoCapabilities> {
  if (memo && now - memo.at < MEMO_MS) return memo.value;
  let value: VideoCapabilities;
  try {
    const rows = (await db.execute(sql`
      select worker_id, kind, state, job_types, info, extract(epoch from now() - last_seen_at)::int as age_s
        from worker_heartbeats
       where last_seen_at > now() - interval '10 minutes' and worker_id not like 'test:%'
         and 'generate_video' = any(job_types)
       order by last_seen_at desc
       limit 20`)) as unknown as Row[];
    value = resolveVideoCapabilities(
      rows.map((r) => ({ workerId: r.worker_id, kind: r.kind, state: r.state, jobTypes: r.job_types ?? [], info: r.info, ageS: Number(r.age_s) })),
    );
  } catch (e) {
    const code = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
    log.warn("video_capabilities_failed", { code: code ?? null, err: code === "42P01" ? "worker_heartbeats is missing" : String(e) });
    value = DEFAULT_VIDEO_CAPABILITIES;
  }
  memo = { at: now, value };
  return value;
}
