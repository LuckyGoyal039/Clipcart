/**
 * The story text of the /story page, parsed (pure, no React, no server imports: the page, the storyboard API and the
 * unit spec share it).
 *
 * Format: one line per scene. A blank line starts a new sequence (a run of blank lines is one break). A sequence may
 * start with a line beginning "@": its place ("@ a rainy street at night"), added to every scene of that sequence.
 *
 *   @ a small kitchen, morning
 *   She pours coffee and smiles at the window
 *   She reads a letter, surprised
 *
 *   @ a rainy street at night
 *   She walks fast under an umbrella
 *
 * Prompt composition (one rule, two languages; ai_worker/core/tests/test_story_contract.py checks it against Python
 * clipcart_core.video.story.scene_prompt): [line or motion, place, outfit, style], blanks dropped, joined with ", ".
 */
import { isBlankText, textCharsOk } from "@/lib/schemas";
import { STORY_LOOK_MAX, STORY_MAX_SCENES, STORY_MIN_SCENES, STORY_MOTION_MAX, STORY_PLACE_MAX, defaultJoin } from "@/lib/story-schemas";

export { defaultJoin };

export type StorySequence = { place: string; lines: string[] };
/** `line` is the 1-based line of the text (0 = the whole story). */
export type StoryTextProblem = { line: number; message: string };
export type StoryLook = { style?: string; outfit?: string };

const cpLen = (s: string) => [...s].length;

/** Parse the story text into sequences of scene lines, with every problem found (an empty list = ready). */
export function parseStoryText(text: string): { sequences: StorySequence[]; problems: StoryTextProblem[] } {
  const sequences: StorySequence[] = [];
  const problems: StoryTextProblem[] = [];
  let current: StorySequence | null = null;
  let currentStart = 0;
  const close = () => {
    if (current && current.lines.length === 0) {
      problems.push({ line: currentStart, message: "This place has no scenes under it." });
    } else if (current) {
      sequences.push(current);
    }
    current = null;
  };
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((raw, i) => {
    const n = i + 1;
    if (isBlankText(raw)) {
      close();
      return;
    }
    const line = raw.trim();
    if (!textCharsOk(line)) {
      // The storyboard and story APIs refuse the same characters (schemas.ts text()): say so here, with the line.
      problems.push({ line: n, message: "Remove the control character or broken emoji from this line." });
      return;
    }
    if (line.startsWith("@")) {
      const place = line.slice(1).trim();
      if (current) {
        problems.push({ line: n, message: "Put the @ place line first in its sequence (after a blank line)." });
        return;
      }
      current = { place: "", lines: [] };
      currentStart = n;
      if (place === "") problems.push({ line: n, message: "Write a place after the @." });
      else if (cpLen(place) > STORY_PLACE_MAX) problems.push({ line: n, message: `A place must be at most ${STORY_PLACE_MAX} characters.` });
      else current.place = place;
      return;
    }
    if (!current) {
      current = { place: "", lines: [] };
      currentStart = n;
    }
    if (cpLen(line) > STORY_MOTION_MAX) {
      problems.push({ line: n, message: `A scene line must be at most ${STORY_MOTION_MAX} characters.` });
      return;
    }
    current.lines.push(line);
  });
  close();
  const scenes = sequences.reduce((sum, s) => sum + s.lines.length, 0);
  if (scenes < STORY_MIN_SCENES) problems.push({ line: 0, message: `Write at least ${STORY_MIN_SCENES} scene lines.` });
  if (scenes > STORY_MAX_SCENES) problems.push({ line: 0, message: `At most ${STORY_MAX_SCENES} scenes (this has ${scenes}).` });
  return { sequences, problems };
}

/** The scenes of parsed sequences in order, with their sequence index and place. */
export function storyScenes(sequences: StorySequence[]): { line: string; seq: number; place: string }[] {
  return sequences.flatMap((s, seq) => s.lines.map((line) => ({ line, seq, place: s.place })));
}

/** A look value as stored: trimmed, at most STORY_LOOK_MAX code points. */
export const lookValue = (s: string | undefined) => [...(s ?? "").trim()].slice(0, STORY_LOOK_MAX).join("");

/** The keyframe (image) prompt of one scene: [line, place, outfit, style], blanks dropped, joined with ", ". */
export function keyframePrompt(line: string, place: string, look: StoryLook): string {
  return [line, place, look.outfit ?? "", look.style ?? ""]
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .join(", ");
}
