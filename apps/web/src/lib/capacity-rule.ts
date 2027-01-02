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
export const LTX_VIDEO_RESERVE_USD = 0.33;
export const DEFAULT_VIDEO_RESERVE_USD = 0.1;

/** What one queued talking video reserves (see TALKING_RESERVE_USD in env.ts). */
export function talkingReserveUsd(e: { TALKING_RESERVE_USD?: number; CLIPCART_TALKING_ENGINE?: string }): number {
  if (e.TALKING_RESERVE_USD !== undefined) return e.TALKING_RESERVE_USD;
  return e.CLIPCART_TALKING_ENGINE === "ditto_modal" ? DITTO_TALKING_RESERVE_USD : DEFAULT_TALKING_RESERVE_USD;
}

/**
 * One worst-case ditto_modal clip (180 s of speech): Ditto's L4 at its 1260 s cap + idle tail (about $0.39), Kokoro
 * (about $0.015) and the media pool's 1200 s CPU job (8 GiB, about $0.05). The worker's own reserve is the same sum (costs.py).
 */
export const DITTO_TALKING_RESERVE_USD = 0.46;
export const DEFAULT_TALKING_RESERVE_USD = 0.1;

/**
 * Long story: what each scene after the first reserves. A story's first scene reserves one full video reserve (a cold
 * start and its cap); every later clip runs on a warm engine: a 5 s ltx_modal clip is about 25-40 s of L4 at
 * $0.00033/s plus a share of the retries, so 3 cents; other engines are CPU only.
 */
export const LTX_STORY_SCENE_RESERVE_USD = 0.03;
export const DEFAULT_STORY_SCENE_RESERVE_USD = 0.005;
/** A story's voiceover is Kokoro only (never Ditto): about 2 minutes of CPU at most, with slack. */
export const STORY_VOICE_RESERVE_USD = 0.05;

/** What each story scene after the first reserves: the engine's warm-clip reserve, never more than a whole video. */
export function storySceneReserveUsd(e: { VIDEO_RESERVE_USD?: number; CLIPCART_VIDEO_ENGINE?: string }): number {
  return Math.min(videoReserveUsd(e), e.CLIPCART_VIDEO_ENGINE === "ltx_modal" ? LTX_STORY_SCENE_RESERVE_USD : DEFAULT_STORY_SCENE_RESERVE_USD);
}

/**
 * What one story of n scenes reserves (queued or running): one video reserve, one scene reserve per later scene, and
 * the voiceover's. 36 ltx_modal scenes with a voiceover = 0.33 + 35 x 0.03 + 0.05 = $1.43. A scene never reserves
 * more than a whole video and the voiceover never more than a talking video (when the owner lowers those reserves).
 */
export function storyReserveUsdOf(
  e: { VIDEO_RESERVE_USD?: number; CLIPCART_VIDEO_ENGINE?: string; TALKING_RESERVE_USD?: number; CLIPCART_TALKING_ENGINE?: string },
  scenes: number,
  voiced: boolean,
): number {
  const clip = videoReserveUsd(e);
  const scene = storySceneReserveUsd(e);
  const voice = Math.min(talkingReserveUsd(e), STORY_VOICE_RESERVE_USD);
  return clip + Math.max(0, scenes - 1) * scene + (voiced ? voice : 0);
}

/**
 * What one image of a photoshoot pack reserves under the budgets when the pack is queued (5 images at once): about an
 * L4 minute per image with slack. A single Create image reserves nothing (it starts one job, like before packs).
 */
export const PACK_IMAGE_RESERVE_USD = 0.01;

/**
 * What one story script reserves (queued or running): a story's reserve for its scenes (voiced: the worker speaks every
 * dialogue line) plus a pack image's reserve per keyframe setup, never more than a scene's each. 144 ltx_modal scenes
 * with 36 setups = 0.33 + 143 x 0.03 + 0.05 + 36 x 0.01 = $5.03 (the lip-sync and cold starts run inside the scene
 * reserve's slack and the daily budget). With CI's reserves (0.01 each) the largest script stays under $1.00.
 */
export function scriptReserveUsdOf(
  e: { VIDEO_RESERVE_USD?: number; CLIPCART_VIDEO_ENGINE?: string; TALKING_RESERVE_USD?: number; CLIPCART_TALKING_ENGINE?: string },
  scenes: number,
  setups: number,
  model?: string | null,
): number {
  const pictures = Math.max(0, setups) * Math.min(storySceneReserveUsd(e), PACK_IMAGE_RESERVE_USD);
  const big = model ? BIG_MODEL_RESERVE_USD[model] : undefined;
  if (big && e.VIDEO_RESERVE_USD === undefined && e.CLIPCART_VIDEO_ENGINE === "ltx_modal") {
    const voice = Math.min(talkingReserveUsd(e), STORY_VOICE_RESERVE_USD);
    return big.first + Math.max(0, scenes - 1) * big.scene + voice + pictures;
  }
  return storyReserveUsdOf(e, scenes, true) + pictures;
}

/**
 * A story video on LTX 13B (model ltx_13b, an L40S at about $0.00074/s with its CPU and memory): the first clip is
 * one call at its 1080 s cap (a cold load of the 13B weights) plus the 60 s tail; every later scene is 1-4 warm
 * segments of about 60-100 s each, with a share of the retries. A 1-minute video of 12 scenes and 6 pictures reserves
 * 0.90 + 11 x 0.20 + 0.05 + 6 x 0.01 = $3.21. Not measured yet: estimates from the model size and the GPU's speed.
 */
export const LTX13_VIDEO_RESERVE_USD = 0.9;
export const LTX13_SCENE_RESERVE_USD = 0.2;
/**
 * A story video on LTX-2.5 (model ltx_2_5, an H100 at about $0.00144/s with its CPU and 128 GiB of memory): the
 * first clip is one call at its 1680 s cap (a cold load of ~70 GB of weights) plus the 60 s tail, $2.50; every later
 * scene is 1-4 warm segments of about 40-120 s each, with a share of the retries. A 1-minute video of 12 scenes and 6
 * pictures reserves 2.50 + 11 x 0.25 + 0.05 + 6 x 0.01 = $5.36. Not measured yet: estimates from the model size and
 * the GPU's speed.
 */
export const LTX25_VIDEO_RESERVE_USD = 2.5;
export const LTX25_SCENE_RESERVE_USD = 0.25;
/** The story models with their own reserve (the first clip, then each later scene); ltx_2b uses the story reserve. */
const BIG_MODEL_RESERVE_USD: Record<string, { first: number; scene: number } | undefined> = {
  ltx_13b: { first: LTX13_VIDEO_RESERVE_USD, scene: LTX13_SCENE_RESERVE_USD },
  ltx_2_5: { first: LTX25_VIDEO_RESERVE_USD, scene: LTX25_SCENE_RESERVE_USD },
};
