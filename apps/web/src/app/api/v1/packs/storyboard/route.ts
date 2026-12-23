import { createStoryboardSchema } from "@/lib/pack-schemas";
import { keyframePrompt } from "@/lib/story-script";
import { PACK_NEGATIVE_PROMPT } from "@/lib/ui-config/photo-packs";
import { getOwnedCharacter } from "@/server/characters";
import { env } from "@/server/env";
import { ApiError, authed, readJson } from "@/server/http";
import { createPackGenerations, newPackSeed } from "@/server/packs";

/**
 * Seconds between the keyframe jobs' run_after: the 30-minute queue timeout counts from run_after, so the 36th
 * keyframe of a long storyboard gets its own 30 minutes. A warm GPU makes an image in about 30 s, so the worker never
 * waits on a job that is not due yet (and it lingers for one that is about to be).
 */
const KEYFRAME_STAGGER_S = 20;

/**
 * Storyboard (long story): one keyframe image per scene of a story for a saved character, in one go, as a pack named
 * "Storyboard". Each prompt is the scene's line, its sequence's place, then the look's outfit and style
 * (lib/story-script.ts keyframePrompt); the keyframes of one sequence share one seed. Checks, in order: signed in,
 * kill switch, body (2-36 scenes), character owned, then the shared pack steps (server/packs.ts): replay, accepted
 * photo, one active pack per user (429), the daily image cap (one image per scene, 429), the cloud gate with the pack
 * image reserve; inserts the generations and their jobs (staggered run_after) and wakes the worker once.
 * Re-rolling one keyframe is a normal POST /api/v1/generations with the same prompt and settings.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  const body = await readJson(req, createStoryboardSchema);
  const character = await getOwnedCharacter(user.id, body.characterId);
  const look = { style: body.look?.style ?? "", outfit: body.look?.outfit ?? "" };
  const seeds = new Map<number, number>();
  let prev = 0;
  const prompts = body.scenes.map((s) => {
    const seq = s.seq ?? prev;
    prev = seq;
    if (!seeds.has(seq)) seeds.set(seq, newPackSeed());
    return { prompt: keyframePrompt(s.line, s.place ?? "", look), seed: seeds.get(seq)! };
  });
  return createPackGenerations({
    req,
    requestId,
    userId: user.id,
    characterId: character.id,
    prompts,
    packName: "Storyboard",
    negativePrompt: PACK_NEGATIVE_PROMPT,
    layout: body.layout,
    staggerS: KEYFRAME_STAGGER_S,
    noun: "storyboard or photoshoot pack",
    logFields: { pack: "storyboard", sequences: seeds.size },
  });
});
