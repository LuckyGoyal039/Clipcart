/**
 * The shot plan of a parsed story (pure; the form shows its length, the API stores it).
 *
 * Scenes: one per parsed scene, in order, until the video would pass the model's longest video (SCRIPT_MAX_S, or less) or SCRIPT_MAX_SCENES scenes;
 * the rest is cut with no warning (plannedCut names the first story line left out; the worker may cut earlier once it
 * has measured the real speech).
 *
 * Shots (v1): a line of dialogue by an on-screen character is a "single" of the speaker (lip-synced); an action line,
 * and dialogue by an off-screen speaker, is a "wide" of the characters it names (everyone seen in that place when it
 * names nobody). Setups (one keyframe each, at most SCRIPT_MAX_SETUPS) are made in this order while there is room:
 *   1. a single per (place, speaker), by first use;
 *   2. an own wide per action line (its picture shows that action);
 *   3. one shared wide per place for the wide scenes left.
 * A scene that got no setup reuses one: a single -> the speaker's nearest earlier single (any place), a wide -> the
 * place's nearest earlier wide; then anything in the place; then the first setup. Setups are numbered in order of
 * first use, so the first scenes' pictures are made first.
 *
 * Length: a spoken scene lasts max(5, characters / 14 + LEAD_S + TAIL_S + 2 x SCRIPT_PAD_S) seconds, a silent one 5 s;
 * every seam costs SCRIPT_SEAM_S.
 */
import type { ParsedScript } from "@/lib/script-parse";
import {
  LEAD_S,
  SCRIPT_CHARS_PER_SECOND,
  SCRIPT_MAX_S,
  SCRIPT_MAX_SCENES,
  SCRIPT_MAX_SETUPS,
  SCRIPT_MIN_SCENE_S,
  SCRIPT_PAD_S,
  SCRIPT_SEAM_S,
  TAIL_S,
  type ScriptCut,
  type ScriptScene,
  type ScriptShot,
} from "@/lib/script-schemas";

/** Most characters drawn in one wide picture (more faces than that come out as a crowd). */
const WIDE_CAST_MAX = 4;

/** One planned setup; `text` is the action it shows ("" = a plain view of the place and its people). */
export type PlannedSetup = { shot: ScriptShot; place: number; cast: number[]; text: string };

export type ScriptPlan = {
  scenes: ScriptScene[];
  setups: PlannedSetup[];
  places: string[];
  /** Estimated length (seconds, unrounded) and the whole seconds stored in videos.duration_s (2..SCRIPT_MAX_S). */
  seconds: number;
  durationS: number;
  /** Seconds of speech in the kept scenes. */
  speechS: number;
  /** The narrator is on: asked for, or needed because someone talks off screen. */
  narrator: boolean;
  /** True when off-screen speakers turned the narrator on although it was off. */
  narratorForced: boolean;
  /** Characters on screen (cast indices 0..n-1). */
  castSize: number;
  plannedCut: ScriptCut | null;
};

const cpLen = (s: string) => [...s].length;

/** Estimated seconds of one scene. */
export function sceneSeconds(text: string, spoken: boolean): number {
  if (!spoken) return SCRIPT_MIN_SCENE_S;
  return Math.max(SCRIPT_MIN_SCENE_S, cpLen(text) / SCRIPT_CHARS_PER_SECOND + LEAD_S + TAIL_S + 2 * SCRIPT_PAD_S);
}

/**
 * Plan the scenes, setups and length. `narrator`: does the narrator read the action lines? `maxS`: the longest video
 * (the model's, scriptMaxS; default SCRIPT_MAX_S).
 */
