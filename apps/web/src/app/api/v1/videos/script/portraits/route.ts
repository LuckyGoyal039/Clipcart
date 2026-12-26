import { SCRIPT_CAST_PACK, createPortraitsSchema, portraitPrompt } from "@/lib/script-schemas";
import { env } from "@/server/env";
import { ApiError, authed, readJson } from "@/server/http";
import { createPackGenerations } from "@/server/packs";

/**
 * AI cast portraits for a story script: one head-and-shoulders picture per cast member, made from their description and
 * gender (lib/script-schemas.ts portraitPrompt) with no character (plain text-to-image), as a pack named "video:cast".
 * A re-roll is the same call with one member. Checks, in order: signed in, kill switch, body (1-8 members), then the
 * shared pack steps (server/packs.ts): replay (Idempotency-Key), lazy expiry, the daily image cap (one image per
 * member, 429), the cloud gate with the pack image reserve; NOT the one-active-pack rule (a re-roll never waits on a
 * photoshoot pack). Inserts the generations and their jobs and wakes the worker once. 202 {packId, generations}.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  const body = await readJson(req, createPortraitsSchema);
  const style = body.style?.trim() ?? "";
  return createPackGenerations({
    req,
    requestId,
    userId: user.id,
    characterId: null,
    prompts: body.cast.map((m) => ({ prompt: portraitPrompt(m, style) })),
    packName: SCRIPT_CAST_PACK,
    negativePrompt: "watermark, text, logo, sunglasses, blurry face, extra people, two people",
    layout: "portrait",
    onePack: false,
    noun: "set of cast portraits",
    logFields: { pack: "cast", members: body.cast.length },
  });
});
