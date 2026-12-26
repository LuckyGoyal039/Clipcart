/**
 * Hostile round, story scripts (web half, pure rules: no server, no DB; runs in the `api` project).
 *
 * Attacks lib/script-parse.ts, script-plan.ts, script-cast.ts, script-schemas.ts and the script reserve with odd
 * stories: colons in dialogue, URLs, "Note:", emoji-only names, RTL/bidi and zero-width characters, CRLF / CR,
 * 30000 / 30001 code points with astral characters, 2000 / 2001 lines, non-English lines, very long dialogue, 9+
 * speakers, names in different case, empty descriptions, nested parentheses. The core check: every story the parser
 * calls ready produces a plan the Python worker accepts (clipcart_core.video.script.parse_plan / parse_scenes,
 * mirrored in `pythonProblems` below), because the API stores exactly that plan and the worker refuses any other as
 * a FINAL failure after the user has queued the video.
 *
 * A test marked `test.fail` with "REAL BUG" states what SHOULD hold and fails on the code it was written against; it
 * flips to an unexpected pass (red) once the bug is fixed, so the marker can be removed then.
 */
import { expect, test } from "@playwright/test";
import { scriptReserveUsdOf, storyReserveUsdOf } from "../../src/lib/capacity-rule";
import {
  SCRIPT_DESC_MAX,
  SCRIPT_LINE_MAX,
  SCRIPT_MAX_CAST,
  SCRIPT_MAX_LINES,
  SCRIPT_MAX_S,
  SCRIPT_MAX_SCENES,
  SCRIPT_MAX_SETUPS,
  SCRIPT_NAME_MAX,
  SCRIPT_SAY_MAX,
  SCRIPT_SCENE_TEXT_MAX,
  SCRIPT_TEXT_MAX,
  assignCast,
  createScriptSchema,
  genderOf,
  parseScript,
  planScript,
  scriptKey,
  type ScriptPlan,
} from "../../src/lib/script-schemas";
import { NARRATOR_VOICE, VOICES } from "../../src/lib/voices";

const EMOJI = "\u{1F600}"; // one code point, two UTF-16 units
const cp = (s: string) => [...s].length;
const UUID = "8b8b8b8b-1111-4222-8333-444455556666";

/** Python str.strip() whitespace (str.isspace) that String.trim() keeps. */
const pyBlank = (s: string) => s.replace(/[\u0085\u001c-\u001f]/g, "").trim() === "";

/**
 * What clipcart_core.video.script.parse_plan + parse_scenes refuse in the plan the API stores (route.ts: settings.script
 * from planScript + the parsed names; scenes = plan.scenes). [] = the worker accepts it.
 */
function pythonProblems(plan: ScriptPlan, names: string[]): string[] {
  const out: string[] = [];
  if (plan.places.length > SCRIPT_MAX_SCENES) out.push(`places: ${plan.places.length} > ${SCRIPT_MAX_SCENES}`);
  for (const p of plan.places) if (cp(p) > SCRIPT_LINE_MAX) out.push(`place over ${SCRIPT_LINE_MAX}`);
  const nPlaces = Math.max(1, plan.places.length);
  if (names.length > SCRIPT_MAX_CAST) out.push(`cast: ${names.length}`);
  for (const n of names) if (cp(n) < 1 || cp(n) > SCRIPT_NAME_MAX || pyBlank(n)) out.push(`name "${n}" is ${cp(n)} code points`);
  if (plan.setups.length < 1 || plan.setups.length > SCRIPT_MAX_SETUPS) out.push(`setups: ${plan.setups.length}`);
  for (const s of plan.setups) {
    if (!(s.place >= 0 && s.place < nPlaces)) out.push("setup place out of range");
    if (s.cast.some((i) => i < 0 || i >= names.length) || new Set(s.cast).size !== s.cast.length) out.push("setup cast");
  }
  if (plan.scenes.length < 1 || plan.scenes.length > SCRIPT_MAX_SCENES) out.push(`scenes: ${plan.scenes.length}`);
  let prev = 1;
  for (const s of plan.scenes) {
    if (!Number.isInteger(s.line) || s.line < prev || s.line > SCRIPT_MAX_LINES) out.push(`line ${s.line}`);
    prev = s.line;
    if (cp(s.text) < 1 || cp(s.text) > SCRIPT_SCENE_TEXT_MAX || pyBlank(s.text)) out.push(`text of line ${s.line}`);
    if (cp(s.direction) > SCRIPT_DESC_MAX) out.push(`direction of line ${s.line}`);
    if (s.speaker !== null && !(s.speaker >= 0 && s.speaker < names.length)) out.push("speaker");
    if (!(s.place >= 0 && s.place < nPlaces)) out.push("scene place");
    if (!(s.setup >= 0 && s.setup < plan.setups.length)) out.push("scene setup");
    if (s.cast.some((i) => i < 0 || i >= names.length)) out.push("scene cast");
  }
  return out;
}