export function planScript(parsed: ParsedScript, opts: { narrator: boolean; maxS?: number }): ScriptPlan {
  const maxS = Math.min(SCRIPT_MAX_S, opts.maxS ?? SCRIPT_MAX_S);
  const castOf = new Map(parsed.characters.map((c) => [c.key, c.index] as const));
  const castSize = parsed.characters.filter((c) => c.index !== null).length;
  const offScreen = parsed.scenes.some((s) => s.kind === "dialogue" && castOf.get(s.speaker ?? "") == null);
  const narrator = opts.narrator || offScreen;

  // 1. Scenes up to the length cap.
  type Draft = { line: number; kind: ScriptScene["kind"]; speaker: number | null; text: string; direction: string; place: number; named: number[] };
  const drafts: Draft[] = [];
  let total = 0;
  let speechS = 0;
  let plannedCut: ScriptCut | null = null;
  for (const s of parsed.scenes) {
    const speaker = s.kind === "dialogue" ? (castOf.get(s.speaker ?? "") ?? null) : null;
    const spoken = s.kind === "dialogue" || narrator;
    const len = sceneSeconds(s.text, spoken);
    const next = total + len - (drafts.length > 0 ? SCRIPT_SEAM_S : 0);
    if (drafts.length >= SCRIPT_MAX_SCENES || next > maxS + 1e-9) {
      plannedCut = { line: s.line, lines: parsed.lines };
      break;
    }
    total = next;
    if (spoken) speechS += cpLen(s.text) / SCRIPT_CHARS_PER_SECOND;
    const named = s.named.map((k) => castOf.get(k)).filter((i): i is number => i != null).sort((a, b) => a - b);
    drafts.push({ line: s.line, kind: s.kind, speaker, text: s.text, direction: s.direction, place: s.place, named });
  }

  // Keep only the places the kept scenes use, numbered by first use (the worker takes at most SCRIPT_MAX_SCENES).
  const placeAt = new Map<number, number>();
  for (const d of drafts) {
    if (!placeAt.has(d.place)) placeAt.set(d.place, placeAt.size);
    d.place = placeAt.get(d.place)!;
  }
  const places = [...placeAt.keys()].map((i) => parsed.places[i]);

  // Who is seen in each place: its on-screen speakers and the characters its action lines name.
  const present = new Map<number, Set<number>>();
  for (const d of drafts) {
    const set = present.get(d.place) ?? new Set<number>();
    if (d.speaker !== null) set.add(d.speaker);
    for (const i of d.named) set.add(i);
    present.set(d.place, set);
  }
  const presentIn = (place: number) => [...(present.get(place) ?? [])].sort((a, b) => a - b).slice(0, WIDE_CAST_MAX);

  // 2. Setups.
  const setups: PlannedSetup[] = [];
  const assigned: (number | null)[] = drafts.map(() => null);
  const singles = new Map<string, number>();
  const placeWide = new Map<number, number>();
  const add = (s: PlannedSetup) => (setups.length < SCRIPT_MAX_SETUPS ? setups.push(s) - 1 : null);

  drafts.forEach((d, i) => {
    if (d.speaker === null) return;
    const key = `${d.place}:${d.speaker}`;
    if (!singles.has(key)) {
      const at = add({ shot: "single", place: d.place, cast: [d.speaker], text: "" });
      if (at === null) return;
      singles.set(key, at);
    }
    assigned[i] = singles.get(key)!;
  });
  drafts.forEach((d, i) => {
    if (d.kind !== "action") return;
    const cast = d.named.length ? d.named.slice(0, WIDE_CAST_MAX) : presentIn(d.place);
    assigned[i] = add({ shot: "wide", place: d.place, cast, text: d.text });
  });
  const earlier = (i: number, ok: (s: PlannedSetup) => boolean): number | null => {
    for (let j = i - 1; j >= 0; j--) if (assigned[j] !== null && ok(setups[assigned[j]!])) return assigned[j];
    const any = setups.findIndex(ok);
    return any >= 0 ? any : null;
  };
  drafts.forEach((d, i) => {
    if (assigned[i] !== null) return;
    if (d.speaker !== null) {
      assigned[i] =
        earlier(i, (s) => s.shot === "single" && s.cast[0] === d.speaker) ??
        earlier(i, (s) => s.place === d.place && s.shot === "wide") ??
        earlier(i, (s) => s.place === d.place) ??
        0;
      return;
    }
    if (!placeWide.has(d.place)) {
      const at = add({ shot: "wide", place: d.place, cast: presentIn(d.place), text: "" });
      if (at !== null) placeWide.set(d.place, at);
    }
    assigned[i] =
      placeWide.get(d.place) ?? earlier(i, (s) => s.place === d.place && s.shot === "wide") ?? earlier(i, (s) => s.place === d.place) ?? 0;
  });

  // Number setups by first use.
  const order: number[] = [];
  for (const a of assigned) if (a !== null && !order.includes(a)) order.push(a);
  const renumber = new Map(order.map((old, i) => [old, i] as const));
  const used = order.map((old) => setups[old]);

  const scenes: ScriptScene[] = drafts.map((d, i) => {
    const setup = renumber.get(assigned[i]!) ?? 0;
    const s = used[setup];
    return { line: d.line, kind: d.kind, speaker: d.speaker, text: d.text, direction: d.direction, place: d.place, shot: s.shot, setup, cast: [...s.cast] };
  });
  const seconds = total;
  return {
    scenes,
    setups: used,
    places,
    seconds,
    durationS: Math.min(maxS, Math.max(2, Math.ceil(seconds - 1e-9))),
    speechS,
    narrator,
    narratorForced: narrator && !opts.narrator,
    castSize,
    plannedCut,
  };
}
