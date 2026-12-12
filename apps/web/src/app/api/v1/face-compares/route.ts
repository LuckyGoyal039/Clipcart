import { sql } from "drizzle-orm";
import { faceCompares, jobs } from "@/db/schema";
import { MAX_PHOTO_BYTES, createFaceCompareSchema } from "@/lib/schemas";
import { db } from "@/server/db";
import {
  assertFaceCompareQuota,
  assertFaceMatchOn,
  checkFaceMatchKeys,
  getOwnedFaceCompare,
  serializeFaceCompare,
} from "@/server/face-compares";
import { expireOverdueFaceCompares } from "@/server/housekeeping";
import { ApiError, authed, json, readJson } from "@/server/http";
import { log } from "@/server/log";
import { headObject } from "@/server/storage";
import { scheduleQueueWake } from "@/server/wake";

/**
 * Face match step 2: start the compare. Order: signed in, kill switch (GENERATION_ENABLED), body (both keys and the
 * consent tick), the keys are this user's photo A and B of one compare, both files are stored and fit, then inside the
 * per-user lock: a repeat of the same compare returns it (200), one compare at a time, 20 per UTC day. Inserts the row
 * and its face_compare job (same id) in one transaction, then wakes the cloud worker. 202 with the compare.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  assertFaceMatchOn();
  const body = await readJson(req, createFaceCompareSchema);
  const { compareId, a, b } = checkFaceMatchKeys(user.id, body.keyA, body.keyB);

  const problems: { path: string; message: string; code: string }[] = [];
  await Promise.all(
    [
      { path: "keyA", key: body.keyA, contentType: a.contentType },
      { path: "keyB", key: body.keyB, contentType: b.contentType },
    ].map(async (f) => {
      const head = await headObject(f.key);
      if (!head) {
        problems.push({ path: f.path, message: "File not found in storage", code: "UPLOAD_NOT_FOUND" });
        return;
      }
      const typeOk = !head.contentType || head.contentType.split(";")[0].trim() === f.contentType;
      if (head.size < 1 || head.size > MAX_PHOTO_BYTES || !typeOk) {
        problems.push({
          path: f.path,
          message: `Stored file does not match (size ${head.size} bytes, type ${head.contentType ?? "unknown"})`,
          code: "UPLOAD_MISMATCH",
        });
      }
    }),
  );
  if (problems.length > 0) {
    const code = problems.some((p) => p.code === "UPLOAD_MISMATCH") ? "UPLOAD_MISMATCH" : "UPLOAD_NOT_FOUND";
    throw new ApiError(422, code, "Upload not complete", `${problems.length} file(s) are missing or do not match.`, {
      errors: problems.map(({ path, message }) => ({ path, message })),
    });
  }

  await expireOverdueFaceCompares(user.id, requestId); // frees the one-at-a-time slot held by a timed-out compare
  const created = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"fm:" + user.id}))`);
    const prev = await getOwnedFaceCompare(tx, user.id, compareId);
    if (prev) return { replay: prev };
    await assertFaceCompareQuota(tx, user.id);
    await tx.insert(faceCompares).values({ id: compareId, userId: user.id, status: "waiting" });
    await tx.insert(jobs).values({
      id: compareId,
      type: "face_compare",
      status: "waiting",
      payload: { faceCompareId: compareId, userId: user.id, keyA: body.keyA, keyB: body.keyB },
      requestId,
    });
    return { replay: null };
  });
  if (created.replay) return json(serializeFaceCompare(created.replay), 200);

  log.info("face_compare_queued", { requestId, userId: user.id, faceCompareId: compareId });
  scheduleQueueWake("face_compare", compareId, requestId);
  const row = await getOwnedFaceCompare(db, user.id, compareId);
  return json(serializeFaceCompare(row!), 202, { Location: `/api/v1/face-compares/${compareId}` });
});
