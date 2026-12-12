import { and, eq, inArray } from "drizzle-orm";
import { characterPhotos } from "@/db/schema";
import { MAX_PHOTO_BYTES, completeUploadsSchema } from "@/lib/schemas";
import { getOwnedCharacter, serializePhotos } from "@/server/characters";
import { db } from "@/server/db";
import { ApiError, authed, json, readJson, uuidParam } from "@/server/http";
import { currentAnalysisJob, enqueueAnalysis } from "@/server/photo-analysis";
import { headObject } from "@/server/storage";
import { scheduleQueueWake } from "@/server/wake";

/**
 * Step 2: confirm uploads. HEADs each object (exists, size within limit and as declared,
 * same content type), marks the photo `uploaded` and queues the face check (one
 * analyze_photos job per character, reused while it waits) in the same transaction.
 * Repeating the call is idempotent: same jobId, no new job.
 */
export const POST = authed(async ({ user, params, req, requestId }) => {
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
  const jobId = await db.transaction(async (tx) => {
    const marked =
      confirmed.length > 0
        ? await tx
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
            )
            .returning({ id: characterPhotos.id })
        : [];
    if (marked.length > 0) {
      return enqueueAnalysis(tx, c.id, { requestId, reason: "upload", photoIds: marked.map((m) => m.id) });
    }
    // Nothing new (a repeated call): report the job that is already checking these photos.
    return (await currentAnalysisJob(tx, c.id)) ?? (rows.some((r) => r.status === "uploaded")
      ? enqueueAnalysis(tx, c.id, { requestId, reason: "upload" })
      : null);
  });
  if (jobId) scheduleQueueWake("photos", c.id, requestId);
  const fresh = await db
    .select()
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, c.id), inArray(characterPhotos.id, ids)));
  return json({ jobId, photos: await serializePhotos(c.id, fresh) }, 202);
}, { guests: true });
