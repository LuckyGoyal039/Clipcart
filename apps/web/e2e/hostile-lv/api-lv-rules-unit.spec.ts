/**
 * Hostile round, long story (web half, pure rules: no server, no DB; runs in the `api` project).
 *
 * Attacks the /story text parser, the create-story and storyboard bodies, the story reserve and the stored draft
 * with odd input: blank and whitespace-only lines, lone CR, "@"-only stories, 36 sequences, astral characters
 * (code points vs UTF-16), and the Python side's own rules (clipcart_core.video.story.parse_scenes: `len()` counts
 * code points, `str.strip()` decides "blank"). A test marked FINDING fails on purpose against the current code: it
 * states what SHOULD hold.
 */
import { expect, test } from "@playwright/test";
import { STORY_VOICE_RESERVE_USD, storyReserveUsdOf, talkingReserveUsd, videoReserveUsd } from "../../src/lib/capacity-rule";
import { readDraft } from "../../src/hooks/use-storyboard";
import { createStoryboardSchema } from "../../src/lib/pack-schemas";
import { LIMITS } from "../../src/lib/schemas";
import {
  STORY_LOOK_MAX,
  STORY_MAX_SCENES,
  STORY_MOTION_MAX,
  STORY_PLACE_MAX,
  STORY_VOICEOVER_MAX,
  createStorySchema,
  storyDurationS,
  storySceneNow,
  voiceoverProblem,
} from "../../src/lib/story-schemas";
import { keyframePrompt, lookValue, parseStoryText, storyScenes } from "../../src/lib/story-script";

const ID = "8b8b8b8b-1111-4222-8333-444455556666";
const CHAR = "9c9c9c9c-1111-4222-8333-444455556666";
const EMOJI = "\u{1F600}"; // one code point, two UTF-16 units

/** The storyboard body exactly as app/(app)/story/page.tsx makeStoryboard() builds it from the text. */
function boardBody(text: string) {
  const scenes = storyScenes(parseStoryText(text).sequences);
  return {
    characterId: CHAR,
    layout: "landscape",
    scenes: scenes.map((s) => ({ line: s.line, place: s.place, seq: s.seq })),
    look: { style: "cinematic", outfit: "" },
  };
}

const twoScenes = (motion: string) => ({ scenes: [{ imageId: ID, motion }, { imageId: ID, motion: "b" }] });

// ------------------------------------------------------------------ the /story text parser
test("parser: whitespace-only, tab-only and NBSP-only lines are blank lines (one sequence break each run)", () => {
  const { sequences, problems } = parseStoryText("a\n \t \nb\n\u00a0\nc\n   \n\t\nd");
  expect(problems).toEqual([]);
  expect(sequences.map((s) => s.lines)).toEqual([["a"], ["b"], ["c"], ["d"]]);
});

test("parser: classic-Mac lone CR line ends and mixed CRLF/LF/CR split the same way", () => {
  const a = parseStoryText("one\rtwo\r\rthree");
  const b = parseStoryText("one\r\ntwo\n\r\nthree");
  expect(a.problems).toEqual([]);
  expect(a.sequences).toEqual([{ place: "", lines: ["one", "two"] }, { place: "", lines: ["three"] }]);
  expect(b.sequences).toEqual(a.sequences);
});

test("parser: a story of only @ lines has no scenes and is never ready", () => {
  for (const text of ["@", "@\n@", "@ a kitchen", "@ a\n@ b", "@ a\n\n@ b\n\n", " @ x \r\n\r\n@ y"]) {
    const r = parseStoryText(text);
    expect(r.sequences, text).toEqual([]);
    expect(r.problems.length, text).toBeGreaterThan(0);
    expect(r.problems.some((p) => p.line === 0), text).toBe(true);
  }
});

