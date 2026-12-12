import { describe, expect, it } from "vitest";
import { AD_LIMITS, AD_TEMPLATES, AD_TONES, DEFAULT_CTA, adFieldProblem, buildAdScript, cleanAdText, productHash } from "./ad-script";
import { SCRIPT_MAX, scriptLength, scriptProblem } from "./talking-schemas";

const base = { product: "Sunny Socks", points: ["Soft as a cloud", "Warm all winter"], cta: "", tone: "friendly" as const };

describe("buildAdScript", () => {
  it("is deterministic: the same inputs give the same words", () => {
    for (const tone of AD_TONES) expect(buildAdScript({ ...base, tone })).toBe(buildAdScript({ ...base, tone }));
  });

  it("picks the template by the product name's hash (case-insensitive)", () => {
    const i = productHash("Sunny Socks") % 3;
    expect(productHash("SUNNY SOCKS")).toBe(productHash("sunny socks"));
    expect(buildAdScript(base)).toBe(
      AD_TEMPLATES.friendly[i]({ product: "Sunny Socks", points: "Soft as a cloud. Warm all winter.", cta: `${DEFAULT_CTA}!` }),
    );
  });

  it("reaches every template of every tone across product names", () => {
    const seen = new Set<string>();
    for (const tone of AD_TONES) for (let n = 0; n < 40; n++) seen.add(`${tone}:${productHash(`Product ${n}`) % 3}`);
    expect(seen.size).toBe(AD_TONES.length * 3);
  });

  it("changes with the tone", () => {
    const words = AD_TONES.map((tone) => buildAdScript({ ...base, tone }));
    expect(new Set(words).size).toBe(3);
    expect(buildAdScript({ ...base, tone: "excited" })).toContain("Soft as a cloud!");
    expect(buildAdScript({ ...base, tone: "professional" })).toMatch(/Try it today\.$/);
  });

  it("includes the product, every point and the call to action", () => {
    const s = buildAdScript({ ...base, points: ["One", "Two", "Three"], cta: "Order now" });
    for (const part of ["Sunny Socks", "One.", "Two.", "Three.", "Order now!"]) expect(s).toContain(part);
  });

  it("uses the default call to action when none is given, and never doubles punctuation", () => {
    expect(buildAdScript({ ...base, cta: "   " })).toMatch(/Try it today!$/);
    expect(buildAdScript({ ...base, points: ["Great value!!!", "lasts long..."] })).toContain("Great value. Lasts long.");
  });

  it("keeps at most three points and skips empty ones", () => {
    const s = buildAdScript({ ...base, points: ["", "A1", "  ", "B2", "C3", "D4"] });
    expect(s).toContain("A1. B2. C3.");
    expect(s).not.toContain("D4");
  });

  it("stays valid and below SCRIPT_MAX with every field at its limit", () => {
    for (const tone of AD_TONES) {
      const s = buildAdScript({
        product: "P".repeat(AD_LIMITS.product + 50),
        points: Array.from({ length: 5 }, () => "w".repeat(AD_LIMITS.point + 50)),
        cta: "c".repeat(AD_LIMITS.cta + 50),
        tone,
      });
      expect(scriptLength(s)).toBeLessThanOrEqual(SCRIPT_MAX);
      expect(scriptProblem(s)).toBeNull();
    }
  });

  it("always follows the talking script rules, whatever is typed", () => {
    const hostile = ["नमस्ते Tea", "abc‮dcba", "a\u0000b\u0007c", "\u{1F600}\u{1F600}", "مرحبا", "\uD800x", "\u0085next", "x\n\ty"];
    for (const tone of AD_TONES) {
      for (const h of hostile) {
        const s = buildAdScript({ product: h, points: [h, h], cta: h, tone });
        expect(scriptProblem(s), JSON.stringify(s)).toBeNull();
        expect(s).not.toMatch(/[\n\t]/);
      }
    }
  });
});

describe("cleanAdText", () => {
  it("drops non-Latin letters and controls, collapses spaces, clips in code points", () => {
    expect(cleanAdText("  Chai  नमस्ते  tea ", 60)).toBe("Chai tea");
    expect(cleanAdText("a‮b", 60)).toBe("ab");
    expect(cleanAdText("\u{1F600}".repeat(5), 3)).toBe("\u{1F600}".repeat(3));
    expect(cleanAdText("Crème brûlée", 60)).toBe("Crème brûlée");
  });
});

describe("adFieldProblem", () => {
  it("checks required, length and the script rules", () => {
    expect(adFieldProblem("", 60, true)).toBe("Required");
    expect(adFieldProblem("", 60, false)).toBeNull();
    expect(adFieldProblem("x".repeat(61), 60, false)).toBe("Up to 60 characters");
    expect(adFieldProblem("नमस्ते", 60, true)).toBe("English only for now with this voice");
    expect(adFieldProblem("!!!", 60, true)).toBe("The script needs at least one word.");
    expect(adFieldProblem("Sunny Socks", 60, true)).toBeNull();
  });
});
