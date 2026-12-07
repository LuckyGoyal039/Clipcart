import { and, asc, eq, ne } from "drizzle-orm";
import { characterPhotos } from "@/db/schema";
import { getOwnedCharacter, serializePhoto } from "@/server/characters";
import { db } from "@/server/db";
import { authed, json, uuidParam } from "@/server/http";

export const GET = authed(async ({ user, params }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  const rows = await db
    .select()
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, c.id), ne(characterPhotos.status, "pending_upload")))
    .orderBy(asc(characterPhotos.createdAt), asc(characterPhotos.id));
  return json({ data: await Promise.all(rows.map(serializePhoto)) });
});
