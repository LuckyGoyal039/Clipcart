import { describe, expect, it } from "vitest";
import {
  SCRIPT_CAST_PACK,
  SCRIPT_KEYFRAME_PACK,
  SCRIPT_MAX_CAST,
  SCRIPT_MAX_S,
  SCRIPT_MAX_SCENES,
  SCRIPT_MAX_SETUPS,
  SCRIPT_MAX_VIDEO_BYTES,
  SCRIPT_PROMPT_PREVIEW,
  SCRIPT_TEXT_MAX,
  SCRIPT_13B_MAX_S,
  SCRIPT_25_MAX_S,
  createPortraitsSchema,
  createScriptSchema,
  keyframePromptOf,
  parseScript,
  planScript,
  portraitPrompt,
  scriptMaxS,
  scriptPromptPreview,
} from "./script-schemas";

const G = "11111111-1111-4111-8111-111111111111";
const I = "22222222-2222-4222-8222-222222222222";
const issues = (r: { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } }) =>
  r.success ? [] : r.error!.issues.map((i) => `${i.path.join(".")}: ${i.message}`);

describe("contract constants", () => {
  it("match the plan's numbers", () => {
    expect([SCRIPT_MAX_S, SCRIPT_MAX_SCENES, SCRIPT_MAX_SETUPS, SCRIPT_MAX_CAST, SCRIPT_TEXT_MAX]).toEqual([720, 160, 36, 8, 30000]);
    expect(SCRIPT_MAX_VIDEO_BYTES).toBe(200 * 1024 * 1024);
    expect([SCRIPT_KEYFRAME_PACK, SCRIPT_CAST_PACK]).toEqual(["video:scenes", "video:cast"]);
  });
});

describe("createScriptSchema", () => {
  it("fills the defaults", () => {
    const r = createScriptSchema.parse({ story: "ANNA: Hi." });
    expect(r).toEqual({ story: "ANNA: Hi.", cast: [], narrator: null, aspect: "landscape", model: "ltx_2b", style: "" });
  });

  it("takes a full body and trims description and style", () => {
    const r = createScriptSchema.parse({
      story: "ANNA: Hi.",
      cast: [{ key: "anna", description: " a woman ", gender: "female", voice: "en_us_female", image: { kind: "generation_image", generationId: G, imageId: I } }],
      narrator: { voice: "en_narrator" },
      aspect: "portrait",
      style: " cinematic ",
      seed: 7,
    });
    expect(r.cast[0].description).toBe("a woman");
    expect(r.style).toBe("cinematic");
    expect(r.narrator).toEqual({ voice: "en_narrator" });
  });

  it("refuses an empty or too long story, unknown voices, genders and aspects, extra keys and duplicate cast keys", () => {
    expect(issues(createScriptSchema.safeParse({ story: "" }))).toEqual([`story: Must be 1-${SCRIPT_TEXT_MAX} characters`]);
    expect(issues(createScriptSchema.safeParse({ story: "a".repeat(SCRIPT_TEXT_MAX + 1) })).length).toBe(1);
    const row = { key: "anna", gender: "female", voice: "en_us_female" };
    expect(issues(createScriptSchema.safeParse({ story: "x", cast: [{ ...row, voice: "zz" }] }))[0]).toMatch(/^cast\.0\.voice: Must be one of/);
    expect(issues(createScriptSchema.safeParse({ story: "x", cast: [{ ...row, gender: "other" }] }))[0]).toMatch(/^cast\.0\.gender/);
    expect(issues(createScriptSchema.safeParse({ story: "x", aspect: "source" }))[0]).toMatch(/^aspect/);
    expect(createScriptSchema.safeParse({ story: "x", extra: 1 }).success).toBe(false);
    expect(issues(createScriptSchema.safeParse({ story: "x", cast: [row, row] }))).toEqual(["cast.1.key: Each character once."]);
    expect(createScriptSchema.safeParse({ story: "x", cast: Array.from({ length: 9 }, (_, i) => ({ ...row, key: `k${i}` })) }).success).toBe(false);
    expect(createScriptSchema.safeParse({ story: "x", cast: [{ ...row, image: { kind: "character_photo", photoId: I } }] }).success).toBe(false);
  });
});

