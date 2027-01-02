import { describe, expect, it } from "vitest";
import {
  decideCapacity,
  nextUtcMidnight,
  nextUtcMonth,
  OK,
  scriptReserveUsdOf,
  storyReserveUsdOf,
  talkingReserveUsd,
  videoReserveUsd,
} from "./capacity-rule";

const NOW = new Date("2026-12-09T15:30:00Z");
const B = { daily: 1.5, monthly: 10 };
const base = { today: 0, month: 0, controlState: null as string | null, controlReason: null as string | null };

describe("decideCapacity (the cloud gate)", () => {
  it("is ok under both budgets with no control row", () => {
    expect(decideCapacity(base, B, NOW)).toEqual(OK);
    expect(decideCapacity({ ...base, controlState: "idle" }, B, NOW)).toEqual(OK);
  });

  it("the owner's pause wins over everything", () => {
    const c = decideCapacity({ ...base, today: 99, month: 99, controlState: "paused", controlReason: "killed" }, B, NOW);
    expect(c.state).toBe("paused_owner");
    expect(c.message).toMatch(/paused/);
  });

  it("a failed GPU load reads as unavailable", () => {
    expect(decideCapacity({ ...base, controlState: "paused", controlReason: "breaker_open" }, B, NOW).state).toBe("unavailable");
  });

  it("the monthly budget wins over the daily one and resets on the 1st", () => {
    const c = decideCapacity({ ...base, today: 5, month: 10 }, B, NOW);
    expect(c).toMatchObject({ state: "paused_budget", budget: "monthly", resetsAt: "2027-01-01T00:00:00.000Z" });
    expect(c.message).toContain("2027-01-01");
  });

  it("the daily budget resets at the next UTC midnight; the boundary is >=", () => {
    expect(decideCapacity({ ...base, today: 1.49 }, B, NOW)).toEqual(OK);
    expect(decideCapacity({ ...base, today: 1.5 }, B, NOW)).toMatchObject({
      state: "paused_budget",
      budget: "daily",
      resetsAt: "2026-12-10T00:00:00.000Z",
    });
  });

  it("an over_budget control row alone does not pause (the sums decide)", () => {
    expect(decideCapacity({ ...base, controlState: "paused", controlReason: "over_budget" }, B, NOW)).toEqual(OK);
  });

  it("date helpers roll over months and years", () => {
    expect(nextUtcMidnight(new Date("2026-12-31T23:59:59Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(nextUtcMonth(new Date("2026-02-15T00:00:00Z")).toISOString()).toBe("2026-03-01T00:00:00.000Z");
  });
});

describe("videoReserveUsd", () => {
  it("defaults to one worst-case LTX clip for ltx_modal and 0.10 otherwise; an explicit value wins", () => {
    expect(videoReserveUsd({})).toBe(0.1);
    expect(videoReserveUsd({ CLIPCART_VIDEO_ENGINE: "kenburns" })).toBe(0.1);
    expect(videoReserveUsd({ CLIPCART_VIDEO_ENGINE: "ltx_modal" })).toBe(0.33);
    expect(videoReserveUsd({ CLIPCART_VIDEO_ENGINE: "ltx_modal", VIDEO_RESERVE_USD: 0 })).toBe(0);
  });
});

describe("storyReserveUsdOf (long story: one video reserve, then a warm-clip reserve per scene, plus Kokoro)", () => {
  it("prices a 36-scene ltx_modal story with a voiceover at $1.43, not 36 full clips", () => {
    expect(storyReserveUsdOf({ CLIPCART_VIDEO_ENGINE: "ltx_modal" }, 36, true)).toBeCloseTo(1.43, 9);
    expect(storyReserveUsdOf({ CLIPCART_VIDEO_ENGINE: "ltx_modal" }, 2, false)).toBeCloseTo(0.36, 9);
    expect(storyReserveUsdOf({}, 6, false)).toBeCloseTo(0.1 + 5 * 0.005, 9);
    expect(storyReserveUsdOf({ VIDEO_RESERVE_USD: 0.01 }, 36, true)).toBeCloseTo(0.01 + 35 * 0.005 + 0.05, 9);
    // The owner's lower reserves cap a scene (a whole clip) and the voiceover (a talking video), as on CI.
    expect(storyReserveUsdOf({ VIDEO_RESERVE_USD: 0.001, TALKING_RESERVE_USD: 0.01 }, 36, true)).toBeCloseTo(0.001 + 35 * 0.001 + 0.01, 9);
    expect(storyReserveUsdOf({ CLIPCART_VIDEO_ENGINE: "ltx_modal", CLIPCART_TALKING_ENGINE: "ditto_modal" }, 2, true)).toBeCloseTo(0.33 + 0.03 + 0.05, 9);
  });
});

describe("scriptReserveUsdOf (story script: a voiced story's reserve plus a pack image per setup)", () => {
  it("prices 144 ltx_modal scenes with 36 setups at $5.03", () => {
    expect(scriptReserveUsdOf({ CLIPCART_VIDEO_ENGINE: "ltx_modal" }, 144, 36)).toBeCloseTo(0.33 + 143 * 0.03 + 0.05 + 36 * 0.01, 9);
    expect(scriptReserveUsdOf({ CLIPCART_VIDEO_ENGINE: "ltx_modal" }, 144, 36)).toBeCloseTo(5.03, 9);
  });

  it("is the voiced story reserve plus min(scene, pack image) per setup, never negative setups", () => {
    const e = { CLIPCART_VIDEO_ENGINE: "ltx_modal" };
    expect(scriptReserveUsdOf(e, 10, 4)).toBeCloseTo(storyReserveUsdOf(e, 10, true) + 4 * 0.01, 9);
    expect(scriptReserveUsdOf(e, 1, -3)).toBeCloseTo(storyReserveUsdOf(e, 1, true), 9);
    // Tiny reserves cap a setup at a scene's reserve.
    expect(scriptReserveUsdOf({ VIDEO_RESERVE_USD: 0.001, TALKING_RESERVE_USD: 0.01 }, 3, 2)).toBeCloseTo(0.001 + 2 * 0.001 + 0.01 + 2 * 0.001, 9);
    expect(scriptReserveUsdOf({}, 2, 3)).toBeCloseTo(0.1 + 0.005 + 0.05 + 3 * 0.005, 9);
  });

  it("ltx_13b on ltx_modal: its own first-clip and scene reserves; elsewhere the normal reserve", () => {
    const e = { CLIPCART_VIDEO_ENGINE: "ltx_modal" };
    expect(scriptReserveUsdOf(e, 12, 6, "ltx_13b")).toBeCloseTo(0.9 + 11 * 0.2 + 0.05 + 6 * 0.01, 9);
    expect(scriptReserveUsdOf(e, 12, 6, "ltx_2b")).toBeCloseTo(scriptReserveUsdOf(e, 12, 6), 9);
    expect(scriptReserveUsdOf(e, 12, 6, null)).toBeCloseTo(scriptReserveUsdOf(e, 12, 6), 9);
    // An owner's VIDEO_RESERVE_USD (CI's small reserves) wins, as for every other video.
    const ci = { CLIPCART_VIDEO_ENGINE: "ltx_modal", VIDEO_RESERVE_USD: 0.01, TALKING_RESERVE_USD: 0.01 };
    expect(scriptReserveUsdOf(ci, 12, 6, "ltx_13b")).toBeCloseTo(scriptReserveUsdOf(ci, 12, 6), 9);
  });

  it("ltx_2_5 on ltx_modal: its own, larger first-clip and scene reserves; elsewhere the normal reserve", () => {
    const e = { CLIPCART_VIDEO_ENGINE: "ltx_modal" };
    expect(scriptReserveUsdOf(e, 12, 6, "ltx_2_5")).toBeCloseTo(2.5 + 11 * 0.25 + 0.05 + 6 * 0.01, 9);
    expect(scriptReserveUsdOf(e, 12, 6, "ltx_2_5")).toBeGreaterThan(scriptReserveUsdOf(e, 12, 6, "ltx_13b"));
    expect(scriptReserveUsdOf({}, 12, 6, "ltx_2_5")).toBeCloseTo(scriptReserveUsdOf({}, 12, 6), 9);
    const ci = { CLIPCART_VIDEO_ENGINE: "ltx_modal", VIDEO_RESERVE_USD: 0.01, TALKING_RESERVE_USD: 0.01 };
    expect(scriptReserveUsdOf(ci, 12, 6, "ltx_2_5")).toBeCloseTo(scriptReserveUsdOf(ci, 12, 6), 9);
  });

  it("a 160-scene, 36-setup script fits CI's $1.00 daily budget with CI's reserves", () => {
    expect(scriptReserveUsdOf({ VIDEO_RESERVE_USD: 0.01, TALKING_RESERVE_USD: 0.01 }, 160, 36)).toBeLessThan(1);
  });
});

describe("talkingReserveUsd", () => {
  it("defaults to one worst-case Ditto clip for ditto_modal and 0.10 otherwise; an explicit value wins", () => {
    expect(talkingReserveUsd({})).toBe(0.1);
    expect(talkingReserveUsd({ CLIPCART_TALKING_ENGINE: "audiopulse" })).toBe(0.1);
    expect(talkingReserveUsd({ CLIPCART_TALKING_ENGINE: "ditto_modal" })).toBe(0.46);
    expect(talkingReserveUsd({ CLIPCART_TALKING_ENGINE: "ditto_modal", TALKING_RESERVE_USD: 0 })).toBe(0);
  });
});
