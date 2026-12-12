import { and, eq, sql } from "drizzle-orm";
import { characterPhotos, characters } from "@/db/schema";
import { getOwnedCharacter } from "@/server/characters";
import { db } from "@/server/db";
import { authed, noContent, notFound, uuidParam } from "@/server/http";
import { log } from "@/server/log";
import { enqueueAnalysis, photoThumbKey } from "@/server/photo-analysis";
import { scheduleQueueWake } from "@/server/wake";
import { deleteObject } from "@/server/storage";

/**
 * Deletes one photo (row, file and its thumbnail). Deleting an accepted photo queues a
 * finalize-only analyze job (roles, reference photo and arcface_ref are decided again, no downloads).
 */
export const DELETE = authed(async ({ user, params, requestId }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  const photoId = uuidParam(params.photoId, "Photo");
  let requeued = false;
  const row = await db.transaction(async (tx) => {
    const [deleted] = await tx
      .delete(characterPhotos)
      .where(and(eq(characterPhotos.id, photoId), eq(characterPhotos.characterId, c.id)))
      .returning();
    if (!deleted) return null;
    if (deleted.status === "accepted") {
      await enqueueAnalysis(tx, c.id, { requestId, reason: "delete" });
      requeued = true;
    }
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(characterPhotos)
      .where(eq(characterPhotos.characterId, c.id));
    if (n === 0) await tx.update(characters).set({ arcfaceRef: null }).where(eq(characters.id, c.id));
    return deleted;
  });
  if (!row) throw notFound("Photo");
  if (requeued) scheduleQueueWake("photos", c.id, requestId);
  for (const key of new Set([row.storageKey, row.analysis?.thumbKey ?? photoThumbKey(user.id, c.id, row.id)])) {
    try {
      await deleteObject(key);
    } catch (e) {
      log.error("photo_file_delete_failed", { requestId, photoId, err: String(e) });
    }
  }
  return noContent();
}, { guests: true });