/** Parse + plan as the API does; returns the parse problems, or what the worker would refuse. */
function throughApi(story: string, narrator = true): { parse: string[]; worker: string[]; plan: ScriptPlan | null } {
  const parsed = parseScript(story);
  if (parsed.problems.length) return { parse: parsed.problems.map((p) => `${p.line}: ${p.message}`), worker: [], plan: null };
  const plan = planScript(parsed, { narrator });
  const names = parsed.characters.filter((c) => c.index !== null).map((c) => c.name);
  return { parse: [], worker: pythonProblems(plan, names), plan };
}

const scenesOf = (story: string) => parseScript(story).scenes.map((s) => [s.kind, s.speaker, s.text]);

// ------------------------------------------------------------------ line types
test("speaker lines: colons inside dialogue, times and URLs stay in the spoken text", () => {
  expect(scenesOf("ANNA: Meet me at 10:30: sharp. See https://example.com/a:b")).toEqual([
    ["dialogue", "anna", "Meet me at 10:30: sharp. See https://example.com/a:b"],
  ]);
  // A URL or a time at the start of a line is never a speaker.
  for (const line of ["https://example.com is down.", "http: nothing", "10:30 the train left.", "Visit http://x.y today."]) {
    const p = parseScript(line);
    expect(p.characters, line).toEqual([]);
    expect(p.scenes.map((s) => s.kind), line).toEqual(["action"]);
  }
});

test('stop words: "Note:", "Chapter 1:", "Scene 2:", "Time:", "Location:" lines are narration, never characters', () => {
  const p = parseScript(["Note: this is a note.", "NOTE: loud note", "Notes: x", "Chapter 1: The start", "Scene 2: Night", "Time: 10pm", "Location: Paris", "Title: Hi"].join("\n"));
  expect(p.characters).toEqual([]);
  expect(p.scenes.every((s) => s.kind === "action")).toBe(true);
  expect(p.scenes).toHaveLength(8);
});

test("emoji: an emoji-only name is an action line (never an empty character); emoji in a name or line are dropped", () => {
  const p = parseScript(`${EMOJI}${EMOJI}: hello\nANNA ${EMOJI}: hi ${EMOJI} there\n${EMOJI}\n\u{1F1EE}\u{1F1F3}`);
  expect(p.characters.map((c) => [c.key, c.name])).toEqual([["anna", "Anna"]]);
  expect(p.scenes.map((s) => [s.kind, s.text])).toEqual([
    ["action", ": hello"],
    ["dialogue", "hi there"],
  ]);
  for (const c of p.characters) expect(cp(c.name)).toBeGreaterThan(0);
});

