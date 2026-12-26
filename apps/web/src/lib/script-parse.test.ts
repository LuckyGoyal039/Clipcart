import { describe, expect, it } from "vitest";
import { normalizeScript, parseScript, scriptKey, splitChunks } from "./script-parse";
import { SCRIPT_LINE_MAX, SCRIPT_MAX_CAST, SCRIPT_MAX_LINES, SCRIPT_SAY_MAX, SCRIPT_TEXT_MAX } from "./script-schemas";

const cpLen = (s: string) => [...s].length;

describe("normalizeScript", () => {
  it("NFC, LF, tabs, controls, bidi and lone surrogates; lines trimmed; trailing blank lines dropped", () => {
    expect(normalizeScript("Cafe\u0301\r\n\tANNA:\u0007 hi\u202E\r\n\n")).toBe("Café\nANNA: hi");
    expect(normalizeScript("a\uD800b")).toBe("ab");
    expect(normalizeScript("  x  \n\n  y ")).toBe("x\n\ny");
  });
});

describe("parseScript", () => {
  it("reads places, speakers with descriptions, dialogue blocks and action lines", () => {
    const p = parseScript(
      [
        "@ a small kitchen, morning",
        "ANNA (a tall woman in a red coat): Good morning.",
        "Ben enters and sits down.",
        "BEN (an old man with a grey beard):",
        "Morning, Anna.",
        "(yawning)",
        "Is there coffee?",
        "",
        "INT. RAINY STREET - NIGHT",
        "Anna (angry): Where were you?",
      ].join("\n"),
    );
    expect(p.problems).toEqual([]);
    expect(p.places).toEqual(["a small kitchen, morning", "rainy street, night"]);
    expect(p.characters.map((c) => [c.key, c.name, c.description, c.firstLine, c.index])).toEqual([
      ["anna", "Anna", "a tall woman in a red coat", 2, 0],
      ["ben", "Ben", "an old man with a grey beard", 4, 1],
    ]);
    expect(p.scenes.map((s) => [s.line, s.kind, s.speaker, s.text, s.direction, s.place, s.named])).toEqual([
      [2, "dialogue", "anna", "Good morning.", "", 0, []],
      [3, "action", null, "Ben enters and sits down.", "", 0, ["ben"]],
      [4, "dialogue", "ben", "Morning, Anna. Is there coffee?", "yawning", 0, []],
      [10, "dialogue", "anna", "Where were you?", "angry", 1, []],
    ]);
    expect(p.lines).toBe(10);
  });

  it("a first parenthetical that reads like a direction stays a direction", () => {
    const p = parseScript("ANNA (whispering): Run.\nANNA (V.O.): Now.\nANNA (a nurse): Go.");
    expect(p.characters[0].description).toBe("a nurse");
    expect(p.scenes.map((s) => s.direction)).toEqual(["whispering", "V.O.", ""]);
  });

  it("stop words, pronouns, lower-case words and long labels are never speakers", () => {
    const p = parseScript(
      ["Chapter 1: The start", "Note: bring tea", "She said: hello", "Anna whispered: run", "Time: 10:30", "One Two Three Four Five: no", "https://example.com"].join("\n"),
    );
    expect(p.characters).toEqual([]);
    expect(p.scenes.every((s) => s.kind === "action")).toBe(true);
    expect(p.scenes).toHaveLength(7);
  });

  it("accepts titles, particles, apostrophes and capitals in names", () => {
    const p = parseScript("DR. SMITH: Sit.\nMaria de la Cruz: Thanks.\nO'BRIEN: Hey.");
    expect(p.characters.map((c) => c.name)).toEqual(["Dr. Smith", "Maria de la Cruz", "O'Brien"]);
    expect(scriptKey("  Maria   DE la cruz ")).toBe("maria de la cruz");
  });

  it("text before any place gets the empty place; '@' with nothing after is a problem", () => {
    const p = parseScript("A door opens.\n@\nANNA: Hi.");
    expect(p.places).toEqual([""]);
    expect(p.problems).toEqual([{ line: 2, message: "Write a place after the @." }]);
  });

  it("a story with no names is all action", () => {
    const p = parseScript("The sun rises over the hills.\nBirds sing.");
    expect(p.characters).toEqual([]);
    expect(p.scenes.map((s) => s.kind)).toEqual(["action", "action"]);
  });

  it("removes emoji from names and text; an emoji-only line is a blank line", () => {
    const p = parseScript("ANNA😀: Hi 👋 there!\n🎉🎉\nBEN: Yo.");
    expect(p.characters.map((c) => c.name)).toEqual(["Anna", "Ben"]);
    expect(p.scenes.map((s) => s.text)).toEqual(["Hi there!", "Yo."]);
  });

  it("refuses non-English lines with their line number", () => {
    const p = parseScript("ANNA: Hello.\nBEN: Привет.\nAnna: Café?");
    expect(p.problems).toEqual([{ line: 2, message: "English only for now: the voices cannot read this line." }]);
  });

  it("splits long dialogue at sentence ends and long action lines into chunks", () => {
    const sentence = "This is one fairly ordinary sentence of speech. ";
    const p = parseScript(`ANNA: ${sentence.repeat(12)}\n${"The wind howls through the trees. ".repeat(12)}`);
    const say = p.scenes.filter((s) => s.kind === "dialogue");
    const act = p.scenes.filter((s) => s.kind === "action");
    expect(say.length).toBeGreaterThan(1);
    expect(act.length).toBeGreaterThan(1);
    for (const s of say) expect(cpLen(s.text)).toBeLessThanOrEqual(SCRIPT_SAY_MAX);
    for (const s of act) expect(cpLen(s.text)).toBeLessThanOrEqual(SCRIPT_LINE_MAX);
    expect(say.every((s) => s.line === 1)).toBe(true);
    expect(act.every((s) => s.line === 2)).toBe(true);
  });

  it("only the first SCRIPT_MAX_CAST speakers are on screen", () => {
    const names = Array.from({ length: SCRIPT_MAX_CAST + 2 }, (_, i) => `Person${String.fromCharCode(65 + i)}`);
    const p = parseScript(names.map((n) => `${n}: Hello.`).join("\n"));
    expect(p.characters.map((c) => c.index)).toEqual([...names.slice(0, SCRIPT_MAX_CAST).map((_, i) => i), null, null]);
  });

  it("refuses too long or too many lines; an empty story is a problem", () => {
    expect(parseScript("a".repeat(SCRIPT_TEXT_MAX + 1)).problems[0]).toMatchObject({ line: 0 });
    expect(parseScript("a\n".repeat(SCRIPT_MAX_LINES + 1)).problems.some((p) => p.line === 0 && /lines/.test(p.message))).toBe(true);
    expect(parseScript(" \n\n").problems).toEqual([{ line: 0, message: "Write at least one line of story." }]);
  });

  it("names a character in an action line by full name or first name", () => {
    const p = parseScript("ANNA SMITH: Hi.\nDR. LEE: Hello.\nAnna waves at Dr. Lee.\nLee nods.");
    expect(p.scenes.filter((s) => s.kind === "action").map((s) => s.named)).toEqual([["anna smith", "dr. lee"], ["dr. lee"]]);
  });
});

describe("splitChunks", () => {
  it("keeps every word, packs sentences and hard-splits an endless word", () => {
    const t = "One. Two two. Three three three! " + "x".repeat(25);
    const out = splitChunks(t, 12);
    for (const c of out) expect(cpLen(c)).toBeLessThanOrEqual(12);
    expect(out.join(" ").replace(/\s+/g, "")).toBe(t.replace(/\s+/g, ""));
    expect(splitChunks("...wait", 100)).toEqual(["...wait"]);
  });
});
