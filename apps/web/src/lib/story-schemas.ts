/**
 * Story mode (long story): 2-36 scenes (one of the user's images of a character + a motion line + a camera each)
 * grouped in sequences (a place each) and joined into one video of up to 3 minutes, with a join per seam (cut,
 * dissolve or continue) and an optional voiceover over the whole story. The create body and the length rule, shared
 * by the story page and the API.
 *
 * Contract with Python clipcart_core.video.story (MIN_SCENES, MAX_SCENES, CLIP_S, SEAM_S, MOTION_MAX, PLACE_MAX,
 * LOOK_MAX, VOICEOVER_MAX, JOINS, duration_s) and clipcart_local.story_policy (RENDER_START, RENDER_END):
 * ai_worker/core/tests/test_story_contract.py reads the numbers below from this file, so the two cannot drift.
 */
import { z } from "zod";
import { MAX_SEED, int, text } from "@/lib/schemas";
import { CHARS_PER_SECOND, SCRIPT_MESSAGES, scriptLength, scriptProblem } from "@/lib/talking-schemas";
import { VIDEO_ASPECTS, VIDEO_CAMERAS } from "@/lib/video-schemas";
import { VOICE_IDS } from "@/lib/voices";

export const STORY_MIN_SCENES = 2;
export const STORY_MAX_SCENES = 36;
/** Every scene is one clip of this many seconds. */
export const STORY_CLIP_S = 5;
/** Each seam costs this many seconds of the planned length (trims and dissolves; the worker measures the real one). */
export const STORY_SEAM_S = 0.5;
export const STORY_MOTION_MAX = 200;
/** A sequence's place (its "@" line), code points. */
export const STORY_PLACE_MAX = 200;
/** The story's look: style and outfit, code points each. */
export const STORY_LOOK_MAX = 200;
/** Voiceover length in code points (the story branch of the videos.prompt CHECK, 0020; the talking script max). */
export const STORY_VOICEOVER_MAX = 2500;
/** videos.progress while scene clips render: scene k of n spans [START + (k-1)*W/n, START + k*W/n), W = END - START. */
export const STORY_RENDER_START = 10;
export const STORY_RENDER_END = 90;
/** How two scenes meet. cut: a hard cut; dissolve: a 0.5 s cross-dissolve; continue: the clip starts on the previous clip's last frame (same sequence only). */
export const STORY_JOINS = ["cut", "dissolve", "continue"] as const;
export type StoryJoin = (typeof STORY_JOINS)[number];

/** The planned length of a story of n scenes, whole seconds (10, 14, 28, 55, 163 s for 2, 3, 6, 12, 36 scenes). */
export const storyDurationS = (n: number) =>
  Math.min(180, Math.max(2, Math.ceil(n * STORY_CLIP_S - (n - 1) * STORY_SEAM_S - 1e-9)));

/** The join a seam gets when nobody picks one: a cut inside a sequence, a dissolve between sequences. */
export const defaultJoin = (prevSeq: number, seq: number): StoryJoin => (prevSeq === seq ? "cut" : "dissolve");

/** About how many seconds a voiceover takes to speak (the talking page's estimate). */
export const speechSeconds = (script: string) => Math.ceil(scriptLength(script) / CHARS_PER_SECOND);

/** Which scene (1-based) a running story is on, from its progress; null before the first and after the last. */
export function storySceneOf(progress: number, n: number): number | null {
  if (n < 1 || progress < STORY_RENDER_START || progress >= STORY_RENDER_END) return null;
  const k = Math.floor(((progress - STORY_RENDER_START) * n) / (STORY_RENDER_END - STORY_RENDER_START)) + 1;
  return Math.min(n, Math.max(1, k));
}

/**
 * Which scene (1-based) a running story is on: scenes done + 1 from the live coherency report (the worker writes it
 * after every scene), else from the progress. null outside the scene phase.
 */
export function storySceneNow(progress: number, n: number, done: number | null | undefined): number | null {
  if (n < 1 || progress < STORY_RENDER_START || progress >= STORY_RENDER_END) return null;
  if (typeof done === "number" && done >= 0) return Math.min(n, done + 1);
  return storySceneOf(progress, n);
}

export const storySceneSchema = z.strictObject({
  imageId: z.uuid({ error: "Must be a UUID" }),
  motion: text(STORY_MOTION_MAX, 1, false),
  camera: z.enum(VIDEO_CAMERAS, { error: `Must be one of ${VIDEO_CAMERAS.join(", ")}` }).default("auto"),
  /** Sequence index: 0 for scene 1, then the previous scene's or one more. Default: the previous scene's. */
  seq: int(0, STORY_MAX_SCENES - 1).optional(),
  /** The seam before this scene. Default: cut inside a sequence, dissolve when the sequence changes. */
  join: z.enum(STORY_JOINS, { error: `Must be one of ${STORY_JOINS.join(", ")}` }).optional(),
  /** The sequence's place ("" = none). */
  place: text(STORY_PLACE_MAX, 0, true).optional(),
});