test("bidi and zero-width joiner: RLO/PDF/LRM never reach the spoken text or the name", () => {
  const p = parseScript("\u202EANNA\u202C: hello \u202Eevil\u202C there\u200E\nBEN\u200D: hi");
  expect(p.characters.map((c) => c.key)).toEqual(["anna", "ben"]);
  for (const s of p.scenes) expect(s.text).not.toMatch(/[\u200D-\u200F\u202A-\u202E\u2066-\u2069]/);
  expect(p.text).not.toMatch(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/);
});

test("line ends: CRLF, lone CR and LF give the same scenes and line numbers; a leading BOM is ignored", () => {
  const lf = parseScript("ANNA: hi\nBEN: yo\n\nAnna waves.");
  for (const v of ["ANNA: hi\r\nBEN: yo\r\n\r\nAnna waves.\r\n", "ANNA: hi\rBEN: yo\r\rAnna waves.", "\uFEFFANNA: hi\nBEN: yo\n\nAnna waves."]) {
    const p = parseScript(v);
    expect(p.problems).toEqual([]);
    expect(p.scenes).toEqual(lf.scenes);
    expect(p.characters.map((c) => c.key)).toEqual(["anna", "ben"]);
  }
});

test("names in different case are one character (ANNA, Anna, ANNA with spaces)", () => {
  const p = parseScript("ANNA: one\nAnna: two\n  ANNA  : three\nANNA   LEE: four\nAnna Lee: five");
  expect(p.characters.map((c) => c.key)).toEqual(["anna", "anna lee"]);
  expect(p.scenes.map((s) => s.speaker)).toEqual(["anna", "anna", "anna", "anna lee", "anna lee"]);
  expect(scriptKey("  ANNA   Lee ")).toBe("anna lee");
});

// Was a real bug (spec deviation): a lower-case "anna:" was narration. Rule now: a label not in capitals is a speaker
// only when it names a character met earlier in the story, so "so: then he left" or an unknown "bob:" stay narration.
test("a lower-case speaker label (anna:) is the same character as ANNA, not narration", () => {
  const p = parseScript("ANNA: hi\nanna: lower case line\nbob: who?\nso: then he left");
  expect(p.scenes.map((s) => [s.kind, s.speaker])).toEqual([
    ["dialogue", "anna"],
    ["dialogue", "anna"],
    ["action", null],
    ["action", null],
  ]);
  expect(p.characters.map((c) => c.key)).toEqual(["anna"]);
});

test("zero-width characters (U+200B-U+200D, U+2060, U+FEFF) inside a name are removed, so the name still parses", () => {
  const p = parseScript("AN\u200BNA: hi\nB\u2060EN\u200C: yo\nCA\uFEFFRL: hey\nDo\u200Dra smiles.");
  expect(p.characters.map((c) => [c.key, c.name])).toEqual([
    ["anna", "Anna"],
    ["ben", "Ben"],
    ["carl", "Carl"],
  ]);
  expect(p.text).not.toMatch(/[\u200B-\u200D\u2060\uFEFF]/);
  expect(p.scenes.at(-1)).toMatchObject({ kind: "action", text: "Dora smiles." });
});

test("descriptions: the first non-empty parenthetical describes; (V.O.) and (whispering) are directions; nested parens never crash", () => {
  const p = parseScript("ANNA (): one\nANNA (V.O.): two\nANNA (whispering): three\nANNA (a tall woman): four\nANNA (a girl): five");
  expect(p.characters[0].description).toBe("a tall woman");
  expect(p.scenes.map((s) => s.direction)).toEqual(["", "V.O.", "whispering", "", "a girl"]);
  const nested = parseScript("BEN (an old man (retired)): Hi there.");
  expect(nested.problems).toEqual([]);
  expect(nested.scenes).toHaveLength(1);
  expect(cp(nested.scenes[0].text)).toBeGreaterThan(0);
  // A description longer than the limit is cut, never refused.
  const long = parseScript(`CARL (${"tall ".repeat(80).trim()}): Hi.`);
  expect(cp(long.characters[0].description)).toBeLessThanOrEqual(SCRIPT_DESC_MAX);
});

