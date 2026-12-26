import { and, eq, inArray, sql } from "drizzle-orm";
import { characters, generations, jobs, VIDEO_JOB_TYPES, videos } from "@/db/schema";
import { getOwnedCharacter, serializeCharacters } from "@/server/characters";
import { db } from "@/server/db";
import { expireOverdueAnalysis } from "@/server/housekeeping";
import { ApiError, authed, json, noContent, uuidParam } from "@/server/http";
import { log } from "@/server/log";
import { deletePrefix, keys } from "@/server/storage";

export const GET = authed(async ({ user, params, requestId }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  await expireOverdueAnalysis(c.id, requestId); // a photo check nobody picked up in 30 min -> Check failed
  const [out] = await serializeCharacters([c]);
  return json(out);
});

export const DELETE = authed(async ({ user, params, requestId }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  await db.transaction(async (tx) => {
    const running = await tx
      .select({ id: generations.id })
      .from(generations)
      .where(and(eq(generations.characterId, c.id), eq(generations.status, "running")));
    if (running.length > 0) {
      throw new ApiError(409, "CHARACTER_BUSY", "Character is busy", "A generation is running for this character. Try again when it finishes.");
    }
    const runningVideos = await tx
      .select({ id: videos.id })
      .from(videos)
      .where(and(eq(videos.characterId, c.id), eq(videos.status, "running")));
    if (runningVideos.length > 0) {
      throw new ApiError(409, "CHARACTER_BUSY", "Character is busy", "A video is being made for this character. Try again when it finishes.");
    }
    // A story script in progress that casts this character (settings.script.cast[].image.characterId) needs its photo;
    // one whose cast picture is an image generated of this character needs that image (it cascades with the character).
    const inScripts = await tx
      .select({ id: videos.id })
      .from(videos)
      .where(
        and(
          eq(videos.userId, user.id),
          eq(videos.kind, "script"),
          inArray(videos.status, ["queued", "running"]),
          sql`(${videos.settings}->'script'->'cast' @> ${JSON.stringify([{ image: { characterId: c.id } }])}::jsonb
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(${videos.settings}->'script'->'cast') AS m
                       JOIN generations g ON g.id = (m->'image'->>'generationId')::uuid
                       WHERE g.character_id = ${c.id}))`,
        ),
      )
      .limit(1);
    if (inScripts.length > 0) {
      throw new ApiError(409, "CHARACTER_BUSY", "Character is busy", "A story video in progress uses this character. Try again when it finishes.");
    }
    // Retire the waiting video jobs of this character's queued videos (the rows cascade with the character; a job
    // claimed meanwhile hits LostLock in the worker's guarded touch and uploads nothing).
    await tx
      .update(jobs)
      .set({ status: "failed", lastError: "character deleted", finishedAt: new Date() })
      .where(
        and(
          eq(jobs.status, "waiting"),
          inArray(sql<string>`${jobs.type}`, [...VIDEO_JOB_TYPES]),
          sql`${jobs.payload}->>'characterId' = ${c.id}`,
        ),
      );
    const queued = await tx
      .select({ id: generations.id })
      .from(generations)
      .where(and(eq(generations.characterId, c.id), eq(generations.status, "queued")));
    if (queued.length > 0) {
      // Retire their jobs so the worker never picks up a generation that no longer exists.
      await tx
        .update(jobs)
        .set({ status: "failed", lastError: "character deleted", finishedAt: new Date() })
        .where(
          and(
            eq(jobs.status, "waiting"),
            inArray(sql`${jobs.payload}->>'generationId'`, queued.map((q) => q.id)),
          ),
        );
    }
    await tx.delete(characters).where(eq(characters.id, c.id));
  });
  // Hard delete of face data: every object under the character prefix (photos, gen/ and vid/ files).
  try {
    const n = await deletePrefix(keys.characterPrefix(user.id, c.id));
    log.info("character_files_deleted", { requestId, userId: user.id, characterId: c.id, objects: n });
  } catch (e) {
    log.error("character_files_delete_failed", { requestId, characterId: c.id, err: String(e) });
  }
  return noContent();
}, { guests: true });
