/**
 * Long story, pure rules (no server, no DB; runs in the `api` project because CI runs Playwright, not vitest):
 * the /story text parser (sequences, "@" places, blank runs, CRLF, problems), the keyframe prompt composition, the
 * default join, the planned length, speech length and the live "scene k of n", and the create body's normalisation.
 */
import { expect, test } from "@playwright/test";
import { createStorySchema, speechSeconds, storyDurationS, storySceneNow } from "../../src/lib/story-schemas";
import { defaultJoin, keyframePrompt, parseStoryText, storyScenes } from "../../src/lib/story-script";

test("parseStoryText: blank lines split sequences, an @ first line is the place, CRLF and blank runs are one break", () => {
  const text = "@ a small kitchen, morning\r\nShe pours coffee\r\n  She reads a letter  \r\n\r\n\r\n\n@a rainy street\nShe runs\n\nShe laughs\n";
  const { sequences, problems } = parseStoryText(text);
  expect(problems).toEqual([]);
  expect(sequences).toEqual([
    { place: "a small kitchen, morning", lines: ["She pours coffee", "She reads a letter"] },
    { place: "a rainy street", lines: ["She runs"] },
    { place: "", lines: ["She laughs"] },
  ]);
  expect(storyScenes(sequences)).toEqual([
    { line: "She pours coffee", seq: 0, place: "a small kitchen, morning" },
    { line: "She reads a letter", seq: 0, place: "a small kitchen, morning" },
    { line: "She runs", seq: 1, place: "a rainy street" },
    { line: "She laughs", seq: 2, place: "" },
  ]);
});

test("parseStoryText: problems carry their line; too few or too many scenes is a story-wide problem (line 0)", () => {
  expect(parseStoryText("").problems).toEqual([{ line: 0, message: "Write at least 2 scene lines." }]);
  expect(parseStoryText("one line").problems).toEqual([{ line: 0, message: "Write at least 2 scene lines." }]);
  const mid = parseStoryText("a\n@ late place\nb");
  expect(mid.problems).toEqual([{ line: 2, message: "Put the @ place line first in its sequence (after a blank line)." }]);
  expect(mid.sequences).toEqual([{ place: "", lines: ["a", "b"] }]);
  expect(parseStoryText("@\na\nb").problems).toEqual([{ line: 1, message: "Write a place after the @." }]);
  expect(parseStoryText(`@ ${"p".repeat(201)}\na\nb`).problems).toEqual([{ line: 1, message: "A place must be at most 200 characters." }]);
  expect(parseStoryText(`a\n${"x".repeat(201)}\nb`).problems).toEqual([{ line: 2, message: "A scene line must be at most 200 characters." }]);
  expect(parseStoryText("a\nb\n\n@ empty place\n").problems).toEqual([{ line: 4, message: "This place has no scenes under it." }]);
  const lines37 = Array.from({ length: 37 }, (_, i) => `scene ${i + 1}`).join("\n");
  expect(parseStoryText(lines37).problems).toEqual([{ line: 0, message: "At most 36 scenes (this has 37)." }]);
  const lines36 = Array.from({ length: 36 }, (_, i) => `scene ${i + 1}${i % 12 === 11 ? "\n" : ""}`).join("\n");
  const ok = parseStoryText(lines36);
  expect(ok.problems).toEqual([]);
  expect(ok.sequences.map((s) => s.lines.length)).toEqual([12, 12, 12]);
  // Emoji count as one character each (code points, like the API).
  expect(parseStoryText(`${"😀".repeat(200)}\nb`).problems).toEqual([]);
});

test("keyframePrompt: [line, place, outfit, style], blanks dropped, joined with a comma (the Python scene_prompt order)", () => {
  expect(keyframePrompt("she smiles", "a kitchen", { style: "cinematic", outfit: "red coat" })).toBe("she smiles, a kitchen, red coat, cinematic");
  expect(keyframePrompt("she smiles", "", { style: "cinematic" })).toBe("she smiles, cinematic");
  expect(keyframePrompt("she smiles", "  ", { outfit: " ", style: "" })).toBe("she smiles");
  expect(keyframePrompt("x".repeat(200), "p".repeat(200), { style: "s".repeat(200), outfit: "o".repeat(200) }).length).toBe(806);
});

test("defaultJoin, storyDurationS, speechSeconds and storySceneNow", () => {
  expect(defaultJoin(0, 0)).toBe("cut");
  expect(defaultJoin(0, 1)).toBe("dissolve");
  expect([2, 3, 6, 12, 36].map(storyDurationS)).toEqual([10, 14, 28, 55, 163]);
  expect(storyDurationS(100)).toBe(180);
  expect(speechSeconds("a".repeat(140))).toBe(10);
  expect(speechSeconds("")).toBe(0);
  // Scenes done + 1 from the live coherency report; the progress only without one; null outside the scene phase.
  expect(storySceneNow(12, 36, 1)).toBe(2);
  expect(storySceneNow(12, 36, null)).toBe(1);
  expect(storySceneNow(50, 36, 40)).toBe(36);
  expect(storySceneNow(5, 36, 0)).toBeNull();
  expect(storySceneNow(92, 36, 36)).toBeNull();
});

test("createStorySchema normalises every scene (seq, join, place) and the look", () => {
  const id = "8b8b8b8b-1111-4222-8333-444455556666";
  const out = createStorySchema.parse({
    scenes: [
      { imageId: id, motion: "a", place: " kitchen " },
      { imageId: id, motion: "b", join: "continue" },
      { imageId: id, motion: "c", seq: 1 },
      { imageId: id, motion: "d", seq: 1, join: "dissolve" },
    ],
    look: { style: " film ", outfit: "  " },
  });
  expect(out.scenes.map((s) => [s.seq, s.join, s.place])).toEqual([
    [0, "cut", "kitchen"],
    [0, "continue", ""],
    [1, "dissolve", ""],
    [1, "dissolve", ""],
  ]);
  expect(out.look).toEqual({ style: "film" });
  expect(out.script).toBe("");
  const bad = createStorySchema.safeParse({ scenes: [{ imageId: id, motion: "a" }, { imageId: id, motion: "b", seq: 1, join: "continue" }] });
  expect(bad.success).toBe(false);
  expect(bad.error?.issues.map((i) => [i.path.join("."), i.message])).toEqual([["scenes.1.join", "Continue only works inside one sequence."]]);
});
