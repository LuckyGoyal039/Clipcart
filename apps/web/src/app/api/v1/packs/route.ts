import { createPackSchema } from "@/lib/pack-schemas";
import { PACK_SIZE, findPack, packNegativePrompt } from "@/lib/ui-config/photo-packs";
import { getOwnedCharacter } from "@/server/characters";
import { env } from "@/server/env";
import { ApiError, authed, readJson } from "@/server/http";
import { createPackGenerations } from "@/server/packs";

/**
 * Photoshoot pack: one image per scene of a pack (lib/ui-config/photo-packs.ts) for a saved character, in one go.
 * Checks, in order: signed in, kill switch, body (pack id from the config, layout), character owned, then the shared
 * pack steps in server/packs.ts: Idempotency-Key replay, the character has an accepted photo, then inside the per-user
 * lock: replay again, one active pack per user (429 USER_QUEUE_LIMIT; a pack does not use the 3-generation / 8-image
 * slots of Create), the daily image cap (the pack counts PACK_SIZE images), the cloud gate with a reserve for the
 * pack's images. Inserts the PACK_SIZE generations (sharing pack_id and pack_name) and their jobs in one transaction,
 * then wakes the cloud worker once.
 * Face method: like Create's Auto, LoRA + InstantID when the character has a ready LoRA (and LoRA is on), else InstantID.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  const body = await readJson(req, createPackSchema);
  const pack = findPack(body.packId)!; // the schema only lets config ids through
  const character = await getOwnedCharacter(user.id, body.characterId);
  return createPackGenerations({
    req,
    requestId,
    userId: user.id,
    characterId: character.id,
    prompts: pack.scenes.slice(0, PACK_SIZE).map((s) => ({ prompt: s.prompt })),
    packName: pack.name,
    negativePrompt: packNegativePrompt(body.negativePrompt),
    layout: body.layout,
    logFields: { pack: pack.id },
  });
});
