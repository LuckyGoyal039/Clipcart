/**
 * "New video from a story" (kind `script`): the user pastes a story or screenplay (character names, descriptions,
 * dialogue, action lines); the app casts a voice per character, plans one scene per line, makes a keyframe per camera
 * setup and the worker renders, lip-syncs and joins the scenes into one video of up to 12 minutes.
 *
 * This file holds the shared numbers, the stored JSON shapes and the request bodies (no server imports: the story
 * form, the API and the tests share it). The parser, caster and shot planner live in script-parse.ts, script-cast.ts
 * and script-plan.ts and are re-exported here.
 *
 * Contract with Python clipcart_core.video.script (same names, same values; ai_worker/core/tests/test_script_contract.py
 * reads the numbers below from this file, so the two cannot drift).
 */
import { z } from "zod";
import { MAX_SEED, int, text } from "@/lib/schemas";
import { VOICE_IDS, type VoiceId } from "@/lib/voices";

// ------------------------------------------------------------------ contract constants
/** The longest script video (seconds): a longer story is cut at the scene that would pass it, with no warning. */
export const SCRIPT_MAX_S = 720;
/**
 * The video model a story video is rendered with (the form's "Video model" dropdown; default ltx_2b). Each model has
 * its own longest video: ltx_2b SCRIPT_MAX_S, ltx_13b SCRIPT_13B_MAX_S and ltx_2_5 (LTX-2.5, 22B) SCRIPT_25_MAX_S (they
 * cost several times more per second). A longer story is cut at that length, with no warning. ltx_13b and ltx_2_5 run
 * only where the video engine is ltx_modal.
 */
export const SCRIPT_MODELS = ["ltx_2b", "ltx_13b", "ltx_2_5"] as const;
export type ScriptModel = (typeof SCRIPT_MODELS)[number];
export const SCRIPT_DEFAULT_MODEL: ScriptModel = "ltx_2b";
/** The longest ltx_13b video (seconds). */
export const SCRIPT_13B_MAX_S = 60;
/** The longest ltx_2_5 video (seconds). */
export const SCRIPT_25_MAX_S = 60;
export const SCRIPT_MODEL_MAX_S: Record<ScriptModel, number> = {
  ltx_2b: SCRIPT_MAX_S,
  ltx_13b: SCRIPT_13B_MAX_S,
  ltx_2_5: SCRIPT_25_MAX_S,
};
export const SCRIPT_MODEL_LABELS: Record<ScriptModel, string> = {
  ltx_2b: "LTX 2B: faster and cheaper, up to 12 minutes",
  ltx_13b: "LTX 13B: better motion, up to 1 minute",
  ltx_2_5: "LTX 2.5 (22B): newest and best, up to 1 minute",
};
/** The longest video of a model; an unknown or missing model (rows from before models) is ltx_2b. */
export function scriptMaxS(model: string | null | undefined): number {
  return (SCRIPT_MODELS as readonly string[]).includes(model ?? "") ? SCRIPT_MODEL_MAX_S[model as ScriptModel] : SCRIPT_MAX_S;
}
/** At most this many scenes are planned (a longer story is cut like an over-long one). */
export const SCRIPT_MAX_SCENES = 160;
/** At most this many keyframes (camera setups) per video; later scenes reuse earlier setups. */
export const SCRIPT_MAX_SETUPS = 36;
/** At most this many on-screen characters (with a picture each); later speakers talk off screen. */
export const SCRIPT_MAX_CAST = 8;
/** The story text, code points (videos.prompt CHECK for a script row). */
export const SCRIPT_TEXT_MAX = 30000;
export const SCRIPT_MAX_LINES = 2000;
/** One action chunk or one place, code points. */
export const SCRIPT_LINE_MAX = 200;
/** A character's description, code points. */
export const SCRIPT_DESC_MAX = 200;
/** A character's name, code points. */
export const SCRIPT_NAME_MAX = 40;
/** Largest script mp4 (bytes): clipcart_core.video.api.SCRIPT_MAX_VIDEO_BYTES and the script branch of videos_size_bytes_check. */
export const SCRIPT_MAX_VIDEO_BYTES = 209_715_200;
export const SCRIPT_FPS = 25;
/** Frames of one generated segment (8k+1). */
export const SEGMENT_FRAMES = 161;
/** Scenes the worker renders at once. */
export const SCENE_PARALLEL = 3;
/** Silence before and after a scene's speech (seconds). */
export const LEAD_S = 0.35;
export const TAIL_S = 0.45;
/** generations.pack_name of a script video's keyframes (pack_id = the video's id). */
export const SCRIPT_KEYFRAME_PACK = "video:scenes";
/** generations.pack_name of AI cast portraits (POST /videos/script/portraits). */
export const SCRIPT_CAST_PACK = "video:cast";

