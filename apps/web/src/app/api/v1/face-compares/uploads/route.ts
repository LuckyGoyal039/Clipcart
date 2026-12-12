import { randomUUID } from "node:crypto";
import { createFaceCompareUploadsSchema } from "@/lib/schemas";
import { db } from "@/server/db";
import { assertFaceCompareQuota, assertFaceMatchOn } from "@/server/face-compares";
import { expireOverdueFaceCompares } from "@/server/housekeeping";
import { authed, json, readJson } from "@/server/http";
import { UPLOAD_URL_TTL_S, keys, presignPut } from "@/server/storage";

/**
 * Face match step 1: a new compare id and two presigned PUTs (10 min), photo A and photo B, under
 * u/{userId}/fm/{compareId}/. No row yet: POST /face-compares makes it. Type and size are signed, so the store refuses
 * any other body; files never used are deleted by the sweeper after 1 h.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  assertFaceMatchOn();
  const body = await readJson(req, createFaceCompareUploadsSchema);
  await expireOverdueFaceCompares(user.id, requestId);
  await assertFaceCompareQuota(db, user.id); // no upload when the compare could not start anyway
  const compareId = randomUUID();
  const expiresAt = new Date(Date.now() + UPLOAD_URL_TTL_S * 1000).toISOString();
  const ticket = async (side: "a" | "b", f: { contentType: string; sizeBytes: number }) => {
    const key = keys.faceMatch(user.id, compareId, side, f.contentType);
    return {
      key,
      uploadUrl: await presignPut(key, f.contentType, f.sizeBytes),
      method: "PUT" as const,
      headers: { "Content-Type": f.contentType },
      expiresAt,
    };
  };
  return json({ compareId, a: await ticket("a", body.a), b: await ticket("b", body.b) }, 201);
});