// ------------------------------------------------------------------ size limits
test("30000 / 30001 code points: astral characters count once, in the parser and the request body", () => {
  const story = `ANNA: Hello.\n${EMOJI.repeat(SCRIPT_TEXT_MAX - 13)}`;
  expect(cp(story)).toBe(SCRIPT_TEXT_MAX);
  expect(story.length).toBeGreaterThan(SCRIPT_TEXT_MAX); // UTF-16 is longer
  expect(createScriptSchema.safeParse({ story }).success).toBe(true);
  expect(parseScript(story).problems).toEqual([]);
  expect(cp(parseScript(story).text)).toBeLessThanOrEqual(SCRIPT_TEXT_MAX); // videos_prompt_check
  expect(createScriptSchema.safeParse({ story: story + "a" }).success).toBe(false);
  // 30000 code points of plain letters on one line: no problem, chunked into scenes, cut at 12 minutes.
  const one = `ANNA: ${"a".repeat(SCRIPT_TEXT_MAX - 6)}`;
  const r = throughApi(one);
  expect(r.parse).toEqual([]);
  expect(r.worker).toEqual([]);
  expect(r.plan!.durationS).toBeLessThanOrEqual(SCRIPT_MAX_S);
});

test("2000 lines are fine, 2001 are refused; trailing blank lines do not count", () => {
  const lines = Array.from({ length: SCRIPT_MAX_LINES }, (_, i) => (i % 2 ? "" : "Birds sing."));
  expect(parseScript(lines.join("\n")).problems).toEqual([]);
  expect(parseScript(lines.join("\n") + "\n\n\n\n").problems).toEqual([]);
  const over = parseScript([...lines, "Birds sing."].join("\n"));
  expect(over.problems).toEqual([{ line: 0, message: expect.stringContaining(String(SCRIPT_MAX_LINES)) }]);
});

test("non-English lines are refused with their line number; Latin accents are fine", () => {
  for (const [line, ok] of [
    ["ANNA: Привет.", false],
    ["ANNA: Γειά σου.", false],
    ["ANNA: 你好", false],
    ["ANNA: مرحبا", false],
    ["ANNA: שלום", false],
    ["ANNA: नमस्ते", false],
    ["ANNA: ¿Qué tal? Ça va, naïve café.", true],
    ["ANNA: Straße", true],
  ] as const) {
    const p = parseScript(`BEN: Hi.\n${line}`);
    if (ok) expect(p.problems, line).toEqual([]);
    else expect(p.problems, line).toEqual([{ line: 2, message: expect.stringContaining("English") }]);
  }
});

test("a very long dialogue line splits into consecutive scenes of the same speaker and line, words kept in order", () => {
  const words = Array.from({ length: 300 }, (_, i) => `Sentence ${i} is here.`).join(" ");
  const p = parseScript(`ANNA: ${words}`);
  expect(p.scenes.length).toBeGreaterThan(10);
  for (const s of p.scenes) {
    expect(s).toMatchObject({ kind: "dialogue", speaker: "anna", line: 1 });
    expect(cp(s.text)).toBeLessThanOrEqual(SCRIPT_SAY_MAX);
  }
  expect(p.scenes.map((s) => s.text).join(" ")).toBe(words);
  // One "word" with no space at all is cut anywhere, never one scene over the limit.
  const blob = parseScript(`ANNA: ${"x".repeat(5000)}`);
  for (const s of blob.scenes) expect(cp(s.text)).toBeLessThanOrEqual(SCRIPT_SAY_MAX);
  expect(blob.scenes.map((s) => s.text).join("")).toBe("x".repeat(5000));
});