test("parser: 36 scenes in 36 sequences give seq 0..35, and both API bodies accept them", () => {
  const text = Array.from({ length: 36 }, (_, i) => `@ place ${i}\nscene ${i + 1}`).join("\n\n");
  const r = parseStoryText(text);
  expect(r.problems).toEqual([]);
  const scenes = storyScenes(r.sequences);
  expect(scenes.map((s) => s.seq)).toEqual(Array.from({ length: 36 }, (_, i) => i));
  expect(createStoryboardSchema.safeParse(boardBody(text)).success).toBe(true);
  const story = createStorySchema.parse({ scenes: scenes.map((s) => ({ imageId: ID, motion: s.line, seq: s.seq, place: s.place })) });
  expect(story.scenes.map((s) => s.join)).toEqual(["cut", ...Array(35).fill("dissolve")]);
  // 37 lines never get through: the parser and both schemas refuse them.
  const t37 = `${text}\n\nscene 37`;
  expect(parseStoryText(t37).problems).toContainEqual({ line: 0, message: `At most ${STORY_MAX_SCENES} scenes (this has 37).` });
  expect(createStoryboardSchema.safeParse(boardBody(t37)).success).toBe(false);
});

test("lengths are code points everywhere (Python len, Postgres char_length): 200 emoji fit, 201 do not", () => {
  const ok = EMOJI.repeat(STORY_MOTION_MAX);
  const over = EMOJI.repeat(STORY_MOTION_MAX + 1);
  expect(ok.length).toBe(400); // UTF-16 units: a .length check would refuse this
  expect(parseStoryText(`${ok}\nb`).problems).toEqual([]);
  expect(parseStoryText(`${over}\nb\nc`).problems).toEqual([{ line: 1, message: `A scene line must be at most ${STORY_MOTION_MAX} characters.` }]);
  expect(parseStoryText(`@ ${EMOJI.repeat(STORY_PLACE_MAX)}\na\nb`).problems).toEqual([]);
  expect(parseStoryText(`@ ${EMOJI.repeat(STORY_PLACE_MAX + 1)}\na\nb`).problems.map((p) => p.line)).toContain(1);
  expect(createStorySchema.safeParse(twoScenes(ok)).success).toBe(true);
  expect(createStorySchema.safeParse(twoScenes(over)).success).toBe(false);
  expect(createStoryboardSchema.safeParse(boardBody(`${ok}\nb`)).success).toBe(true);
  // ZWJ family: 5 code points in Python and Postgres, 8 UTF-16 units.
  const family = "\u{1F469}\u200d\u{1F469}\u200d\u{1F467}";
  expect([...family].length).toBe(5);
  expect(createStorySchema.safeParse(twoScenes(family.repeat(40))).success).toBe(true); // 200 code points
  expect(createStorySchema.safeParse(twoScenes(family.repeat(40) + "x")).success).toBe(false);
  // The look is cut at 200 code points without splitting a surrogate pair.
  const look = lookValue(EMOJI.repeat(STORY_LOOK_MAX + 5));
  expect([...look].length).toBe(STORY_LOOK_MAX);
  expect(look.length).toBe(2 * STORY_LOOK_MAX);
});

test("voiceover: 2500 code points of mostly emoji pass, 2501 do not (the 0020 CHECK counts code points)", () => {
  const s = "Hi " + EMOJI.repeat(STORY_VOICEOVER_MAX - 3);
  expect([...s].length).toBe(2500);
  expect(s.length).toBe(4997);
  expect(voiceoverProblem(s)).toBeNull();
  expect(voiceoverProblem(s + EMOJI)).toBe(`Must be at most ${STORY_VOICEOVER_MAX} characters`);
  const body = createStorySchema.safeParse({ ...twoScenes("a"), script: s, voice: "en_us_female" });
  expect(body.success).toBe(true);
});

