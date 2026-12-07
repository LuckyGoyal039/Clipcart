/**
 * M2 photo analysis, web side: queue the analyze_photos job, readiness, and the reference rule.
 *
 * Shared rules with the Python worker (python/local_gpu/src/clipcart_local/{db,photos_db}.py):
 *  - A3: at most one WAITING analyze job per character, under
 *    pg_advisory_xact_lock(hashtext('analyze:' || characterId)) (the worker's finalize takes it too).
 *  - A7: the reference photo is `status = 'accepted' AND role <> 'holdout'`, ordered by
 *    `quality DESC NULLS LAST, created_at, id`. The strings below are used verbatim here and in the
 *    worker's reference_photo query (a pytest contract test compares both files).
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { characterPhotos, jobs } from "@/db/schema";
import type { Character } from "@/lib/api-types";
import { db } from "./db";
import { ApiError } from "./http";

export const REFERENCE_WHERE_SQL = "status = 'accepted' AND role <> 'holdout'";
export const REFERENCE_ORDER_SQL = "quality DESC NULLS LAST, created_at, id";

/** A7 as Drizzle fragments (only valid in queries on character_photos alone). */
export const referenceWhere = sql.raw(REFERENCE_WHERE_SQL);
export const referenceOrder = sql.raw(REFERENCE_ORDER_SQL);

type Db = typeof db;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Exec = Db | Tx;

export type AnalyzeReason = "upload" | "delete" | "reanalyze" | "backfill";

/** Face methods that copy a face from a reference photo (InstantID). prompt_only / lora do not. */
export const needsReference = (faceMethod: string) => faceMethod === "instantid" || faceMethod === "lora_instantid";

export const photoThumbKey = (userId: string, characterId: string, photoId: string) =>
  `u/${userId}/c/${characterId}/photos/${photoId}-thumb.webp`;

/**
 * Queue (or reuse) the character's analyze job inside `tx`. A waiting job is reused: its photoIds
 * are merged and it runs now. Returns the job id.
 */
export async function enqueueAnalysis(
  tx: Tx,
  characterId: string,
  opts: { requestId: string; reason: AnalyzeReason; photoIds?: string[] },
): Promise<string> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"analyze:" + characterId}))`);
  const [waiting] = await tx
    .select({ id: jobs.id, payload: jobs.payload })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "analyze_photos"),
        eq(jobs.status, "waiting"),
        sql`${jobs.payload}->>'characterId' = ${characterId}`,
      ),
    )
    .orderBy(asc(jobs.createdAt))
    .limit(1);
  if (waiting) {
    const prev = (waiting.payload as { photoIds?: string[] }).photoIds ?? [];
    const merged = [...new Set([...prev, ...(opts.photoIds ?? [])])];
    await tx
      .update(jobs)
      .set({
        runAfter: sql`now()`,
        payload: { ...(waiting.payload as object), ...(merged.length ? { photoIds: merged } : {}) },
      })
      .where(eq(jobs.id, waiting.id));
    return waiting.id;
  }
  const [job] = await tx
    .insert(jobs)
    .values({
      type: "analyze_photos",
      status: "waiting",
      payload: { characterId, reason: opts.reason, ...(opts.photoIds?.length ? { photoIds: opts.photoIds } : {}) },
      requestId: opts.requestId,
    })
    .returning({ id: jobs.id });
  return job.id;
}

/** The character's current analyze job: waiting or running first, else the latest one. */
export async function currentAnalysisJob(ex: Exec, characterId: string): Promise<string | null> {
  const [row] = await ex
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.type, "analyze_photos"), sql`${jobs.payload}->>'characterId' = ${characterId}`))
    .orderBy(sql`(${jobs.status} in ('waiting','running')) desc`, sql`${jobs.createdAt} desc`)
    .limit(1);
  return row?.id ?? null;
}

/** Waiting analyze jobs of this user's other characters (the re-analyze queue guard). */
export async function waitingAnalysesOfUser(ex: Exec, userId: string, exceptCharacterId: string): Promise<number> {
  const [{ n }] = await ex
    .select({ n: sql<number>`count(*)::int` })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "analyze_photos"),
        eq(jobs.status, "waiting"),
        sql`${jobs.payload}->>'characterId' <> ${exceptCharacterId}`,
        sql`${jobs.payload}->>'characterId' in (select id::text from characters where user_id = ${userId})`,
      ),
    );
  return n;
}

/** Reference photo id per character (rule A7). */
export async function referencePhotos(characterIds: string[]) {
  if (characterIds.length === 0) return new Map<string, { id: string; storageKey: string; thumbKey: string | null }>();
  const rows = await db
    .selectDistinctOn([characterPhotos.characterId], {
      characterId: characterPhotos.characterId,
      id: characterPhotos.id,
      storageKey: characterPhotos.storageKey,
      analysis: characterPhotos.analysis,
    })
    .from(characterPhotos)
    .where(and(inArray(characterPhotos.characterId, characterIds), referenceWhere))
    .orderBy(characterPhotos.characterId, referenceOrder);
  return new Map(rows.map((r) => [r.characterId, { id: r.id, storageKey: r.storageKey, thumbKey: r.analysis?.thumbKey ?? null }]));
}

export type PhotoCounts = Character["photos"] & { acceptedTrain: number };

export function photoCounts(rows: { status: string; role: string }[]): PhotoCounts {
  const count = (s: string) => rows.filter((p) => p.status === s).length;
  return {
    total: rows.filter((p) => p.status !== "pending_upload").length,
    uploaded: count("uploaded"),
    accepted: count("accepted"),
    rejected: count("rejected"),
    analyzing: count("uploaded") + count("analyzing"),
    pending: count("pending_upload"),
    holdout: rows.filter((p) => p.status === "accepted" && p.role === "holdout").length,
    acceptedTrain: rows.filter((p) => p.status === "accepted" && p.role !== "holdout").length,
  };
}

export function readiness(c: PhotoCounts, referencePhotoId: string | null): Character["readiness"] {
  const canUseInstantId = c.acceptedTrain >= 1;
  return {
    canUseInstantId,
    canTrainLora: false,
    readyLoraId: null,
    referencePhotoId: canUseInstantId ? referencePhotoId : null,
    state: canUseInstantId ? "ready" : c.analyzing > 0 ? "analyzing" : "needs_photos",
  };
}

/** Rule A11: a method that copies a reference face needs >= 1 accepted, non-holdout photo. */
export async function assertReadyForMethod(characterId: string, faceMethod: string): Promise<void> {
  if (!needsReference(faceMethod)) return;
  const rows = await db
    .select({ status: characterPhotos.status, role: characterPhotos.role })
    .from(characterPhotos)
    .where(eq(characterPhotos.characterId, characterId));
  const c = photoCounts(rows);
  if (c.acceptedTrain >= 1) return;
  if (c.analyzing > 0) {
    throw new ApiError(
      409,
      "PHOTOS_STILL_ANALYZING",
      "Photos are still being checked",
      `${c.analyzing} photo${c.analyzing === 1 ? " is" : "s are"} still being checked. Try again when the check is done.`,
      {},
      { "Retry-After": "5" },
    );
  }
  throw new ApiError(409, "NOT_ENOUGH_PHOTOS", "Add a photo first", "This character needs at least one accepted photo before generating.");
}