// ------------------------------------------------------------------ cast
test("9+ speakers: the first 8 are on screen; later ones talk off screen over a wide, and the narrator is forced on", () => {
  const names = "ANNA BEN CARL DORA EVE FRED GINA HUGO IVAN JUNE".split(" ");
  const p = parseScript(names.map((n) => `${n}: Hello from ${n.toLowerCase()}.`).join("\n"));
  expect(p.characters.map((c) => c.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, null, null]);
  const plan = planScript(p, { narrator: false });
  expect(plan).toMatchObject({ narrator: true, narratorForced: true, castSize: 8 });
  for (const s of plan.scenes.slice(8)) expect(s).toMatchObject({ kind: "dialogue", speaker: null, shot: "wide" });
  for (const s of plan.scenes.slice(0, 8)) expect(s.shot).toBe("single");
  expect(assignCast(p)).toHaveLength(8);
});

test("gender cues are whole words only; ties are neutral", () => {
  expect(genderOf("a tall woman in red")).toBe("female");
  expect(genderOf("Mrs. Smith, a retired teacher")).toBe("female");
  expect(genderOf("the manager of a shell company")).toBe("neutral"); // man / she inside words
  expect(genderOf("Hermione's himself")).toBe("neutral");
  expect(genderOf("her husband")).toBe("neutral");
  expect(genderOf("an old man and his son")).toBe("male");
  expect(genderOf("")).toBe("neutral");
});

test("voices: no character ever gets the narrator's voice (default or the one the user picked)", () => {
  const p = parseScript("ANNA (a woman): a\nBEN (a man): b\nCARL: c\nDORA (a girl): d\nEVE (a lady): e\nFRED (a boy): f\nGINA: g\nHUGO: h");
  for (const narrator of [NARRATOR_VOICE, "en_us_female", "en_us_male", null] as const) {
    const cast = assignCast(p, narrator as never);
    expect(cast).toHaveLength(8);
    for (const c of cast) {
      expect(c.voice).not.toBe(NARRATOR_VOICE);
      if (narrator) expect(c.voice).not.toBe(narrator);
      expect(VOICES.some((v) => v.id === c.voice)).toBe(true);
    }
  }
});

// ------------------------------------------------------------------ the plan the worker reads
const CORPUS: [string, string][] = [
  ["plain dialogue", "@ a small kitchen\nANNA (a young woman): Good morning.\nBEN (an old man): Morning, Anna.\nAnna pours the coffee."],
  ["only narration", "The sun rises over the hills.\nBirds sing.\nA dog barks."],
  ["10 speakers", "ANNA BEN CARL DORA EVE FRED GINA HUGO IVAN JUNE".split(" ").map((n) => `${n}: I am ${n.toLowerCase()}.`).join("\n")],
  ["long dialogue", `ANNA: ${"This is a very long sentence that keeps going and going. ".repeat(400)}`],
  ["long action", `${"The wind moves the tall grass across the empty field at dusk. ".repeat(450)}`],
  ["no spaces", `ANNA: ${"y".repeat(29000)}`],
  ["emoji and bidi", `${EMOJI}: x\n\u202EANNA\u202C ${EMOJI}: hi\nBEN\u200D: yo\nAnna smiles ${EMOJI}.`],
  ["crlf", "INT. KITCHEN - DAY\r\nANNA: hi\r\n\r\nEXT. GARDEN - NIGHT\r\nBEN: yo\r\nBen digs.\r\n"],
  ["36+ setups", Array.from({ length: 50 }, (_, i) => `@ room ${i}\nANNA: Line ${i}.\nBEN: Reply ${i}.\nAnna walks around room ${i}.`).join("\n")],
  ["many speakers per place", Array.from({ length: 40 }, (_, i) => `@ hall ${i % 3}\nANNA: a${i}\nBEN: b${i}\nCARL: c${i}\nDORA: d${i}\nEveryone dances.`).join("\n")],
  ["160+ short lines", Array.from({ length: 400 }, (_, i) => `ANNA: Hi ${i}.`).join("\n")],
  ["2000 lines", Array.from({ length: 2000 }, (_, i) => (i % 2 ? "" : `BEN: L${i}.`)).join("\n")],
  ["long names", "ANNA MARIE DE LA: hi\nMAXIMILIAN ALEXANDER VON HABSBURG: yo\nJean-Luc O'Brien: bonjour\nR2-D2: beep"],
  ["max-length name", `${"A".repeat(SCRIPT_NAME_MAX)}: hi`],
  ["directions", `ANNA (${"d".repeat(300)}): hi\nANNA (${"e".repeat(300)}): yo (${"f".repeat(300)}) there`],
  ["long place", `@ ${"p".repeat(500)}\nANNA: hi`],
  ["block dialogue", "ANNA:\nhello\n(softly)\nthere\n\nBEN:\nyo\n"],
];

