/**
 * Story mode: 2-6 scenes (one of the user's images of a character + a motion line + a camera each) joined into one
 * video with short crossfades, with an optional voiceover over the whole story. The create body and the length rule,
 * shared by the story page and the API.
 *
 * Contract with Python clipcart_core.video.story (MIN_SCENES, MAX_SCENES, CLIP_S, CROSSFADE_S, MOTION_MAX,
 * VOICEOVER_MAX, duration_s) and clipcart_local.story_policy (RENDER_START, RENDER_END): ai_worker/core/tests/
 * test_story_contract.py reads the numbers below from this file, so the two cannot drift.
 */
import { z } from "zod";
import { MAX_SEED, int, text } from "@/lib/schemas";
import { SCRIPT_MESSAGES, scriptLength, scriptProblem } from "@/lib/talking-schemas";
import { VIDEO_ASPECTS, VIDEO_CAMERAS } from "@/lib/video-schemas";
import { VOICE_IDS } from "@/lib/voices";

export const STORY_MIN_SCENES = 2;
export const STORY_MAX_SCENES = 6;
/** Every scene is one clip of this many seconds. */
export const STORY_CLIP_S = 4;
/** Each join overlaps two clips by this many seconds. */
export const STORY_CROSSFADE_S = 0.4;
export const STORY_MOTION_MAX = 200;
/** Voiceover length in code points (the story branch of the videos.prompt CHECK; a talking script may be longer). */
export const STORY_VOICEOVER_MAX = 500;
/** videos.progress while scene clips render: scene k of n spans [START + (k-1)*W/n, START + k*W/n), W = END - START. */
export const STORY_RENDER_START = 10;
export const STORY_RENDER_END = 90;

/** The planned length of a story of n scenes, whole seconds (8, 12, 15, 19, 22 s for 2..6 scenes). */
export const storyDurationS = (n: number) =>
  Math.min(40, Math.max(2, Math.ceil(n * STORY_CLIP_S - (n - 1) * STORY_CROSSFADE_S - 1e-9)));

/** Which scene (1-based) a running story is on, from its progress; null before the first and after the last. */
export function storySceneOf(progress: number, n: number): number | null {
  if (n < 1 || progress < STORY_RENDER_START || progress >= STORY_RENDER_END) return null;
  const k = Math.floor(((progress - STORY_RENDER_START) * n) / (STORY_RENDER_END - STORY_RENDER_START)) + 1;
  return Math.min(n, Math.max(1, k));
}

export const storySceneSchema = z.strictObject({
  imageId: z.uuid({ error: "Must be a UUID" }),
  motion: text(STORY_MOTION_MAX, 1, false),
  camera: z.enum(VIDEO_CAMERAS, { error: `Must be one of ${VIDEO_CAMERAS.join(", ")}` }).default("auto"),
});

/** The first problem with a voiceover ('' = none, fine), or null: at most 500 code points, then the talking script rules. */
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
  })
  .transform(({ script, voice, ...rest }) => ({
    ...rest,
    script: script ?? "",
    voice: script ? (voice ?? null) : null,
  }));
export type CreateStoryInput = z.input<typeof createStorySchema>;
export type CreateStoryBody = z.output<typeof createStorySchema>;

/** The first problem with a scene's motion line (the API's own message), or null when it is valid. */
export function motionProblem(motion: string): string | null {
  const r = storySceneSchema.shape.motion.safeParse(motion);
  return r.success ? null : (r.error.issues[0]?.message ?? "Invalid");
}
