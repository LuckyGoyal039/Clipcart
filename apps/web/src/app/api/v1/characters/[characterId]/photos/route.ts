import { and, asc, eq, ne } from "drizzle-orm";
import { characterPhotos } from "@/db/schema";
import { getOwnedCharacter, serializePhotos } from "@/server/characters";
import { db } from "@/server/db";
import { authed, json, uuidParam } from "@/server/http";
import { expireOverdueAnalysis } from "@/server/housekeeping";
import { maybeRewakePhotos } from "@/server/wake";

export const GET = authed(async ({ user, params, requestId }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  await expireOverdueAnalysis(c.id, requestId);
  const rows = await db
    .select()
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, c.id), ne(characterPhotos.status, "pending_upload")))
    .orderBy(asc(characterPhotos.createdAt), asc(characterPhotos.id));
  // A photo check that has waited 60 s gets one more wake (the photo screen polls this list while checking).
  if (rows.some((r) => r.status === "uploaded" || r.status === "analyzing")) await maybeRewakePhotos(c.id, requestId);
  return json({ data: await serializePhotos(c.id, rows) });
});
