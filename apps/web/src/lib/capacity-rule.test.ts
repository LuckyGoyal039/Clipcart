import { describe, expect, it } from "vitest";
import { decideCapacity, nextUtcMidnight, nextUtcMonth, OK, storyReserveUsdOf, talkingReserveUsd, videoReserveUsd } from "./capacity-rule";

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
    expect(videoReserveUsd({ CLIPCART_VIDEO_ENGINE: "ltx_modal" })).toBe(0.3);
    expect(videoReserveUsd({ CLIPCART_VIDEO_ENGINE: "ltx_modal", VIDEO_RESERVE_USD: 0 })).toBe(0);
  });
});

describe("storyReserveUsdOf (long story: one video reserve, then a warm-clip reserve per scene, plus Kokoro)", () => {
  it("prices a 36-scene ltx_modal story with a voiceover at $1.40, not 36 full clips", () => {
    expect(storyReserveUsdOf({ CLIPCART_VIDEO_ENGINE: "ltx_modal" }, 36, true)).toBeCloseTo(1.4, 9);
    expect(storyReserveUsdOf({ CLIPCART_VIDEO_ENGINE: "ltx_modal" }, 2, false)).toBeCloseTo(0.33, 9);
    expect(storyReserveUsdOf({}, 6, false)).toBeCloseTo(0.1 + 5 * 0.005, 9);
    expect(storyReserveUsdOf({ VIDEO_RESERVE_USD: 0.01 }, 36, true)).toBeCloseTo(0.01 + 35 * 0.005 + 0.05, 9);
    // The owner's lower reserves cap a scene (a whole clip) and the voiceover (a talking video), as on CI.
    expect(storyReserveUsdOf({ VIDEO_RESERVE_USD: 0.001, TALKING_RESERVE_USD: 0.01 }, 36, true)).toBeCloseTo(0.001 + 35 * 0.001 + 0.01, 9);
    expect(storyReserveUsdOf({ CLIPCART_VIDEO_ENGINE: "ltx_modal", CLIPCART_TALKING_ENGINE: "ditto_modal" }, 2, true)).toBeCloseTo(0.3 + 0.03 + 0.05, 9);
  });
});

describe("talkingReserveUsd", () => {
  it("defaults to one worst-case Ditto clip for ditto_modal and 0.10 otherwise; an explicit value wins", () => {
    expect(talkingReserveUsd({})).toBe(0.1);
    expect(talkingReserveUsd({ CLIPCART_TALKING_ENGINE: "audiopulse" })).toBe(0.1);
    expect(talkingReserveUsd({ CLIPCART_TALKING_ENGINE: "ditto_modal" })).toBe(0.45);
    expect(talkingReserveUsd({ CLIPCART_TALKING_ENGINE: "ditto_modal", TALKING_RESERVE_USD: 0 })).toBe(0);
  });
});
