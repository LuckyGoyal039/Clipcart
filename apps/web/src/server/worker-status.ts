/**
 * The cloud GPU badge (modal mode): the capacity gate, then the freshest heartbeat of a Modal GPU container
 * (kind 'modal'); none = "on_demand". Local mode (being retired): is a laptop GPU worker running?
 * One small query on worker_heartbeats (DB clock, so no clock skew), memoized for 15 s
 * per server instance. Any error (including the table not existing yet) reads as "offline" and is logged.
 * Rows whose worker_id starts with "test:" are ignored, so a test heartbeat can never show "online" to users.
 */
import { sql } from "drizzle-orm";
import { computeWorkerStatus, type HeartbeatRow, type WorkerMode, type WorkerState } from "@/lib/worker-status";
import { getCapacity } from "./capacity";
import { db } from "./db";
import { log } from "./log";
import { workerMode } from "./wake";

export type WorkerStatus = { mode: WorkerMode; state: WorkerState; lastSeenAt: string | null };

const MEMO_MS = 15_000;
let memo: { at: number; value: WorkerStatus } | null = null;

type Row = { state: string; kind: string; job_types: string[] | null; age_s: number; last_seen_at: Date | string };

export async function getWorkerStatus(now = Date.now()): Promise<WorkerStatus> {
  if (memo && now - memo.at < MEMO_MS) return memo.value;
  const mode = workerMode();
  let value: WorkerStatus;
  if (mode === "modal") {
    try {
      const [capacity, rows] = await Promise.all([
        getCapacity(now),
        db.execute(sql`
          select state, kind, job_types, extract(epoch from now() - last_seen_at)::int as age_s, last_seen_at
            from worker_heartbeats
           where kind = 'modal' and worker_id <> 'modal:control' and last_seen_at > now() - interval '10 minutes'
           order by last_seen_at desc
           limit 20`) as unknown as Promise<Row[]>,
      ]);
      const hb: HeartbeatRow[] = rows.map((r) => ({ state: r.state, kind: r.kind, jobTypes: r.job_types ?? [], ageS: Number(r.age_s) }));
      const counted = rows.find((r) => (r.job_types ?? []).includes("generate"));
      value = {
        mode,
        state: computeWorkerStatus(hb, mode, capacity.state),
        lastSeenAt: counted ? new Date(counted.last_seen_at).toISOString() : null,
      };
    } catch (e) {
      log.warn("worker_status_failed", { err: String(e) });
      value = { mode, state: "on_demand", lastSeenAt: null };
    }
  } else {
    try {
      const rows = (await db.execute(sql`
        select state, kind, job_types, extract(epoch from now() - last_seen_at)::int as age_s, last_seen_at
          from worker_heartbeats
         where last_seen_at > now() - interval '10 minutes' and worker_id not like 'test:%'
         order by last_seen_at desc
         limit 20`)) as unknown as Row[];
      const hb: HeartbeatRow[] = rows.map((r) => ({
        state: r.state,
        kind: r.kind,
        jobTypes: r.job_types ?? [],
        ageS: Number(r.age_s),
      }));
      const counted = rows.find((r) => r.kind === "local" && (r.job_types ?? []).includes("generate"));
      value = {
        mode,
        state: computeWorkerStatus(hb, mode),
        lastSeenAt: counted ? new Date(counted.last_seen_at).toISOString() : null,
      };
    } catch (e) {
      const code = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
      log.warn("worker_status_failed", { code: code ?? null, err: code === "42P01" ? "worker_heartbeats is missing" : String(e) });
      value = { mode, state: "offline", lastSeenAt: null };
    }
  }
  memo = { at: now, value };
  return value;
}
