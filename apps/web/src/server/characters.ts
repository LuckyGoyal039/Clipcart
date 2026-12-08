import { and, asc, eq, inArray } from "drizzle-orm";
import type { Character, Photo } from "@/lib/api-types";
import { characterPhotos, characters } from "@/db/schema";
import { db } from "./db";
import { env } from "./env";
import { notFound } from "./http";
import { loraReadiness, readyLoraIds } from "./loras";
import { presignGet } from "./storage";

type CharacterRow = typeof characters.$inferSelect;
type PhotoRow = typeof characterPhotos.$inferSelect;

/** Statuses that count as a usable reference photo for InstantID (worker contract). */
export const REFERENCE_STATUSES = ["uploaded", "accepted"] as const;

export async function getOwnedCharacter(userId: string, characterId: string): Promise<CharacterRow> {
  const [row] = await db
    .select()
    .from(characters)
    .where(and(eq(characters.id, characterId), eq(characters.userId, userId)));
  if (!row) throw notFound("Character");
  return row;
}

export async function serializeCharacters(rows: CharacterRow[]): Promise<Character[]> {
  if (rows.length === 0) return [];
  const photos = await db
    .select({
      characterId: characterPhotos.characterId,
      status: characterPhotos.status,
      role: characterPhotos.role,
      storageKey: characterPhotos.storageKey,
      createdAt: characterPhotos.createdAt,
    })
    .from(characterPhotos)
    .where(
      inArray(
        characterPhotos.characterId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(characterPhotos.createdAt), asc(characterPhotos.id));
  // M4: the latest ready LoRA per character (only read while LoRA is switched on).
  const loraOn = env().LORA_ENABLED;
  const ready = loraOn ? await readyLoraIds(db, rows.map((r) => r.id)) : new Map<string, string>();

  return Promise.all(
    rows.map(async (c) => {
      const mine = photos.filter((p) => p.characterId === c.id);
      const count = (s: string) => mine.filter((p) => p.status === s).length;
      const cover = mine.find((p) => (REFERENCE_STATUSES as readonly string[]).includes(p.status));
      const usable = count("uploaded") + count("accepted");
      // Track A adapter: same rule as server/loras.ts loraPhotoCounts (accepted, not held out; uploaded/analyzing
      // still waiting for the photo check).
      const loraCounts = {
        accepted: count("accepted"),
        acceptedTrain: mine.filter((p) => p.status === "accepted" && p.role !== "holdout").length,
        analyzing: count("uploaded") + count("analyzing"),
      };
      return {
        id: c.id,
        name: c.name,
        coverPhotoUrl: cover ? await presignGet(cover.storageKey) : null,
        photos: {
          total: mine.filter((p) => p.status !== "pending_upload").length,
          uploaded: count("uploaded"),
          accepted: count("accepted"),
          rejected: count("rejected"),
          analyzing: count("analyzing"),
          pending: count("pending_upload"),
        },
        readiness: { canUseInstantId: usable > 0, ...loraReadiness(loraOn, loraCounts, ready.get(c.id) ?? null) },
        consent: { version: c.consentVersion, acceptedAt: c.consentAcceptedAt.toISOString() },
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
      } satisfies Character;
    }),
  );
}

export async function serializePhoto(p: PhotoRow): Promise<Photo> {
  const visible = p.status !== "pending_upload";
  return {
    id: p.id,
    status: p.status,
    role: p.role,
    rejectReason: p.rejectReason,
    thumbnailUrl: visible ? await presignGet(p.storageKey) : null,
    contentType: p.contentType,
    sizeBytes: p.sizeBytes,
    width: p.width,
    height: p.height,
    createdAt: p.createdAt.toISOString(),
  };
}