// ------------------------------------------------------------------ web-side rules (also checked by the worker)
/** The stored text of one scene, code points (dialogue chunks stay under SCRIPT_SAY_MAX; the worker allows this much). */
export const SCRIPT_SCENE_TEXT_MAX = 600;
/** A spoken dialogue chunk: about 20 s at 14 characters a second; longer lines split at sentence ends. */
export const SCRIPT_SAY_MAX = 280;
/** The optional look added to every picture prompt, code points. */
export const SCRIPT_STYLE_MAX = 200;
/** Shortest scene (seconds): a silent scene, or one with very little speech. */
export const SCRIPT_MIN_SCENE_S = 5;
/** Each seam costs this many seconds of the planned length (as story mode's STORY_SEAM_S). */
export const SCRIPT_SEAM_S = 0.5;
/** A small pause on each side of a scene's speech on top of LEAD_S / TAIL_S (seconds). */
export const SCRIPT_PAD_S = 0.25;
/** Speech speed used for every estimate (talking-schemas CHARS_PER_SECOND). */
export const SCRIPT_CHARS_PER_SECOND = 14;
/** Lists and the share page show a story script's story cut to this many code points (+ "…"); GET /videos/{id} has it all. */
export const SCRIPT_PROMPT_PREVIEW = 300;

/** A story as lists show it: the first SCRIPT_PROMPT_PREVIEW code points, then "…" when there is more. */
export function scriptPromptPreview(story: string): string {
  const cps = [...story];
  return cps.length <= SCRIPT_PROMPT_PREVIEW ? story : `${cps.slice(0, SCRIPT_PROMPT_PREVIEW).join("").trimEnd()}…`;
}

export const SCRIPT_GENDERS = ["female", "male", "neutral"] as const;
export type ScriptGender = (typeof SCRIPT_GENDERS)[number];
/** Camera setups. "two" (two-shots) may be added later; code switches on the value, never on its position. */
export const SCRIPT_SHOTS = ["single", "wide"] as const;
export type ScriptShot = (typeof SCRIPT_SHOTS)[number];
export const SCRIPT_SCENE_KINDS = ["dialogue", "action"] as const;
export type ScriptSceneKind = (typeof SCRIPT_SCENE_KINDS)[number];
/** A script video picks its frame (it has no single source image to follow). */
export const SCRIPT_ASPECTS = ["landscape", "portrait", "square"] as const;
export type ScriptAspect = (typeof SCRIPT_ASPECTS)[number];
export const SCRIPT_DEFAULT_ASPECT: ScriptAspect = "landscape";

// ------------------------------------------------------------------ stored shapes (videos.scenes, videos.settings.script)
/** A cast member's picture: one of the user's generated images, or an accepted photo of one of their characters. */
export type ScriptImageRef =
  | { kind: "generation_image"; generationId: string; imageId: string }
  | { kind: "character_photo"; characterId: string; photoId: string };

/** One cast member as stored in videos.settings.script.cast (index = the cast index scenes use). */
export type ScriptCastMember = {
  name: string;
  description: string;
  gender: ScriptGender;
  voice: VoiceId;
  image: ScriptImageRef;
};

/** One camera setup = one keyframe generation (pack_id = the video, pack_name SCRIPT_KEYFRAME_PACK). */
export type ScriptSetup = { generationId: string; shot: ScriptShot; place: number; cast: number[] };