describe("createPortraitsSchema", () => {
  it("1-8 members with a name; description optional", () => {
    expect(createPortraitsSchema.parse({ cast: [{ name: "Anna", gender: "female" }] }).cast[0].description).toBe("");
    expect(createPortraitsSchema.safeParse({ cast: [] }).success).toBe(false);
    expect(createPortraitsSchema.safeParse({ cast: [{ name: " ", gender: "female" }] }).success).toBe(false);
    expect(createPortraitsSchema.safeParse({ cast: Array.from({ length: 9 }, () => ({ name: "A", gender: "male" })) }).success).toBe(false);
  });
});

describe("prompts", () => {
  it("portraitPrompt: description or 'a person', the gender word, the fixed framing, then the style", () => {
    expect(portraitPrompt({ description: "a tall woman", gender: "female" }, "cinematic")).toBe(
      "portrait photo of a tall woman, woman, head and shoulders, neutral expression, looking at camera, soft plain background, cinematic",
    );
    expect(portraitPrompt({ description: "", gender: "neutral" })).toBe(
      "portrait photo of a person, person, head and shoulders, neutral expression, looking at camera, soft plain background",
    );
  });

  it("keyframePromptOf: a single shows the speaker close up; a wide the action and everyone in it; at most 1000", () => {
    const cast = [
      { description: "a tall woman", gender: "female" as const },
      { description: "", gender: "male" as const },
    ];
    expect(keyframePromptOf({ shot: "single", place: 0, cast: [0], text: "" }, cast, ["a kitchen"], "film")).toBe(
      "a tall woman, woman, medium close-up, face clearly visible, facing the camera, talking, a kitchen, film",
    );
    expect(keyframePromptOf({ shot: "wide", place: 0, cast: [0, 1], text: "They dance." }, cast, ["a kitchen"])).toBe(
      "They dance., (a tall woman, woman) and (a person, man), wide shot, a kitchen",
    );
    expect([...keyframePromptOf({ shot: "wide", place: 0, cast: [], text: "x".repeat(2000) }, cast, [""])].length).toBe(1000);
  });

  it("scriptPromptPreview cuts long stories only", () => {
    expect(scriptPromptPreview("short")).toBe("short");
    const long = "a".repeat(SCRIPT_PROMPT_PREVIEW + 10);
    expect(scriptPromptPreview(long)).toBe(`${"a".repeat(SCRIPT_PROMPT_PREVIEW)}…`);
  });
});

describe("re-exports", () => {
  it("parse + plan through this module", () => {
    const p = planScript(parseScript("ANNA: Hi."), { narrator: false });
    expect(p.scenes).toHaveLength(1);
  });
});

describe("video models", () => {
  it("each model has its own longest video; unknown or missing is ltx_2b", () => {
    expect([SCRIPT_13B_MAX_S, SCRIPT_25_MAX_S]).toEqual([60, 60]);
    expect([scriptMaxS("ltx_2b"), scriptMaxS("ltx_13b"), scriptMaxS("ltx_2_5"), scriptMaxS(undefined), scriptMaxS("wan")]).toEqual([
      720, 60, 60, 720, 720,
    ]);
  });

  it("the schema takes ltx_13b and refuses other models", () => {
    expect(createScriptSchema.parse({ story: "ANNA: Hi.", model: "ltx_13b" }).model).toBe("ltx_13b");
    expect(createScriptSchema.parse({ story: "ANNA: Hi.", model: "ltx_2_5" }).model).toBe("ltx_2_5");
    expect(createScriptSchema.safeParse({ story: "ANNA: Hi.", model: "wan" }).success).toBe(false);
  });

  it("planScript cuts at maxS: a 3-minute story is cut to 1 minute for ltx_13b", () => {
    const line = "ANNA: " + "Hello there, this is a fairly long line of speech. ".repeat(4);
    const parsed = parseScript(Array.from({ length: 20 }, () => line).join("\n"));
    const full = planScript(parsed, { narrator: false });
    const short = planScript(parsed, { narrator: false, maxS: scriptMaxS("ltx_13b") });
    expect(full.seconds).toBeGreaterThan(120);
    expect(short.seconds).toBeLessThanOrEqual(60);
    expect(short.durationS).toBeLessThanOrEqual(60);
    expect(short.plannedCut).not.toBeNull();
    expect(short.scenes.length).toBeLessThan(full.scenes.length);
    // maxS never raises the cap past SCRIPT_MAX_S.
    expect(planScript(parsed, { narrator: false, maxS: 99999 }).durationS).toBe(full.durationS);
  });
});