test("every story the parser calls ready gives a plan the Python worker accepts (corpus)", () => {
  for (const [label, story] of CORPUS) {
    for (const narrator of [true, false]) {
      const r = throughApi(story, narrator);
      expect(r.parse, label).toEqual([]);
      expect(r.worker, `${label} (narrator ${narrator})`).toEqual([]);
      expect(r.plan!.durationS, label).toBeGreaterThanOrEqual(2);
      expect(r.plan!.durationS, label).toBeLessThanOrEqual(SCRIPT_MAX_S);
      expect(r.plan!.seconds, label).toBeLessThanOrEqual(SCRIPT_MAX_S + 1e-9);
      // Cut with no warning: never a problem, and plannedCut names a line at or after the last kept scene.
      if (r.plan!.plannedCut) expect(r.plan!.plannedCut.line, label).toBeGreaterThanOrEqual(r.plan!.scenes.at(-1)!.line);
      else expect(r.plan!.scenes.length, label).toBe(parseScript(story).scenes.length);
    }
  }
});

test("random stories (seeded fuzz): parser-ready text always gives a plan the worker accepts", () => {
  let seed = 20261226;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const NAMES = ["ANNA", "Ben", "CARL (a man)", "Dora (a woman)", "EVE (whispering)", "Dr. Fred", "GINA LEE", "HUGO", "IVAN", "JUNE", "Kim"];
  const PIECES = ["Hello there.", "What? No!", "It is 10:30: late.", `Ha ${EMOJI}`, "(beat) okay.", "a".repeat(250), "Wait… really?", "See https://x.y"];
  let ready = 0;
  for (let k = 0; k < 150; k++) {
    const lines: string[] = [];
    const n = 1 + rnd(120);
    for (let i = 0; i < n; i++) {
      const t = rnd(10);
      if (t === 0) lines.push(rnd(2) ? `@ place ${rnd(5)}` : `INT. ROOM ${rnd(5)} - DAY`);
      else if (t === 1) lines.push("");
      else if (t < 7) lines.push(`${NAMES[rnd(NAMES.length)]}: ${PIECES[rnd(PIECES.length)]}`);
      else lines.push(`${NAMES[rnd(NAMES.length)].split(" ")[0]} ${PIECES[rnd(PIECES.length)]}`);
    }
    const story = lines.join(rnd(3) === 0 ? "\r\n" : "\n");
    const r = throughApi(story, rnd(2) === 0);
    if (r.parse.length) continue;
    ready++;
    expect(r.worker, story.slice(0, 200)).toEqual([]);
  }
  expect(ready).toBeGreaterThan(100);
});

// Was a real bug (medium): the plan stored every parsed place (also those after the cut), and the worker refuses more
// than SCRIPT_MAX_SCENES places. The plan now keeps only the places its scenes use, numbered by first use.
test("a story with more than 160 place lines still gives a plan the worker accepts", () => {
  const story = Array.from({ length: 170 }, (_, i) => `INT. ROOM ${i} - DAY\nANNA: Line ${i}.`).join("\n");
  const r = throughApi(story);
  expect(r.parse).toEqual([]);
  expect(r.plan!.scenes.length).toBeLessThanOrEqual(SCRIPT_MAX_SCENES);
  expect(r.worker).toEqual([]);
  expect(r.plan!.places).toHaveLength(r.plan!.scenes.length);
  expect(r.plan!.scenes.map((s) => r.plan!.places[s.place])).toEqual(r.plan!.scenes.map((s) => `room ${s.text.match(/\d+/)![0]}, day`));
});

