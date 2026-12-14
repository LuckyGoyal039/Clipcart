/**
 * M2 photo analysis, web side: queue the analyze_photos job, readiness, and the reference rule.
 *
 * Shared rules with the Python worker (ai_worker/local_gpu/src/clipcart_local/{db,photos_db}.py):
 *  - A3: at most one WAITING analyze job per character, under
 *    pg_advisory_xact_lock(hashtext('analyze:' || characterId)) (the worker's finalize takes it too).
 *  - A7: the reference photo is `status = 'accepted' AND role <> 'holdout'`, ordered by
 *    `quality DESC NULLS LAST, created_at, id`. The strings below are used verbatim here and in the
 *    worker's reference_photo query (a pytest contract test compares both files).
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { characterPhotos, jobs, type PhotoAnalysisJson } from "@/db/schema";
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

/**
 * Face methods that need an accepted reference photo. InstantID (and LoRA + InstantID) copies its face;
 * prompt_only and lora (the LoRA alone) do not, but the worker still loads the reference photo for every
 * generation and scores its images (ArcFace) against it, so they need one too: without it the job fails with
 * missing_reference after a paid wake. A future method that needs no reference at all (no copy, no score)
 * returns false here.
 */
const REFERENCE_METHODS: ReadonlySet<string> = new Set(["instantid", "lora_instantid", "prompt_only", "lora"]);
export const needsReference = (faceMethod: string) => REFERENCE_METHODS.has(faceMethod);

export const photoThumbKey = (userId: string, characterId: string, photoId: string) =>
  `u/${userId}/c/${characterId}/photos/${photoId}-thumb.webp`;

/** Most photo ids a job payload carries (photos waiting for a check are picked up by status anyway). */
export const MAX_JOB_PHOTO_IDS = 100;

/**
 * Queue (or reuse) the character's analyze job inside `tx`. A waiting job is reused: its photoIds
 * are merged (only live photos of the character, at most MAX_JOB_PHOTO_IDS) and it runs now. The
 * reuse is guarded by status = 'waiting': if a worker claimed the job in the meantime, a new waiting
 * job is inserted so the new photos are never left without a check. Returns the job id.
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
  const fresh = (opts.photoIds ?? []).map((id) => id.toLowerCase());
  if (waiting) {
    const prev = ((waiting.payload as { photoIds?: string[] }).photoIds ?? []).map((id) => id.toLowerCase());
    const merged = await livePhotoIds(tx, characterId, [...new Set([...prev, ...fresh])]);
    const rest: Record<string, unknown> = { ...(waiting.payload as object) };
    delete rest.photoIds;
    const reused = await tx
      .update(jobs)
      .set({ runAfter: sql`now()`, payload: { ...rest, ...(merged.length ? { photoIds: merged } : {}) } })
      .where(and(eq(jobs.id, waiting.id), eq(jobs.status, "waiting")))
      .returning({ id: jobs.id });
    if (reused.length === 1) return reused[0].id;
    // A worker claimed it between our SELECT and UPDATE: queue a new job for the new photos.
  }
  const ids = await livePhotoIds(tx, characterId, [...new Set(fresh)]);
  const [job] = await tx
    .insert(jobs)
    .values({
      type: "analyze_photos",
      status: "waiting",
      payload: { characterId, reason: opts.reason, ...(ids.length ? { photoIds: ids } : {}) },
      requestId: opts.requestId,
    })
    .returning({ id: jobs.id });
  return job.id;
}

/** The ids that are still photos of this character (deleted ones dropped), newest last, capped. */
async function livePhotoIds(tx: Tx, characterId: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: characterPhotos.id })
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, characterId), inArray(characterPhotos.id, ids)));
  const live = new Set(rows.map((r) => r.id));
  return ids.filter((id) => live.has(id)).slice(-MAX_JOB_PHOTO_IDS);
}

/** Serializes one user's re-analyze requests so the per-user cap holds (lock order: user, then character). */
export async function lockUserAnalyses(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"analyze-user:" + userId}))`);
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

export type PhotoCounts = Character["photos"] & { acceptedTrain: number; failed: number };

/** An `uploaded` photo whose last check failed for good waits for a Re-check, not for a worker. */
const checkFailed = (p: { status: string; analysis?: PhotoAnalysisJson | null }) => p.status === "uploaded" && Boolean(p.analysis?.error);

export function photoCounts(rows: { status: string; role: string; analysis?: PhotoAnalysisJson | null }[]): PhotoCounts {
  const count = (s: string) => rows.filter((p) => p.status === s).length;
  const failed = rows.filter(checkFailed).length;
  return {
    total: rows.filter((p) => p.status !== "pending_upload").length,
    uploaded: count("uploaded"),
    accepted: count("accepted"),
    rejected: count("rejected"),
    analyzing: count("uploaded") - failed + count("analyzing"),
    failed,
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

/** Rule A11: a method that needs a reference face (every method today) needs >= 1 accepted, non-holdout photo. */
export async function assertReadyForMethod(characterId: string, faceMethod: string): Promise<void> {
  if (!needsReference(faceMethod)) return;
  const rows = await db
    .select({ status: characterPhotos.status, role: characterPhotos.role, analysis: characterPhotos.analysis })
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
  throw new ApiError(
    409,
    "NOT_ENOUGH_PHOTOS",
    "Add a photo first",
    c.failed > 0
      ? "This character needs at least one accepted photo before generating. A photo check failed: re-check it."
      : "This character needs at least one accepted photo before generating.",
  );
}
