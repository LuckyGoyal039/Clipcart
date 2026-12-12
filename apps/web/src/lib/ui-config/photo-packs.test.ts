import { describe, expect, it } from "vitest";
import { createPackSchema, PACK_LAYOUTS, PACK_USER_NEGATIVE_MAX } from "@/lib/pack-schemas";
import { LIMITS } from "@/lib/schemas";
import { PACK_NEGATIVE_PROMPT, PACK_SIZE, PHOTO_PACKS, packNegativePrompt } from "./photo-packs";

describe("photo packs", () => {
  it("has 5 packs of PACK_SIZE scenes with unique ids", () => {
    expect(PHOTO_PACKS).toHaveLength(5);
    expect(new Set(PHOTO_PACKS.map((p) => p.id)).size).toBe(5);
    for (const p of PHOTO_PACKS) {
      expect(p.scenes, p.id).toHaveLength(PACK_SIZE);
      expect(new Set(p.scenes.map((s) => s.id)).size, p.id).toBe(PACK_SIZE);
    }
  });

  it("keeps every prompt within the generation limit and the face visible (no face-hiding props asked for)", () => {
    for (const s of PHOTO_PACKS.flatMap((p) => p.scenes)) {
      expect([...s.prompt].length, s.id).toBeLessThanOrEqual(LIMITS.prompt.max);
      expect(s.prompt, s.id).toMatch(/face clean and clearly visible|face clearly visible/);
      expect(s.prompt.replace(/no hat/g, ""), s.id).not.toMatch(/\b(hat|sunglasses|mask|helmet)\b/i);
    }
  });

  it("merges the user's negative prompt after the shared one and fits the limit", () => {
    expect(packNegativePrompt()).toBe(PACK_NEGATIVE_PROMPT);
    expect(packNegativePrompt("  ")).toBe(PACK_NEGATIVE_PROMPT);
    expect(packNegativePrompt("freckles")).toBe(`${PACK_NEGATIVE_PROMPT}, freckles`);
    expect(packNegativePrompt("x".repeat(PACK_USER_NEGATIVE_MAX)).length).toBe(LIMITS.negativePrompt.max);
  });

  it("validates the body against the config", () => {
    const id = "1a2b3c4d-0000-4000-8000-000000000001";
    expect(createPackSchema.parse({ characterId: id, packId: "travel" })).toEqual({ characterId: id, packId: "travel", layout: "square" });
    expect(createPackSchema.safeParse({ characterId: id, packId: "moon" }).success).toBe(false);
    expect(createPackSchema.safeParse({ characterId: id, packId: "travel", layout: "huge" }).success).toBe(false);
    expect(PACK_LAYOUTS).toEqual(["square", "portrait", "landscape", "tall", "wide"]);
  });
});