// FINDING (minor, Python<->TS drift): Python parse_scenes refuses a motion whose str.strip() is empty, and Python
// treats U+0085 (NEXT LINE) as whitespace while JS String.trim() does not and BAD_CHARS lets it through. A story whose
// scene motion is "\u0085" (also any line of the /story text that is only U+0085) is accepted with 202 and then fails
// on the worker as a final payload failure. Every motion Python calls blank must be refused by the API.
test("FINDING: every motion Python's parse_scenes calls blank (str.isspace characters only) is refused by the API", () => {
  const pythonSpace = [
    ..."\t\n\u000b\u000c\r\u001c\u001d\u001e\u001f \u0085\u00a0\u1680\u2028\u2029\u202f\u205f\u3000",
    ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i)),
  ];
  const accepted = pythonSpace
    .filter((ch) => createStorySchema.safeParse(twoScenes(`  ${ch}  `)).success || createStorySchema.safeParse(twoScenes(ch)).success)
    .map((ch) => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`);
  expect(accepted).toEqual([]);
});

// FINDING (minor, UX): the parser marks the text ready (no problems) while the storyboard API then refuses it with a
// 422 at scenes.<i>.line / .place: the parser does not apply the API's character rule (C0 controls, lone surrogates).
test("FINDING: any text the parser calls ready makes a storyboard body the API accepts", () => {
  const texts = ["she rings the bell\u0007\nshe waits", "@ a bar\u0001\nshe sits\nshe drinks", "a lone \ud800 half\nb", "ok\nfine"];
  const refused = texts.filter((t) => parseStoryText(t).problems.length === 0 && !createStoryboardSchema.safeParse(boardBody(t)).success);
  expect(refused).toEqual([]);
});

// ------------------------------------------------------------------ the create-story body
test("create body: seq rules (inherit, steps of 0/+1, int only, first is 0) and joins (first cut, continue inside one sequence)", () => {
  const s = (o: Record<string, unknown>) => ({ imageId: ID, motion: "m", ...o });
  const ok = createStorySchema.parse({ scenes: [s({}), s({ seq: 1 }), s({ join: "continue" }), s({})] });
  expect(ok.scenes.map((x) => [x.seq, x.join])).toEqual([
    [0, "cut"],
    [1, "dissolve"],
    [1, "continue"],
    [1, "cut"],
  ]);
  const bad: [string, unknown[]][] = [
    ["first join continue", [s({ join: "continue" }), s({})]],
    ["first join dissolve", [s({ join: "dissolve" }), s({})]],
    ["first seq 1", [s({ seq: 1 }), s({ seq: 1 })]],
    ["seq true", [s({}), s({ seq: true })]],
    ["seq -1", [s({}), s({ seq: -1 })]],
    ["seq 36", [s({}), s({ seq: 36 })]],
    ["seq NaN-ish string", [s({}), s({ seq: "NaN" })]],
    ["seq back", [s({}), s({ seq: 1 }), s({ seq: 0 })]],
    ["continue after an inherited step", [s({}), s({ seq: 1, join: "continue" })]],
    ["join null", [s({}), s({ join: null })]],
    ["37 scenes", Array.from({ length: 37 }, () => s({}))],
  ];
  for (const [label, scenes] of bad) expect(createStorySchema.safeParse({ scenes }).success, label).toBe(false);
});

test("planned length: equal to Python story.duration_s for every n, inside the 0020 CHECK (2..180)", () => {
  const py = (n: number) => Math.max(2, Math.min(180, Math.ceil(n * 5 - (n - 1) * 0.5 - 1e-9)));
  for (let n = 0; n <= 60; n++) expect(storyDurationS(n), `n=${n}`).toBe(py(n));
  for (let n = 2; n <= 36; n++) {
    expect(storyDurationS(n)).toBeGreaterThanOrEqual(2);
    expect(storyDurationS(n)).toBeLessThanOrEqual(180);
  }
  // The real length can be longer than planned (36 continue seams: 115 + 34 x 120 + 114 = 4309 frames = 179.5 s)
  // but still fits the CHECK.
  expect(Math.ceil(4309 / 24)).toBeLessThanOrEqual(180);
});

test("scene k of n: the live report wins, clamps to n, ignores junk, and is null outside the render band", () => {
  expect(storySceneNow(10, 36, 0)).toBe(1);
  expect(storySceneNow(89, 36, 35)).toBe(36);
  expect(storySceneNow(89, 36, 99)).toBe(36);
  expect(storySceneNow(40, 36, Number.NaN)).toBe(storySceneNow(40, 36, null));
  expect(storySceneNow(40, 36, -1)).toBe(storySceneNow(40, 36, null));
  expect(storySceneNow(9, 36, 3)).toBeNull();
  expect(storySceneNow(90, 36, 36)).toBeNull();
  expect(storySceneNow(50, 0, 1)).toBeNull();
});

test("keyframe prompts always fit a generation prompt (1000 code points), even at every limit with emoji", () => {
  const p = keyframePrompt(EMOJI.repeat(200), EMOJI.repeat(200), { outfit: EMOJI.repeat(200), style: EMOJI.repeat(200) });
  expect([...p].length).toBe(806);
  expect([...p].length).toBeLessThanOrEqual(LIMITS.prompt.max);
});

// ------------------------------------------------------------------ the story reserve (one helper, new + in flight)
test("story reserve: $1.43 for 36 LTX scenes with a voice, rising with n, never above the old per-scene price", () => {
  const ltx = { CLIPCART_VIDEO_ENGINE: "ltx_modal", CLIPCART_TALKING_ENGINE: "ditto_modal" };
  expect(storyReserveUsdOf(ltx, 36, true)).toBeCloseTo(0.33 + 35 * 0.03 + STORY_VOICE_RESERVE_USD, 9);
  expect(storyReserveUsdOf(ltx, 36, true)).toBeCloseTo(1.43, 9);
  let prev = 0;
  for (let n = 2; n <= 36; n++) {
    for (const voiced of [false, true]) {
      for (const e of [ltx, {}, { VIDEO_RESERVE_USD: 0.01, TALKING_RESERVE_USD: 0.02 }, { VIDEO_RESERVE_USD: 0, TALKING_RESERVE_USD: 0 }]) {
        const r = storyReserveUsdOf(e, n, voiced);
        expect(Number.isFinite(r) && r >= 0).toBe(true);
        expect(r).toBeLessThanOrEqual(videoReserveUsd(e) * n + (voiced ? talkingReserveUsd(e) : 0) + 1e-12);
      }
    }
    const r = storyReserveUsdOf(ltx, n, false);
    expect(r).toBeGreaterThan(prev);
    prev = r;
  }
  // Rows with a broken scene list read 0 scenes in the in-flight SQL: still one clip reserve, never negative.
  expect(storyReserveUsdOf(ltx, 0, false)).toBeCloseTo(0.33, 9);
});

// ------------------------------------------------------------------ the stored draft (localStorage, hostile values)
test("readDraft never throws on tampered storage and keeps ids only", () => {
  const raws = [
    null,
    "",
    "not json",
    "null",
    "[]",
    "5",
    '{"v":2}',
    '{"v":1,"cards":"x"}',
    '{"v":1,"cards":[null,5,"s",{"line":7},{"line":"a","pick":"x","generationIds":"y"},{"line":"b","pick":5,"seq":-3,"join":"wipe","camera":"spin"}]}',
    '{"v":1,"step":"board","cards":[],"packId":"javascript:alert(1)","characterId":{"a":1},"aspect":"wide","voice":"zira"}',
    '{"v":1,"cards":[{"line":"a","pick":{"generationId":"https://evil.example/x.png","imageId":"8b8b8b8b-1111-4222-8333-444455556666"}}]}',
  ];
  for (const raw of raws) {
    const d = readDraft(raw);
    expect(d.v).toBe(1);
    expect(["write", "board"]).toContain(d.step);
    expect(d.packId === null || /^[0-9a-f-]{36}$/i.test(d.packId)).toBe(true);
    for (const c of d.cards) {
      expect(typeof c.line).toBe("string");
      expect(Number.isInteger(c.seq) && c.seq >= 0).toBe(true);
      expect(["cut", "dissolve", "continue"]).toContain(c.join);
      expect(c.pick === null || /^[0-9a-f-]{36}$/i.test(c.pick.generationId)).toBe(true);
    }
  }
  const d = readDraft(raws[9]);
  expect(d).toMatchObject({ step: "write", packId: null, characterId: null, aspect: "landscape" });
  expect(readDraft(raws[10]).cards[0].pick).toBeNull();
});
