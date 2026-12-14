/**
 * The Face match game, web side: the upload keys, the guards and the result a client polls.
 *
 * Flow: POST /face-compares/uploads hands out two presigned PUTs under u/{userId}/fm/{compareId}/{a|b}.{ext};
 * POST /face-compares checks both keys belong to this user's compare, HEADs them, and queues ONE face_compare job
 * whose id IS the compare id (so reads join jobs by primary key). The analyze pool on Modal scores the pair and
 * deletes both photos (ai_worker/local_gpu clipcart_local/face_compare.py).
 *
 * The state a client sees comes from the row AND its job: a job failed by a gate (kill switch, budget) or the overdue
 * rule is reported failed even when its row was not updated, so nothing ever says "comparing" forever.
 */
import { and, eq, sql } from "drizzle-orm";
import { faceCompares, jobs, type FACE_COMPARE_STATUSES } from "@/db/schema";
import type { FaceCompare } from "@/lib/api-types";
import type { db } from "@/server/db";
import { env } from "@/server/env";
import {
  DAILY_FACE_COMPARE_LIMIT_PER_USER,
  MAX_ACTIVE_FACE_COMPARES,
  activeFaceCompares,
  faceComparesToday,
  secondsUntilUtcMidnight,
} from "@/server/guards";
import { ApiError } from "@/server/http";
import { EXT_BY_TYPE } from "@/server/storage";

export type FaceCompareStatus = (typeof FACE_COMPARE_STATUSES)[number];

export type ApiFaceCompare = FaceCompare;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const KEY_RE = new RegExp(`^u/([A-Za-z0-9_-]{8,64})/fm/(${UUID})/([ab])\\.(jpg|png|webp)$`);
const TYPE_BY_EXT: Record<string, string> = Object.fromEntries(Object.entries(EXT_BY_TYPE).map(([t, e]) => [e, t]));

export type FaceMatchKey = { userId: string; compareId: string; side: "a" | "b"; contentType: string };

/** The parts of a face match upload key (storage.ts keys.faceMatch), or null for anything else. */
export function parseFaceMatchKey(key: string): FaceMatchKey | null {
  const m = KEY_RE.exec(key);
  if (!m) return null;
  return { userId: m[1], compareId: m[2], side: m[3] as "a" | "b", contentType: TYPE_BY_EXT[m[4]] };
}

/**
 * Both keys must be this user's photo A and photo B of ONE compare (422 VALIDATION_FAILED otherwise, with no hint of
 * whose key it was). Returns the compare id and both content types.
 */
export function checkFaceMatchKeys(userId: string, keyA: string, keyB: string) {
  const a = parseFaceMatchKey(keyA);
  const b = parseFaceMatchKey(keyB);
  const errors: { path: string; message: string }[] = [];
  if (!a || a.userId !== userId || a.side !== "a") errors.push({ path: "keyA", message: "Not your photo A upload" });
  if (!b || b.userId !== userId || b.side !== "b") errors.push({ path: "keyB", message: "Not your photo B upload" });
  if (errors.length === 0 && a!.compareId !== b!.compareId) errors.push({ path: "keyB", message: "Photo B belongs to another compare" });
  if (errors.length > 0 || !a || !b) {
    throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", `${errors.length} field${errors.length === 1 ? " is" : "s are"} invalid.`, {
      errors,
    });
  }
  return { compareId: a.compareId, a, b };
}

/** The kill switch: the game runs on the same cloud worker as image making, so GENERATION_ENABLED switches it off. */
export function assertFaceMatchOn(): void {
  if (!env().GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Face match is switched off", "Face match is turned off right now. Try again later.");
  }
}

type Exec = Pick<typeof db, "select">;

/** 429 USER_QUEUE_LIMIT (one compare at a time) / USER_DAILY_LIMIT (20 per UTC day). */
export async function assertFaceCompareQuota(exec: Exec, userId: string): Promise<void> {
  if ((await activeFaceCompares(exec, userId)) >= MAX_ACTIVE_FACE_COMPARES) {
    throw new ApiError(
      429,
      "USER_QUEUE_LIMIT",
      "A compare is still running",
      `You can run ${MAX_ACTIVE_FACE_COMPARES} face compare at a time. Wait for it to finish.`,
      {},
      { "Retry-After": "10" },
    );
  }
  const used = await faceComparesToday(exec, userId);
  if (used >= DAILY_FACE_COMPARE_LIMIT_PER_USER) {
    throw new ApiError(
      429,
      "USER_DAILY_LIMIT",
      "Daily face match limit reached",
      `You have used ${used} of ${DAILY_FACE_COMPARE_LIMIT_PER_USER} face compares today. Resets at 00:00 UTC.`,
      {},
      { "Retry-After": String(secondsUntilUtcMidnight()) },
    );
  }
}

type Row = typeof faceCompares.$inferSelect & { jobStatus: string | null; jobResult: unknown };

const jobErrorCode = (result: unknown): string | null => {
  const code = (result as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : null;
};

/** The row as the API shows it: a final row as is, else the job's state (a failed or vanished job reads as failed). */
export function serializeFaceCompare(r: Row): ApiFaceCompare {
  let status: FaceCompareStatus = r.status;
  let error = r.error;
  if (status === "waiting" || status === "running") {
    if (r.jobStatus === "failed" || r.jobStatus === "done" || r.jobStatus === null) {
      status = "failed";
      error = jobErrorCode(r.jobResult) ?? error ?? "INTERNAL";
    } else if (r.jobStatus === "running") {
      status = "running";
    } else {
      status = "waiting";
    }
  }
  const done = status === "done";
  return {
    id: r.id,
    status,
    score: done ? r.score : null,
    faceA: done ? r.faceA : null,
    faceB: done ? r.faceB : null,
    error: status === "failed" ? error : null,
    createdAt: r.createdAt.toISOString(),
    finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
  };
}

/** This user's compare with its job's state, or null (another user's id reads as missing). */
export async function getOwnedFaceCompare(exec: Exec, userId: string, id: string): Promise<Row | null> {
  const [row] = await exec
    .select({
      id: faceCompares.id,
      userId: faceCompares.userId,
      status: faceCompares.status,
      score: faceCompares.score,
      faceA: faceCompares.faceA,
      faceB: faceCompares.faceB,
      error: faceCompares.error,
      createdAt: faceCompares.createdAt,
      finishedAt: faceCompares.finishedAt,
      jobStatus: sql<string | null>`${jobs.status}`,
      jobResult: jobs.result,
    })
    .from(faceCompares)
    .leftJoin(jobs, eq(jobs.id, faceCompares.id))
    .where(and(eq(faceCompares.id, id), eq(faceCompares.userId, userId)))
    .limit(1);
  return row ?? null;
}
