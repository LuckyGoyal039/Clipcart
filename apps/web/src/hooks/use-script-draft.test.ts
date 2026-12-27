import { describe, expect, it } from "vitest";
import { imageNameKey, mapImagesToCast, storyCharacterName } from "@/components/video/script-images";
import { readScriptDraft } from "./use-script-draft";

const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const C1 = "33333333-3333-4333-8333-333333333333";
const P1 = "44444444-4444-4444-8444-444444444444";

describe("readScriptDraft", () => {
  it("falls back to a fresh draft for nothing, junk and other versions", () => {
    for (const raw of [null, "", "{", "[]", JSON.stringify({ v: 2, story: "x" })]) {
      const d = readScriptDraft(raw);
      expect(d).toMatchObject({ v: 1, step: "write", story: "", narrator: true, narratorVoice: "en_narrator", aspect: "landscape", style: "", cast: {} });
      expect(d.submitKey).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("keeps valid choices and drops malformed ones field by field", () => {
    const d = readScriptDraft(
      JSON.stringify({
        v: 1,
        step: "cast",
        story: "ANNA: Hi.",
        narrator: false,
        narratorVoice: "nope",
        aspect: "portrait",
        style: "film",
        submitKey: G1,
        cast: {
          anna: { description: "a tall woman", gender: "female", voice: "en_gb_female", source: "ai", portraits: [G1, "x", G2], characterId: null, photoId: null },
          ben: { gender: "robot", voice: "zz", source: "telepathy", portraits: "no", characterId: C1, photoId: P1 },
          cy: { characterId: C1, photoId: "not-a-uuid" },
          bad: "string",
        },
      }),
    );
    expect(d).toMatchObject({ step: "cast", story: "ANNA: Hi.", narrator: false, narratorVoice: "en_narrator", aspect: "portrait", style: "film", submitKey: G1 });
    expect(d.cast.anna).toEqual({ description: "a tall woman", gender: "female", voice: "en_gb_female", source: "ai", portraits: [G1, G2], characterId: null, photoId: null });
    expect(d.cast.ben).toEqual({ portraits: [], characterId: C1, photoId: P1 });
    // A character without a valid photo is no picture at all.
    expect(d.cast.cy).toEqual({ portraits: [], characterId: null, photoId: null });
    expect(d.cast.bad).toBeUndefined();
  });
});

describe("images to characters", () => {
  it("a file name is a cast key", () => {
    expect(imageNameKey("Anna.jpg")).toBe("anna");
    expect(imageNameKey("C:\\pics\\Mary_Jane-Watson.PNG")).toBe("mary jane watson");
    expect(imageNameKey("photos/ben.smith.webp")).toBe("ben smith");
  });

  it("maps by name first, then the rest in order; failed images are skipped", () => {
    const images = [
      { key: "i1", name: "IMG_001.jpg", status: "ready" as const },
      { key: "i2", name: "Ben.png", status: "ready" as const },
      { key: "i3", name: "broken.jpg", status: "failed" as const },
      { key: "i4", name: "IMG_002.jpg", status: "ready" as const },
    ];
    expect(mapImagesToCast(["anna", "ben", "cy", "dee"], images)).toEqual({ ben: "i2", anna: "i1", cy: "i4" });
    expect(mapImagesToCast([], images)).toEqual({});
  });

  it("an uploaded picture becomes the character '<Name> (story)'", () => {
    expect(storyCharacterName(" Anna ")).toBe("Anna (story)");
    expect([...storyCharacterName("x".repeat(80))].length).toBe(58);
  });
});
