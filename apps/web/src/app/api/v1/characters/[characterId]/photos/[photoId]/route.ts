import { and, eq } from "drizzle-orm";
import { characterPhotos } from "@/db/schema";
import { getOwnedCharacter } from "@/server/characters";
import { db } from "@/server/db";
import { authed, noContent, notFound, uuidParam } from "@/server/http";
import { log } from "@/server/log";
import { deleteObject } from "@/server/storage";

export const DELETE = authed(async ({ user, params, requestId }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  const photoId = uuidParam(params.photoId, "Photo");
  const [row] = await db
    .delete(characterPhotos)
    .where(and(eq(characterPhotos.id, photoId), eq(characterPhotos.characterId, c.id)))
    .returning();
  if (!row) throw notFound("Photo");
  try {
    await deleteObject(row.storageKey);
  } catch (e) {
    log.error("photo_file_delete_failed", { requestId, photoId, err: String(e) });
  }
  return noContent();
});
