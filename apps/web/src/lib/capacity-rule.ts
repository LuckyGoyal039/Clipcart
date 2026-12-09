/**
 * Pure rule of the cloud capacity gate (no server imports, so tests and the browser can use it).
 * server/capacity.ts feeds it today's and this month's spend and the Modal control row.
 */
import type { Capacity } from "./api-types";

export const OK: Capacity = { state: "ok", budget: null, resetsAt: null, message: null };

export function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

export function nextUtcMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/** Pure: the gate from the sums and the control row. */
export function decideCapacity(
  input: { today: number; month: number; controlState: string | null; controlReason: string | null },
  budgets: { daily: number; monthly: number },
  now: Date,
): Capacity {
  if (input.controlState === "paused" && input.controlReason === "killed") {
    return { state: "paused_owner", budget: null, resetsAt: null, message: "Image making is paused by the site owner for now." };
  }
  if (input.controlState === "paused" && input.controlReason === "breaker_open") {
    return {
      state: "unavailable",
      budget: null,
      resetsAt: null,
      message: "The cloud GPU cannot start right now. Try again in about 15 minutes.",
    };
  }
  if (input.month >= budgets.monthly) {
    const at = nextUtcMonth(now);
    return {
      state: "paused_budget",
      budget: "monthly",
      resetsAt: at.toISOString(),
      message: `This month's cloud GPU budget is used up. It resets on ${at.toISOString().slice(0, 10)} (00:00 UTC).`,
    };
  }
  if (input.today >= budgets.daily) {
    return {
      state: "paused_budget",
      budget: "daily",
      resetsAt: nextUtcMidnight(now).toISOString(),
      message: "Today's cloud GPU budget is used up. It resets at 00:00 UTC.",
    };
  }
  return OK;
}

