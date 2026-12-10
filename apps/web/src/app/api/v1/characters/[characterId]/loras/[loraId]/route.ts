import { db } from "@/server/db";
import { env } from "@/server/env";
import { authed, json, notFound, uuidParam } from "@/server/http";
import { getOwnedLora, serializeLora } from "@/server/loras";
import { maybeRewakeQueued } from "@/server/wake";

/** Poll this during training. 404 unless the LoRA belongs to this user's character (or LoRA is switched off). */
export const GET = authed(async ({ user, params, requestId }) => {
  const characterId = uuidParam(params.characterId, "Character");
  const loraId = uuidParam(params.loraId, "LoRA");
  if (!env().LORA_ENABLED) throw notFound("LoRA");
  const lora = await getOwnedLora(db, user.id, characterId, loraId);
  // A training still queued after 60 s gets one more wake (the training panel polls this).
  maybeRewakeQueued("lora", { id: lora.id, status: lora.status, createdAt: lora.createdAt }, requestId);
  return json(serializeLora(lora), 200, { "Cache-Control": "no-store" });
});
