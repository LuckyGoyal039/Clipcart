import { describe, expect, it } from "vitest";
import { parseScript } from "./script-parse";
import { planScript, sceneSeconds } from "./script-plan";
import { LEAD_S, SCRIPT_MAX_S, SCRIPT_MAX_SCENES, SCRIPT_MAX_SETUPS, SCRIPT_MIN_SCENE_S, SCRIPT_PAD_S, SCRIPT_SEAM_S, TAIL_S } from "./script-schemas";

const plan = (text: string, narrator = false) => planScript(parseScript(text), { narrator });

describe("sceneSeconds", () => {
  it("is 5 s silent or for short speech, else chars / 14 plus the pads", () => {
    expect(sceneSeconds("Hi.", false)).toBe(SCRIPT_MIN_SCENE_S);
    expect(sceneSeconds("Hi.", true)).toBe(SCRIPT_MIN_SCENE_S);
    const long = "a".repeat(140);
    expect(sceneSeconds(long, true)).toBeCloseTo(10 + LEAD_S + TAIL_S + 2 * SCRIPT_PAD_S, 9);
    expect(sceneSeconds(long, false)).toBe(SCRIPT_MIN_SCENE_S);
  });
});

describe("planScript", () => {
  const story = [
    "@ a small kitchen",
    "ANNA (a young woman): Good morning.",
    "BEN (an old man): Morning.",
    "Anna pours coffee.",
    "ANNA: Sleep well?",
    "@ a park",
    "The wind blows.",
  ].join("\n");

  it("dialogue is a single of the speaker, action a wide of who it names (everyone seen in the place when nobody)", () => {
    const p = plan(story);
    expect(p.scenes.map((s) => [s.line, s.kind, s.speaker, s.shot, s.cast, s.place])).toEqual([
      [2, "dialogue", 0, "single", [0], 0],
      [3, "dialogue", 1, "single", [1], 0],
      [4, "action", null, "wide", [0], 0],
      [5, "dialogue", 0, "single", [0], 0],
      [7, "action", null, "wide", [], 1],
    ]);
    // Anna's kitchen single is reused; setups are numbered by first use.
    expect(p.scenes.map((s) => s.setup)).toEqual([0, 1, 2, 0, 3]);
    expect(p.setups).toEqual([
      { shot: "single", place: 0, cast: [0], text: "" },
      { shot: "single", place: 0, cast: [1], text: "" },
      { shot: "wide", place: 0, cast: [0], text: "Anna pours coffee." },
      { shot: "wide", place: 1, cast: [], text: "The wind blows." },
    ]);
    expect(p.places).toEqual(["a small kitchen", "a park"]);
    expect(p.castSize).toBe(2);
    expect(p.plannedCut).toBeNull();
    expect(p.narrator).toBe(false);
  });

  it("length: scene seconds minus a seam each; action is spoken only with the narrator", () => {
    const silent = plan(story);
    expect(silent.seconds).toBeCloseTo(5 * SCRIPT_MIN_SCENE_S - 4 * SCRIPT_SEAM_S, 9);
    expect(silent.durationS).toBe(23);
    expect(silent.speechS).toBeCloseTo(("Good morning.".length + "Morning.".length + "Sleep well?".length) / 14, 9);
    const narrated = plan(story, true);
    expect(narrated.narrator).toBe(true);
    expect(narrated.speechS).toBeGreaterThan(silent.speechS);
  });

  it("an action line with nobody named shows everyone seen in its place", () => {
    const p = plan("@ a room\nANNA: Hi.\nBEN: Hey.\nThe lights go out.");
    expect(p.scenes[2]).toMatchObject({ shot: "wide", cast: [0, 1] });
  });

  it("a speaker past the 8th talks off screen over the place's wide and turns the narrator on", () => {
    const names = ["Ann", "Bea", "Cal", "Dee", "Eve", "Fay", "Gus", "Hal", "Ivy"];
    const p = plan(["@ a hall", ...names.map((n) => `${n}: Hello.`)].join("\n"));
    expect(p.castSize).toBe(8);
    const last = p.scenes.at(-1)!;
    expect(last).toMatchObject({ kind: "dialogue", speaker: null, shot: "wide" });
    expect(p.setups[last.setup]).toMatchObject({ shot: "wide", text: "" });
    expect(p.narrator).toBe(true);
    expect(p.narratorForced).toBe(true);
    expect(plan(["@ a hall", ...names.map((n) => `${n}: Hello.`)].join("\n"), true).narratorForced).toBe(false);
  });

  it("cuts at 12 minutes with no warning: plannedCut names the first line left out", () => {
    const line = `ANNA: ${"Word ".repeat(50).trim()}.`; // ~250 characters: about 18.9 s each
    const text = Array.from({ length: 60 }, () => line).join("\n");
    const p = plan(text);
    expect(p.seconds).toBeLessThanOrEqual(SCRIPT_MAX_S);
    expect(p.durationS).toBeLessThanOrEqual(SCRIPT_MAX_S);
    expect(p.plannedCut).toEqual({ line: p.scenes.length + 1, lines: 60 });
    // One more scene would have passed the cap.
    const per = sceneSeconds(p.scenes[0].text, true);
    expect(p.seconds + per - SCRIPT_SEAM_S).toBeGreaterThan(SCRIPT_MAX_S);
  });

  it("never plans more than SCRIPT_MAX_SCENES scenes", () => {
    const text = Array.from({ length: SCRIPT_MAX_SCENES + 5 }, (_, i) => `Thing ${i} happens.`).join("\n");
    const p = plan(text);
    // 159 silent scenes of 5 s fit (159 x 5 - 158 x 0.5 = 716 s); a 160th would make 720.5 s.
    expect(p.scenes).toHaveLength(159);
    expect(p.scenes.length).toBeLessThanOrEqual(SCRIPT_MAX_SCENES);
    expect(p.plannedCut).toEqual({ line: 160, lines: SCRIPT_MAX_SCENES + 5 });
    expect(p.durationS).toBe(716);
  });

  it("never makes more than SCRIPT_MAX_SETUPS setups; later scenes reuse one of their place (or the speaker's single)", () => {
    const lines: string[] = [];
    for (let place = 0; place < 12; place++) {
      lines.push(`@ room ${place}`, "ANNA (a woman): Hi.", "BEN (a man): Hey.", "CAL: Yo.", `Something happens in room ${place}.`);
    }
    const p = plan(lines.join("\n"));
    expect(p.setups.length).toBe(SCRIPT_MAX_SETUPS);
    for (const s of p.scenes) {
      expect(s.setup).toBeLessThan(p.setups.length);
      expect(s.shot).toBe(p.setups[s.setup].shot);
      expect(s.cast).toEqual(p.setups[s.setup].cast);
    }
    // Every on-screen speaker's line still shows that speaker when a single of them exists anywhere.
    for (const s of p.scenes.filter((x) => x.kind === "dialogue" && x.shot === "single")) expect(s.cast).toEqual([s.speaker!]);
    // Setups are numbered by first use.
    const firstUse = [...new Set(p.scenes.map((s) => s.setup))];
    expect(firstUse).toEqual(firstUse.slice().sort((a, b) => a - b));
  });

  it("an empty story plans nothing", () => {
    const p = plan("");
    expect(p.scenes).toEqual([]);
    expect(p.setups).toEqual([]);
    expect(p.durationS).toBe(2);
  });
});