// Was a real bug (low): String.toLowerCase("İ") is two code points, so a long all-caps "İ" name grew past
// SCRIPT_NAME_MAX. Display names are NFC now and fall back to the label as typed when case mapping makes them too long.
test("a stored cast name never exceeds SCRIPT_NAME_MAX code points (İ expands when lower-cased)", () => {
  const r = throughApi(`${"İ".repeat(30)}: Merhaba means hello.`);
  expect(r.parse).toEqual([]);
  expect(r.worker).toEqual([]);
  const name = parseScript("İBRAHİM: Merhaba.").characters[0].name;
  expect(name).toBe(name.normalize("NFC"));
});

// ------------------------------------------------------------------ request body and reserve
test("request body: uppercase UUIDs, a cast row per character only once by exact key, 9 rows refused", () => {
  const ref = { kind: "character_photo", characterId: UUID.toUpperCase(), photoId: UUID.toUpperCase() };
  const row = (key: string) => ({ key, gender: "female", voice: "en_us_female", image: ref });
  expect(createScriptSchema.safeParse({ story: "ANNA: hi", cast: [row("anna")] }).success).toBe(true);
  expect(createScriptSchema.safeParse({ story: "ANNA: hi", cast: [row("anna"), row("anna")] }).success).toBe(false);
  expect(createScriptSchema.safeParse({ story: "ANNA: hi", cast: Array.from({ length: 9 }, (_, i) => row(`p${i}`)) }).success).toBe(false);
  // Control characters never reach a description or the style (they go into jsonb and the keyframe prompts).
  expect(createScriptSchema.safeParse({ story: "ANNA: hi", cast: [{ ...row("anna"), description: "a\u0000b" }] }).success).toBe(false);
  expect(createScriptSchema.safeParse({ story: "ANNA: hi", style: "x\u0007" }).success).toBe(false);
  expect(createScriptSchema.safeParse({ story: "ANNA: hi", seed: -1 }).success).toBe(false);
  expect(createScriptSchema.safeParse({ story: "ANNA: hi", seed: 1.5 }).success).toBe(false);
});

test("reserve: the largest script fits CI's $1.00 budget alone and grows with scenes and setups; prod pays the story price + per setup", () => {
  const ci = { VIDEO_RESERVE_USD: 0.01, TALKING_RESERVE_USD: 0.01 };
  const max = scriptReserveUsdOf(ci, SCRIPT_MAX_SCENES, SCRIPT_MAX_SETUPS);
  expect(max).toBeLessThan(1.0);
  expect(scriptReserveUsdOf(ci, 1, 1)).toBeGreaterThan(0);
  for (let s = 1; s < SCRIPT_MAX_SCENES; s++) expect(scriptReserveUsdOf(ci, s + 1, 1)).toBeGreaterThanOrEqual(scriptReserveUsdOf(ci, s, 1));
  for (let k = 1; k < SCRIPT_MAX_SETUPS; k++) expect(scriptReserveUsdOf(ci, 10, k + 1)).toBeGreaterThan(scriptReserveUsdOf(ci, 10, k));
  const prod = { CLIPCART_VIDEO_ENGINE: "ltx_modal", CLIPCART_TALKING_ENGINE: "ditto_modal" };
  const story = storyReserveUsdOf(prod, 144, true);
  expect(scriptReserveUsdOf(prod, 144, 36)).toBeCloseTo(story + 36 * 0.01, 6);
  expect(scriptReserveUsdOf(prod, 0, 0)).toBeGreaterThan(0);
});
