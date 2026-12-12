import { db } from "@/server/db";
import { getOwnedFaceCompare, serializeFaceCompare } from "@/server/face-compares";
import { expireOverdueFaceCompares } from "@/server/housekeeping";
import { authed, json, notFound, uuidParam } from "@/server/http";
import { maybeRewakeQueued } from "@/server/wake";

/** The page polls this every 2 s until done or failed. Never cached; another user's compare is 404. */
export const GET = authed(async ({ user, params, requestId }) => {
  const id = uuidParam(params.compareId, "Face compare");
  await expireOverdueFaceCompares(user.id, requestId);
  const row = await getOwnedFaceCompare(db, user.id, id);
  if (!row) throw notFound("Face compare");
  const out = serializeFaceCompare(row);
  // Still waiting after 60 s: one more wake (at most once a minute per compare and server instance).
  maybeRewakeQueued("face_compare", { id, status: out.status === "waiting" ? "queued" : out.status, createdAt: row.createdAt }, requestId);
  return json(out);
});
