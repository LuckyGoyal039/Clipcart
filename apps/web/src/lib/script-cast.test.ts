import { describe, expect, it } from "vitest";
import { assignCast, genderOf, voicesFor } from "./script-cast";
import { parseScript } from "./script-parse";
import { NARRATOR_VOICE, voiceGender } from "./voices";

describe("genderOf", () => {
  it("counts whole-word cue words in the description; a tie or none is neutral", () => {
    expect(genderOf("a tall woman in a red coat")).toBe("female");
    expect(genderOf("an old man with a grey beard")).toBe("male");
    expect(genderOf("Mrs. Lee, a retired teacher")).toBe("female");
    expect(genderOf("a man and his daughter's teacher, he")).toBe("male");
    expect(genderOf("a robot")).toBe("neutral");
    expect(genderOf("")).toBe("neutral");
    expect(genderOf("a woman and a man")).toBe("neutral");
    // Whole words only: "human" is not "man", "shepherd" is not "he".
    expect(genderOf("a human shepherd")).toBe("neutral");
  });
});

describe("voicesFor", () => {
  it("never offers the narrator's voice (nor the one excluded)", () => {
    expect(voicesFor("male")).not.toContain(NARRATOR_VOICE);
    expect(voicesFor("female").every((v) => voiceGender(v) === "female")).toBe(true);
    expect(voicesFor("male", "en_gb_male")).not.toContain("en_gb_male");
    expect(voicesFor("female")[0]).toBe("en_us_female");
    expect(voicesFor("male")[0]).toBe("en_us_male");
  });
});

describe("assignCast", () => {
  it("round-robins each gender's pool by first appearance; neutral alternates female, male", () => {
    const p = parseScript(
      [
        "ANNA (a woman): Hi.",
        "BEN (a man): Hi.",
        "CARA (a girl): Hi.",
        "ROBO (a robot): Beep.",
        "DAN (a boy): Yo.",
        "ZED: Hm.",
      ].join("\n"),
    );
    const cast = assignCast(p);
    expect(cast.map((c) => [c.key, c.gender, c.voice])).toEqual([
      ["anna", "female", "en_us_female"],
      ["ben", "male", "en_us_male"],
      ["cara", "female", "en_us_female_2"],
      ["robo", "neutral", "en_us_female_3"],
      ["dan", "male", "en_us_male_2"],
      ["zed", "neutral", "en_us_male_3"],
    ]);
  });

  it("keeps the narrator's chosen voice off every character and only casts on-screen characters", () => {
    const names = ["Al", "Bo", "Cy", "Di", "Ed", "Fu", "Gil", "Hu", "Ike"].map((n) => `${n} (a man): Hello.`);
    const cast = assignCast(parseScript(names.join("\n")), "en_us_male");
    expect(cast).toHaveLength(8);
    expect(cast.some((c) => c.voice === "en_us_male")).toBe(false);
    // 8 men over a pool of 4 (5 male slots minus the narrator's pick) wrap around.
    expect(cast[4].voice).toBe(cast[0].voice);
  });
});
