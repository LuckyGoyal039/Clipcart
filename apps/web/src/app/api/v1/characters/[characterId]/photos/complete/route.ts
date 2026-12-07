import { and, eq, inArray } from "drizzle-orm";
import { characterPhotos } from "@/db/schema";
import { MAX_PHOTO_BYTES, completeUploadsSchema } from "@/lib/schemas";
import { getOwnedCharacter, serializePhoto } from "@/server/characters";
import { db } from "@/server/db";
import { ApiError, authed, json, readJson, uuidParam } from "@/server/http";
import { headObject } from "@/server/storage";

/**
 * Step 2: confirm uploads. HEADs each object (exists, size within limit and as declared,
 * same content type) and marks the photo `uploaded`. The face check (analyze_photos job)
 * is not queued yet: the local worker only handles `generate` today, so jobId is null.
 */
export const POST = authed(async ({ user, params, req }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  const body = await readJson(req, completeUploadsSchema);
  const ids = [...new Set(body.photoIds)];

  const rows = await db
    .select()
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, c.id), inArray(characterPhotos.id, ids)));
  if (rows.length !== ids.length) throw new ApiError(404, "NOT_FOUND", "Not found", "One or more photos do not exist.");

  const problems: { path: string; message: string; code: string }[] = [];
  const confirmed: { id: string; size: number }[] = [];
  await Promise.all(
    rows.map(async (r) => {
      if (r.status !== "pending_upload") return; // already confirmed: idempotent
      const head = await headObject(r.storageKey);
      if (!head) {
        problems.push({ path: `photoIds.${ids.indexOf(r.id)}`, message: "File not found in storage", code: "UPLOAD_NOT_FOUND" });
        return;
      }
      const typeOk = !head.contentType || head.contentType.split(";")[0].trim() === r.contentType;
      if (head.size < 1 || head.size > MAX_PHOTO_BYTES || head.size !== r.sizeBytes || !typeOk) {
        problems.push({
          path: `photoIds.${ids.indexOf(r.id)}`,
          message: `Stored file does not match (size ${head.size} bytes, type ${head.contentType ?? "unknown"})`,
          code: "UPLOAD_MISMATCH",
        });
        return;
      }
      confirmed.push({ id: r.id, size: head.size });
    }),
  );
  if (problems.length > 0) {
    const code = problems.some((p) => p.code === "UPLOAD_MISMATCH") ? "UPLOAD_MISMATCH" : "UPLOAD_NOT_FOUND";
    throw new ApiError(422, code, "Upload not complete", `${problems.length} file(s) are missing or do not match.`, {
      errors: problems.map(({ path, message }) => ({ path, message })),
    });
  }
  if (confirmed.length > 0) {
    await db
      .update(characterPhotos)
      .set({ status: "uploaded" })
      .where(
        and(
          eq(characterPhotos.status, "pending_upload"),
          inArray(
            characterPhotos.id,
            confirmed.map((x) => x.id),
          ),
        ),
      );
  }
  const fresh = await db
    .select()
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, c.id), inArray(characterPhotos.id, ids)));
  return json({ jobId: null, photos: await Promise.all(fresh.map(serializePhoto)) }, 202);
});
