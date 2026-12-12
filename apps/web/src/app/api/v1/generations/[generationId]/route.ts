import { eq } from "drizzle-orm";
import { generations } from "@/db/schema";
import { db } from "@/server/db";
import { getOwnedGeneration, serializeGenerations } from "@/server/generations";
import { expireOverdueForUser } from "@/server/housekeeping";
import { ApiError, authed, json, noContent, uuidParam } from "@/server/http";
import { log } from "@/server/log";
import { deletePrefix, keys } from "@/server/storage";
import { maybeRewake } from "@/server/wake";

/** Live progress endpoint: the UI polls this every 2 s (4 s after 30 s). Never cached. */
export const GET = authed(async ({ user, params, requestId }) => {
  await expireOverdueForUser(user.id, requestId);
  const g = await getOwnedGeneration(user.id, uuidParam(params.generationId, "Generation"));
  await maybeRewake(g, requestId);
  const [out] = await serializeGenerations([g], { withQueuePosition: true });
  return json(out);
});

export const DELETE = authed(async ({ user, params, requestId }) => {
  const g = await getOwnedGeneration(user.id, uuidParam(params.generationId, "Generation"));
  if (g.status === "queued" || g.status === "running") {
    throw new ApiError(409, "GENERATION_ACTIVE", "Still in progress", "This generation is still queued or running. Cancel it first.");
  }
  await db.delete(generations).where(eq(generations.id, g.id));
  try {
    await deletePrefix(keys.generationPrefix(user.id, g.characterId, g.id));
  } catch (e) {
    log.error("generation_files_delete_failed", { requestId, generationId: g.id, err: String(e) });
  }
  return noContent();
}, { guests: true });
