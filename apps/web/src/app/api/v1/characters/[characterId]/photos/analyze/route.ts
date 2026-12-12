import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { characterPhotos } from "@/db/schema";
import { analyzePhotosSchema } from "@/lib/schemas";
import { getOwnedCharacter, serializePhotos } from "@/server/characters";
import { db } from "@/server/db";
import { MAX_ACTIVE_GENERATIONS } from "@/server/guards";
import { ApiError, authed, json, uuidParam, zodToApiError } from "@/server/http";
import { enqueueAnalysis, lockUserAnalyses, waitingAnalysesOfUser } from "@/server/photo-analysis";
import { scheduleQueueWake } from "@/server/wake";

/**
 * Re-check photos: the listed ones (or every photo of the character) go back to `uploaded` and
 * one analyze_photos job is queued (or the waiting one reused). Photos whose facts are already
 * stored are only re-decided (no download). 429 USER_QUEUE_LIMIT when the user already has
 * 3 analyze jobs waiting for other characters.
 */
export const POST = authed(async ({ user, params, req, requestId }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  let raw: unknown = {};
  const text = await req.text();
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", "Body must be valid JSON.", {
        errors: [{ path: "", message: "Must be a JSON object" }],
      });
    }
  }
  const parsed = analyzePhotosSchema.safeParse(raw);
  if (!parsed.success) throw zodToApiError(parsed.error);
  const ids = parsed.data.photoIds ? [...new Set(parsed.data.photoIds)] : null;

  const jobId = await db.transaction(async (tx) => {
    // Parallel requests for different characters must not all pass the per-user cap.
    await lockUserAnalyses(tx, user.id);
    if (ids) {
      const found = await tx
        .select({ id: characterPhotos.id })
        .from(characterPhotos)
        .where(and(eq(characterPhotos.characterId, c.id), inArray(characterPhotos.id, ids), ne(characterPhotos.status, "pending_upload")));
      if (found.length !== ids.length) throw new ApiError(404, "NOT_FOUND", "Not found", "One or more photos do not exist.");
    }
    if ((await waitingAnalysesOfUser(tx, user.id, c.id)) >= MAX_ACTIVE_GENERATIONS) {
      throw new ApiError(
        429,
        "USER_QUEUE_LIMIT",
        "Too many photo checks waiting",
        `You can have ${MAX_ACTIVE_GENERATIONS} photo checks waiting at once. Wait for one to finish.`,
        {},
        { "Retry-After": "30" },
      );
    }
    await tx
      .update(characterPhotos)
      // A new check: drop the old verdict and any "check failed" error.
      .set({ status: "uploaded", rejectReason: null, analysis: sql`${characterPhotos.analysis} - 'error'` })
      .where(
        and(
          eq(characterPhotos.characterId, c.id),
          ne(characterPhotos.status, "pending_upload"),
          ids ? inArray(characterPhotos.id, ids) : undefined,
        ),
      );
    return enqueueAnalysis(tx, c.id, { requestId, reason: "reanalyze", ...(ids ? { photoIds: ids } : {}) });
  });

  scheduleQueueWake("photos", c.id, requestId);
  const fresh = await db
    .select()
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, c.id), ne(characterPhotos.status, "pending_upload")))
    .orderBy(asc(characterPhotos.createdAt), asc(characterPhotos.id));
  return json({ jobId, photos: await serializePhotos(c.id, fresh) }, 202);
}, { guests: true });
