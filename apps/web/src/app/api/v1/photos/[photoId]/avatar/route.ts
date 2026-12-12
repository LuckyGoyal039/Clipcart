import { and, eq } from "drizzle-orm";
import { characterPhotos, characters } from "@/db/schema";
import { db } from "@/server/db";
import { authed, notFound, uuidParam } from "@/server/http";
import { presignGet } from "@/server/storage";

/**
 * The profile photo behind `user.image` (lib/avatar.ts): a 302 to a fresh presigned link of the 256 px thumbnail of
 * one of the signed-in person's own ACCEPTED character photos. Anyone else's photo, a rejected one or a deleted one
 * is 404, so the avatar falls back to initials. The redirect is cached briefly in this browser only (the link inside
 * stays valid for an hour).
 */
export const GET = authed(async ({ user, params }) => {
  const photoId = uuidParam(params.photoId, "Photo");
  const [row] = await db
    .select({ storageKey: characterPhotos.storageKey, analysis: characterPhotos.analysis })
    .from(characterPhotos)
    .innerJoin(characters, eq(characters.id, characterPhotos.characterId))
    .where(and(eq(characterPhotos.id, photoId), eq(characters.userId, user.id), eq(characterPhotos.status, "accepted")));
  if (!row) throw notFound("Photo");
  const url = await presignGet(row.analysis?.thumbKey ?? row.storageKey);
  return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "private, max-age=600" } });
});