/**
 * One scene of videos.scenes for a script row (ids only). `line` is the 1-based story line it came from; `speaker` the
 * cast index speaking (null = the narrator, or a speaker without a picture); `cast` the cast indices in the shot.
 */
export type ScriptScene = {
  line: number;
  kind: ScriptSceneKind;
  speaker: number | null;
  text: string;
  direction: string;
  place: number;
  shot: ScriptShot;
  setup: number;
  cast: number[];
};

/** Where a long story was cut: the first story line left out, of how many lines. */
export type ScriptCut = { line: number; lines: number };

/** videos.settings.script (written by the web only). */
export type ScriptSettings = {
  v: 1;
  aspect: ScriptAspect;
  style: string;
  places: string[];
  narrator: { voice: VoiceId } | null;
  cast: ScriptCastMember[];
  setups: ScriptSetup[];
  plannedCut: ScriptCut | null;
  /** The video model (missing on rows from before models: ltx_2b). */
  model?: ScriptModel;
};

/** videos.coherency for a script row (written by the worker only; counters grow while it runs). */
export type ScriptCoherencyScene = {
  index: number;
  ok: boolean;
  fallback: boolean;
  lipsync: "synced" | "plain" | "none";
  segments: number;
  face: number | null;
};
export type ScriptCoherency = {
  kind: "script";
  v: 1;
  pictures: { done: number; total: number };
  voices: { done: number; total: number };
  scenes: ScriptCoherencyScene[];
  score: number | null;
  identity: number | null;
  weak: number;
  cut: ScriptCut | null;
};

/** A problem with the story text: `line` is the 1-based line (0 = the whole story). */
export type ScriptLineProblem = { line: number; message: string };

// ------------------------------------------------------------------ request bodies
/** Ids are stored lower-case (jsonb matches such as the character DELETE guard compare exact strings). */
const uuid = z.uuid({ error: "Must be a UUID" }).transform((s) => s.toLowerCase());

export const scriptImageRefSchema = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({ kind: z.literal("generation_image"), generationId: uuid, imageId: uuid }),
    z.strictObject({ kind: z.literal("character_photo"), characterId: uuid, photoId: uuid }),
  ],
  { error: "Must be {kind: generation_image, generationId, imageId} or {kind: character_photo, characterId, photoId}" },
);

const gender = z.enum(SCRIPT_GENDERS, { error: `Must be one of ${SCRIPT_GENDERS.join(", ")}` });
const voice = z.enum(VOICE_IDS, { error: `Must be one of ${VOICE_IDS.join(", ")}` });
const description = text(SCRIPT_DESC_MAX, 0, true).transform((s) => s.trim());
const cpLen = (s: string) => [...s].length;

/** One cast row of POST /videos/script: `key` names a parsed character (scriptKey of its name). */
export const scriptCastInputSchema = z.strictObject({
  key: z.string({ error: "Must be a string" }).min(1).max(SCRIPT_NAME_MAX * 4),
  description: description.default(""),
  gender,
  voice,
  /** null is accepted here and refused by the route with the character's name ("Make or pick a picture ..."). */
  image: scriptImageRefSchema.nullable().default(null),
});

export const createScriptSchema = z
  .strictObject({
    /** The story as typed (1-30000 code points); the server parses it again and never trusts a client plan. */
    story: z
      .string({ error: "Must be a string" })
      .refine((s) => cpLen(s) >= 1 && cpLen(s) <= SCRIPT_TEXT_MAX, { message: `Must be 1-${SCRIPT_TEXT_MAX} characters` }),
    /** One row per on-screen character the story names (planScript's cast), in any order. */
    cast: z.array(scriptCastInputSchema, { error: "Must be a list" }).max(SCRIPT_MAX_CAST, { error: `At most ${SCRIPT_MAX_CAST} characters` }).default([]),
    /** The narrator reads the action lines (null = silent action scenes). */
    narrator: z.strictObject({ voice }).nullable().default(null),
    aspect: z.enum(SCRIPT_ASPECTS, { error: `Must be one of ${SCRIPT_ASPECTS.join(", ")}` }).default(SCRIPT_DEFAULT_ASPECT),
    /** The video model; it also sets the longest video (scriptMaxS). */
    model: z.enum(SCRIPT_MODELS, { error: `Must be one of ${SCRIPT_MODELS.join(", ")}` }).default(SCRIPT_DEFAULT_MODEL),
    /** The look added to every picture prompt (e.g. "cinematic, 35mm film"). */
    style: text(SCRIPT_STYLE_MAX, 0, true).optional(),
    seed: int(0, MAX_SEED).nullish(),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.cast.forEach((c, i) => {
      if (seen.has(c.key)) ctx.addIssue({ code: "custom", path: ["cast", i, "key"], message: "Each character once." });
      seen.add(c.key);
    });
  })
  .transform((v) => ({ ...v, style: (v.style ?? "").trim() }));
