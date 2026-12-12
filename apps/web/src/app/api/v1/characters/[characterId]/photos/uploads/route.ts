import { randomUUID } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import { characterPhotos } from "@/db/schema";
import type { UploadTicket } from "@/lib/api-types";
import { MAX_PHOTOS_PER_CHARACTER, createUploadsSchema } from "@/lib/schemas";
import { getOwnedCharacter } from "@/server/characters";
import { MAX_GUEST_PHOTOS } from "@/server/guards";
import { GUEST_DETAIL, signUpRequired } from "@/server/guests";
import { db } from "@/server/db";
import { ApiError, authed, json, readJson, uuidParam } from "@/server/http";
import { UPLOAD_URL_TTL_S, keys, presignPut } from "@/server/storage";

/** Step 1: create pending photo rows and hand out presigned PUT URLs (10 min). */
export const POST = authed(async ({ req, user, params }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  const body = await readJson(req, createUploadsSchema);

  const rows = await db.transaction(async (tx) => {
    // Serialize concurrent upload requests for one character so the 20-photo cap holds.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${c.id}))`);
    // Unfinished uploads older than 1 hour do not count (the sweeper deletes them later).
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(characterPhotos)
      .where(
        and(
          eq(characterPhotos.characterId, c.id),
          ne(characterPhotos.status, "rejected"),
          sql`(${characterPhotos.status} <> 'pending_upload' or ${characterPhotos.createdAt} > now() - interval '1 hour')`,
        ),
      );
    if (user.isAnonymous && n + body.files.length > MAX_GUEST_PHOTOS) throw signUpRequired(GUEST_DETAIL.photos);
    if (n + body.files.length > MAX_PHOTOS_PER_CHARACTER) {
      throw new ApiError(
        409,
        "PHOTO_LIMIT_REACHED",
        "Photo limit reached",
        `A character can hold ${MAX_PHOTOS_PER_CHARACTER} photos. It has ${n}; you tried to add ${body.files.length}.`,
      );
    }
    const values = body.files.map((f) => {
      const id = randomUUID();
      return {
        id,
        characterId: c.id,
        storageKey: keys.photo(user.id, c.id, id, f.contentType),
        contentType: f.contentType,
        sizeBytes: f.sizeBytes,
      };
    });
    return tx.insert(characterPhotos).values(values).returning();
  });

  const expiresAt = new Date(Date.now() + UPLOAD_URL_TTL_S * 1000).toISOString();
  const uploads: UploadTicket[] = await Promise.all(
    rows.map(async (r) => ({
      photoId: r.id,
      // Signed type and size: the store itself refuses any other body (see presignPut).
      uploadUrl: await presignPut(r.storageKey, r.contentType, r.sizeBytes),
      method: "PUT" as const,
      headers: { "Content-Type": r.contentType },
      expiresAt,
    })),
  );
  return json({ uploads }, 201);
}, { guests: true });
