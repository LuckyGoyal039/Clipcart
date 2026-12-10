/**
 * The cloud capacity gate: can new cloud work start now? One small query (DB clock), memoized for 10 s per
 * server instance. Used by GET /me (`capacity`, so the UI can disable Generate BEFORE the form is filled),
 * the worker badge and POST /generations (the same rules, checked again inside the request).
 *
 * Rules, first match wins:
 *  - paused_owner   the owner's kill switch (`ops pause`): the Modal sweep writes worker_heartbeats row
 *                   `modal:control` as paused with info.pausedReason = 'killed'
 *  - unavailable    the cloud GPU failed to load its models (reason 'breaker_open'); clears by itself
 *  - paused_budget  this month's spend >= MONTHLY_BUDGET_USD, or today's >= DAILY_BUDGET_USD (every
 *                   usage_events row: the same sums as the Modal worker's gate)
 * The control row counts only while fresh (the sweep runs every 30 min in prod, 120 min in dev).
 * Any DB error reads as "ok" (logged): the request paths still check the budget on their own.
 */
import { sql } from "drizzle-orm";
import type { Capacity } from "@/lib/api-types";
import { OK, decideCapacity } from "@/lib/capacity-rule";

export { talkingReserveUsd, videoReserveUsd } from "@/lib/capacity-rule";
import { db } from "./db";
import { env } from "./env";
import { ApiError } from "./http";
import { log } from "./log";

export const CONTROL_WORKER_ID = "modal:control";
/** A control row older than this is ignored (2 sweeps of the slowest stage + slack). */
export const CONTROL_FRESH_S = 5 * 3600;
const MEMO_MS = 10_000;

type Exec = { execute: typeof db.execute };
type Row = { today: string; month: string; control_state: string | null; control_reason: string | null };

let memo: { at: number; value: Capacity } | null = null;

async function readInputs(ex: Exec) {
  const rows = (await ex.execute(sql`
    select
      (select coalesce(sum(cost_usd), 0)::text from usage_events
        where created_at >= (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')) as today,
      (select coalesce(sum(cost_usd), 0)::text from usage_events
        where created_at >= (date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')) as month,
      c.state as control_state, c.info->>'pausedReason' as control_reason
    from (select 1) one
    left join worker_heartbeats c
      on c.worker_id = ${CONTROL_WORKER_ID}
     and c.last_seen_at > now() - make_interval(secs => ${CONTROL_FRESH_S})`)) as unknown as Row[];
  const r = rows[0];
  return {
    today: Number(r?.today ?? 0),
    month: Number(r?.month ?? 0),
    controlState: r?.control_state ?? null,
    controlReason: r?.control_reason ?? null,
  };
}

/** The gate now (memoized 10 s). Never throws. */
export async function getCapacity(now = Date.now()): Promise<Capacity> {
  if (memo && now - memo.at < MEMO_MS) return memo.value;
  let value: Capacity;
  try {
    const e = env();
    value = decideCapacity(await readInputs(db), { daily: e.DAILY_BUDGET_USD, monthly: e.MONTHLY_BUDGET_USD }, new Date(now));
  } catch (err) {
    log.warn("capacity_check_failed", { err: err instanceof Error ? err.name : "unknown" });
    value = OK;
  }
  memo = { at: now, value };
  return value;
}

/**
 * Throws the API error for a closed gate (no memo: read inside the request's transaction).
 * 429 GLOBAL_MONTHLY_BUDGET / GLOBAL_DAILY_BUDGET with Retry-After; 503 SERVICE_PAUSED for the owner's pause
 * and for an unavailable cloud GPU.
 */
export async function assertCapacity(ex: Exec, now = new Date(), reserveUsd = 0): Promise<void> {
  const e = env();
  const inputs = await readInputs(ex);
  // A reserve (videos: VIDEO_RESERVE_USD, talking videos: TALKING_RESERVE_USD) must still fit under both budgets, so a costly job never starts on the
  // last cents and runs far past the budget.
  const cap = decideCapacity({ ...inputs, today: inputs.today + reserveUsd, month: inputs.month + reserveUsd },
    { daily: e.DAILY_BUDGET_USD, monthly: e.MONTHLY_BUDGET_USD }, now);
  if (cap.state === "ok") return;
  if (cap.state === "paused_budget") {
    const retry = String(Math.max(1, Math.ceil((Date.parse(cap.resetsAt!) - now.getTime()) / 1000)));
    if (cap.budget === "monthly") {
      throw new ApiError(429, "GLOBAL_MONTHLY_BUDGET", "Monthly budget used up", cap.message!, { resetsAt: cap.resetsAt }, { "Retry-After": retry });
    }
    throw new ApiError(429, "GLOBAL_DAILY_BUDGET", "Daily budget used up", cap.message!, { resetsAt: cap.resetsAt }, { "Retry-After": retry });
  }
  throw new ApiError(503, "SERVICE_PAUSED", cap.state === "paused_owner" ? "Paused" : "Cloud GPU unavailable", cap.message!, {
    reason: cap.state,
  }, { "Retry-After": cap.state === "paused_owner" ? "3600" : "900" });
}

/** Tests only. */
export function resetCapacityMemo(): void {
  memo = null;
}