export type ScriptRequest = z.input<typeof createScriptSchema>;
export type ScriptRequestBody = z.output<typeof createScriptSchema>;
export type ScriptCastInput = z.input<typeof scriptCastInputSchema>;

/** POST /videos/script/portraits: an AI portrait per cast member (one member = a re-roll). */
export const createPortraitsSchema = z.strictObject({
  cast: z
    .array(
      z.strictObject({
        name: text(SCRIPT_NAME_MAX, 1, false),
        description: description.default(""),
        gender,
      }),
      { error: "Must be a list" },
    )
    .min(1, { error: `Add 1-${SCRIPT_MAX_CAST} characters` })
    .max(SCRIPT_MAX_CAST, { error: `Add 1-${SCRIPT_MAX_CAST} characters` }),
  style: text(SCRIPT_STYLE_MAX, 0, true).optional(),
});
export type PortraitsRequest = z.input<typeof createPortraitsSchema>;
export type PortraitsRequestBody = z.output<typeof createPortraitsSchema>;

// ------------------------------------------------------------------ prompts (the API builds them; shown here so the UI can preview)
const GENDER_WORD: Record<ScriptGender, string> = { female: "woman", male: "man", neutral: "person" };
const join = (parts: string[], max = 1000) => [...parts.map((p) => p.trim()).filter((p) => p !== "").join(", ")].slice(0, max).join("");

/** The AI portrait prompt of one cast member. */
export function portraitPrompt(m: { description: string; gender: ScriptGender }, style = ""): string {
  return join([
    `portrait photo of ${m.description.trim() || "a person"}`,
    GENDER_WORD[m.gender],
    "head and shoulders, neutral expression, looking at camera, soft plain background",
    style,
  ]);
}

/** Who a cast member is in a picture prompt: their description, else their name as "a person". */
const who = (m: { description: string; gender: ScriptGender }) => [m.description.trim() || "a person", GENDER_WORD[m.gender]].join(", ");

/**
 * The keyframe prompt of one setup. single: the speaker in a medium close-up facing the camera (lip-sync needs the
 * face); wide: the action line (if the setup has its own) with everyone in the shot.
 */
export function keyframePromptOf(
  setup: { shot: ScriptShot; place: number; cast: number[]; text: string },
  cast: { description: string; gender: ScriptGender }[],
  places: string[],
  style = "",
): string {
  const place = places[setup.place] ?? "";
  if (setup.shot === "single") {
    const m = cast[setup.cast[0]];
    return join([m ? who(m) : "a person", "medium close-up, face clearly visible, facing the camera, talking", place, style]);
  }
  const people = setup.cast.map((i) => cast[i]).filter(Boolean).map((m) => `(${who(m)})`);
  return join([setup.text, people.join(" and "), "wide shot", place, style]);
}

export { parseScript, scriptKey, normalizeScript } from "@/lib/script-parse";
export type { ParsedCharacter, ParsedScene, ParsedScript } from "@/lib/script-parse";
export { assignCast, genderOf, voicesFor } from "@/lib/script-cast";
export type { CastDefault } from "@/lib/script-cast";
export { planScript, sceneSeconds } from "@/lib/script-plan";
export type { PlannedSetup, ScriptPlan } from "@/lib/script-plan";
