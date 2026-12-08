import { describe, expect, it } from "vitest";
import {
  DASH,
  categoryLabel,
  date,
  fixed,
  int,
  methodLabel,
  methodSlot,
  pct,
  pctRange,
  ptsRange,
  range,
  seconds,
  shortSha,
  signed,
  signedPts,
  signedRange,
  spokenPct,
  usd,
} from "./format";

describe("numbers", () => {
  it("percentages and their intervals", () => {
    expect(pct(0.9375)).toBe("94%");
    expect(pct(0)).toBe("0%");
    expect(pct(1, 1)).toBe("100.0%");
    expect(pctRange([0.8125, 1])).toBe("81–100%");
  });

  it("never prints NaN, null or undefined", () => {
    for (const f of [pct, fixed, signed, signedPts, seconds, usd, int]) {
      expect(f(null)).toBe(DASH);
      expect(f(undefined)).toBe(DASH);
      expect(f(Number.NaN)).toBe(DASH);
      expect(f(Number.POSITIVE_INFINITY)).toBe(DASH);
    }
    expect(pctRange(null)).toBe(DASH);
    expect(range(null)).toBe(DASH);
    expect(ptsRange(null)).toBe(DASH);
    expect(signedRange(undefined)).toBe(DASH);
  });

  it("never prints Infinity% for huge finite values (hostile round)", () => {
    expect(pct(1e308)).toBe(DASH);
    expect(pctRange([-1e308, 1e308])).toBe(DASH);
    expect(signedPts(1e308)).toBe(DASH);
  });

  it("fixed and range use a real minus sign", () => {
    expect(fixed(0.51612)).toBe("0.52");
    expect(range([0.4583, 0.5776])).toBe("0.46–0.58");
    expect(range([-0.04, 0.12])).toBe("−0.04–0.12");
  });

  it("signed values and differences in points", () => {
    expect(signed(0.4106)).toBe("+0.41");
    expect(signed(-3.0553, 1)).toBe("−3.1");
    expect(signed(0.0001)).toBe("0.00");
    expect(signedPts(0.9375)).toBe("+94 pts");
    expect(signedPts(-0.05)).toBe("−5 pts");
    expect(ptsRange([0.8125, 1])).toBe("+81 to +100");
    expect(ptsRange([-0.1, 0.2])).toBe("−10 to +20");
    expect(signedRange([-3.9705, -2.2176], 1)).toBe("−4.0 to −2.2");
  });

  it("seconds, dollars and integers", () => {
    expect(seconds(45.29)).toBe("45.3 s");
    expect(seconds(123.4)).toBe("123 s");
    expect(usd(0)).toBe("$0");
    expect(usd(0.0012)).toBe("$0.0012");
    expect(usd(0.0123)).toBe("$0.012");
    expect(usd(1.5)).toBe("$1.50");
    expect(int(3968)).toBe("3,968");
  });

  it("speaks a value with its interval", () => {
    expect(spokenPct(0.9375, [0.8125, 1])).toBe("94%, 95% interval 81 to 100%");
    expect(spokenPct(0.5, null)).toBe("50%");
    expect(spokenPct(null, null)).toBe("no value");
  });
});

describe("text", () => {
  it("dates are UTC and locale-free", () => {
    expect(date("2026-12-08T23:41:07+00:00")).toBe("8 Dec 2026");
    expect(date("2026-12-09T01:00:00+05:30")).toBe("8 Dec 2026");
    expect(date(null)).toBe(DASH);
    expect(date("not a date")).toBe(DASH);
  });

  it("short shas", () => {
    expect(shortSha("3f9c2a1d8e7b6c5a4f3e2d1c0b9a8f7e6d5c4b3a")).toBe("3f9c2a1");
    expect(shortSha("unknown")).toBe("unknown");
  });

  it("method and category labels", () => {
    expect(methodLabel("instantid")).toBe("InstantID");
    expect(methodLabel("prompt_only")).toBe("Prompt only");
    expect(methodLabel("reference")).toBe("Reference photo");
    expect(methodLabel("pulid_v2")).toBe("Pulid v2");
    expect(categoryLabel("upper_body")).toBe("Upper body");
    expect(categoryLabel("closeup")).toBe("Close-up");
    expect(categoryLabel("night_scene")).toBe("Night scene");
  });

  it("chart colour slots are stable and stay in 1..8", () => {
    const all = ["instantid", "prompt_only", "zeta", "alpha", "b", "c", "d", "e", "f"];
    expect(methodSlot("instantid", all)).toBe(1);
    expect(methodSlot("prompt_only", all)).toBe(2);
    expect(methodSlot("alpha", all)).toBe(4);
    for (const k of all) {
      const s = methodSlot(k, all);
      expect(s).toBeGreaterThanOrEqual(1);
      expect(s).toBeLessThanOrEqual(8);
    }
  });
});
