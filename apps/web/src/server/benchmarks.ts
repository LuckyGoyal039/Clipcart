/**
 * Public, read-only test-bench results (no login). Only PUBLISHED runs are read, and every row goes
 * through toPublicRun() (lib/leaderboard/public-run.ts), which refuses smoke, dirty, unfinished and
 * non-public summaries and drops anything that is not a committed sample thumbnail.
 *
 * Neon budget: one small indexed query per cache miss. Reads are wrapped in unstable_cache
 * (6 hours, tag "bench"); the API adds CDN headers on top. `CLIPCART_BENCH_CACHE_SECONDS=0`
 * turns the server cache off (used by the e2e run, which seeds and removes runs within seconds).
 */
import { sql } from "drizzle-orm";
import { unstable_cache } from "next/cache";
import { toPublicRun, type StoredRun } from "@/lib/leaderboard/public-run";
import type { BenchmarkRun } from "@/lib/leaderboard/schema";
import { db } from "./db";
import { decodeCursor, encodeCursor } from "./http";
import { log } from "./log";

export const BENCH_TAG = "bench";
export const BENCH_TTL_SECONDS = 21_600;
/** CDN headers for the public API (the page itself is dynamic and reads through the same cache). */
export const BENCH_CACHE_CONTROL = `public, s-maxage=${BENCH_TTL_SECONDS}, stale-while-revalidate=86400`;

type Row = StoredRun & { sortAt: string };

/** Only rows that can possibly be public are read (the publish CHECK constraint says the same). */
const PUBLIC_WHERE = sql`published and status = 'done' and mode in ('quick', 'full') and not git_dirty and summary is not null`;
const SORT_AT = sql`coalesce(finished_at, published_at, created_at)`;

async function selectRuns(where: ReturnType<typeof sql>, limit: number): Promise<Row[]> {
  const res = await db.execute(sql`
    select id, name, mode, status, published, git_dirty as "gitDirty",
           to_char(finished_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "finishedAt",
           to_char(${SORT_AT} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "sortAt",
           summary
    from eval_runs
    where ${PUBLIC_WHERE} and ${where}
    order by ${SORT_AT} desc, id desc
    limit ${limit}`);
  return res as unknown as Row[];
}

function publicOrLog(row: Row): BenchmarkRun | null {
  const r = toPublicRun(row);
  if (!r.ok) {
    log.warn("bench_run_refused", { runId: row.id, reason: r.reason });
    return null;
  }
  return r.run;
}

function cached<A extends unknown[], R>(fn: (...a: A) => Promise<R>, key: string): (...a: A) => Promise<R> {
  const off = () => process.env.CLIPCART_BENCH_CACHE_SECONDS === "0";
  const wrapped = unstable_cache(fn, ["bench", key], { revalidate: BENCH_TTL_SECONDS, tags: [BENCH_TAG] });
  return (...a: A) => (off() ? fn(...a) : wrapped(...a));
}

/** The newest published run, or null. */
export const getLatestPublishedRun = cached(async (): Promise<BenchmarkRun | null> => {
  // A few rows, in case the newest one has a summary the page refuses (it is logged and skipped).
  for (const row of await selectRuns(sql`true`, 5)) {
    const run = publicOrLog(row);
    if (run) return run;
  }
  return null;
}, "latest");

/** One published run by id (the caller checks the uuid before calling), or null. */
export const getPublishedRun = cached(async (id: string): Promise<BenchmarkRun | null> => {
  const [row] = await selectRuns(sql`id = ${id}::uuid`, 1);
  return row ? publicOrLog(row) : null;
}, "run");

/** Newest first, keyset-paginated on (finished_at, id). Refused rows are skipped. */
export const listPublishedRuns = cached(
  async (limit: number, cursor: string | null): Promise<{ data: BenchmarkRun[]; nextCursor: string | null }> => {
    const cur = decodeCursor(cursor ?? undefined);
    const where = cur
      ? sql`(date_trunc('milliseconds', ${SORT_AT}) < ${cur.t}::timestamptz
             or (date_trunc('milliseconds', ${SORT_AT}) = ${cur.t}::timestamptz and id < ${cur.id}::uuid))`
      : sql`true`;
    const rows = await selectRuns(where, limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = rows.length > limit && last ? encodeCursor(new Date(last.sortAt), last.id) : null;
    return { data: page.map(publicOrLog).filter((r): r is BenchmarkRun => r !== null), nextCursor };
  },
  "list",
);

/** True for "the tables are not there yet" and other expected outages the page degrades on. */
export function describeDbError(e: unknown): string {
  const code = (e as { code?: string } | null)?.code;
  if (code === "42P01") return "missing_table";
  if (e instanceof Error && /env is invalid or missing/i.test(e.message)) return "missing_env";
  return "db_error";
}