export const storyLookSchema = z.strictObject({
  style: text(STORY_LOOK_MAX, 0, true).optional(),
  outfit: text(STORY_LOOK_MAX, 0, true).optional(),
});

/** The first problem with a voiceover ('' = none, fine), or null: at most 2500 code points, then the talking script rules. */
export function voiceoverProblem(s: string): string | null {
  if (s === "") return null;
  if (scriptLength(s) > STORY_VOICEOVER_MAX) return `Must be at most ${STORY_VOICEOVER_MAX} characters`;
  const p = scriptProblem(s);
  return p ? SCRIPT_MESSAGES[p] : null;
}

const voiceoverSchema = z.string({ error: "Must be a string" }).superRefine((s, ctx) => {
  const p = voiceoverProblem(s);
  if (p) ctx.addIssue({ code: "custom", message: p });
});

export const createStorySchema = z
  .strictObject({
    scenes: z
      .array(storySceneSchema, { error: "Must be a list of scenes" })
      .min(STORY_MIN_SCENES, { error: `Add ${STORY_MIN_SCENES}-${STORY_MAX_SCENES} scenes` })
      .max(STORY_MAX_SCENES, { error: `Add ${STORY_MIN_SCENES}-${STORY_MAX_SCENES} scenes` }),
    /** The story's look, added to every scene's prompt (blank keys are dropped). */
    look: storyLookSchema.optional(),
    /** Optional voiceover over the whole story ('' or left out = none). The talking script rules. */
    script: voiceoverSchema.optional(),
    /** Required with a script, refused without one. */
    voice: z.enum(VOICE_IDS, { error: `Must be one of ${VOICE_IDS.join(", ")}` }).optional(),
    aspect: z.enum(VIDEO_ASPECTS, { error: `Must be one of ${VIDEO_ASPECTS.join(", ")}` }).default("source"),
    seed: int(0, MAX_SEED).nullish(),
  })
  .superRefine((v, ctx) => {
    const hasScript = !!v.script;
    if (hasScript && !v.voice) ctx.addIssue({ code: "custom", path: ["voice"], message: "Pick a voice for the voiceover." });
    if (!hasScript && v.voice) ctx.addIssue({ code: "custom", path: ["voice"], message: "A voice needs a voiceover script." });
    let prev = 0;
    v.scenes.forEach((s, i) => {
      const seq = s.seq ?? prev;
      if (i === 0 && seq !== 0) ctx.addIssue({ code: "custom", path: ["scenes", i, "seq"], message: "The first scene starts sequence 0." });
      if (i > 0 && seq !== prev && seq !== prev + 1) {
        ctx.addIssue({ code: "custom", path: ["scenes", i, "seq"], message: "A scene stays in the previous sequence or starts the next one." });
      }
      if (i === 0 && s.join !== undefined && s.join !== "cut") {
        ctx.addIssue({ code: "custom", path: ["scenes", i, "join"], message: "The first scene has no seam before it." });
      }
      if (i > 0 && s.join === "continue" && seq !== prev) {
        ctx.addIssue({ code: "custom", path: ["scenes", i, "join"], message: "Continue only works inside one sequence." });
      }
      prev = seq;
    });
  })
  .transform(({ script, voice, scenes, look, ...rest }) => {
    let prev = 0;
    const normal = scenes.map((s, i) => {
      const seq = s.seq ?? prev;
      const join: StoryJoin = i === 0 ? "cut" : (s.join ?? defaultJoin(prev, seq));
      prev = seq;
      return { ...s, seq, join, place: (s.place ?? "").trim() };
    });
    const style = look?.style?.trim() ?? "";
    const outfit = look?.outfit?.trim() ?? "";
    return {
      ...rest,
      scenes: normal,
      look: { ...(style ? { style } : {}), ...(outfit ? { outfit } : {}) },
      script: script ?? "",
      voice: script ? (voice ?? null) : null,
    };
  });
export type CreateStoryInput = z.input<typeof createStorySchema>;
export type CreateStoryBody = z.output<typeof createStorySchema>;

/** The first problem with a scene's motion line (the API's own message), or null when it is valid. */
export function motionProblem(motion: string): string | null {
  const r = storySceneSchema.shape.motion.safeParse(motion);
  return r.success ? null : (r.error.issues[0]?.message ?? "Invalid");
}
