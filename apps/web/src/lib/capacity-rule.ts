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

/** What one queued video reserves (see VIDEO_RESERVE_USD in env.ts). */
export function videoReserveUsd(e: { VIDEO_RESERVE_USD?: number; CLIPCART_VIDEO_ENGINE?: string }): number {
  if (e.VIDEO_RESERVE_USD !== undefined) return e.VIDEO_RESERVE_USD;
  return e.CLIPCART_VIDEO_ENGINE === "ltx_modal" ? LTX_VIDEO_RESERVE_USD : DEFAULT_VIDEO_RESERVE_USD;
}

/** One worst-case ltx_modal clip: the remote L4 call at its cap plus the media pool's CPU job (python costs.py). */
export const LTX_VIDEO_RESERVE_USD = 0.3;
export const DEFAULT_VIDEO_RESERVE_USD = 0.1;

/** What one queued talking video reserves (see TALKING_RESERVE_USD in env.ts). */
export function talkingReserveUsd(e: { TALKING_RESERVE_USD?: number; CLIPCART_TALKING_ENGINE?: string }): number {
  if (e.TALKING_RESERVE_USD !== undefined) return e.TALKING_RESERVE_USD;
  return e.CLIPCART_TALKING_ENGINE === "ditto_modal" ? DITTO_TALKING_RESERVE_USD : DEFAULT_TALKING_RESERVE_USD;
}

/**
 * One worst-case ditto_modal clip (180 s of speech): Ditto's L4 at its 1260 s cap + idle tail (about $0.39), Kokoro
 * (about $0.015) and the media pool's 1200 s CPU job (about $0.04). The worker's own reserve is the same sum (costs.py).
 */
export const DITTO_TALKING_RESERVE_USD = 0.45;
export const DEFAULT_TALKING_RESERVE_USD = 0.1;

/**
 * What one image of a photoshoot pack reserves under the budgets when the pack is queued (5 images at once): about an
 * L4 minute per image with slack. A single Create image reserves nothing (it starts one job, like before packs).
 */
export const PACK_IMAGE_RESERVE_USD = 0.01;
