import { and, asc, eq, inArray } from "drizzle-orm";
import type { Character, Photo, RejectReason } from "@/lib/api-types";
import { characterPhotos, characters } from "@/db/schema";
import { db } from "./db";
import { env } from "./env";
import { notFound } from "./http";
import { loraReadiness, readyLoraIds } from "./loras";
import { photoCounts, readiness, referencePhotos } from "./photo-analysis";
import { presignGet } from "./storage";

type CharacterRow = typeof characters.$inferSelect;
type PhotoRow = typeof characterPhotos.$inferSelect;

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
  const ids = rows.map((r) => r.id);
  // M4: the latest ready LoRA per character (only read while LoRA is switched on).
  const loraOn = env().LORA_ENABLED;
  const [photos, refs, ready] = await Promise.all([
    db
      .select({
        characterId: characterPhotos.characterId,
        status: characterPhotos.status,
        role: characterPhotos.role,
        storageKey: characterPhotos.storageKey,
        analysis: characterPhotos.analysis,
      })
      .from(characterPhotos)
      .where(inArray(characterPhotos.characterId, ids))
      .orderBy(asc(characterPhotos.createdAt), asc(characterPhotos.id)),
    referencePhotos(ids),
    loraOn ? readyLoraIds(db, ids) : Promise.resolve(new Map<string, string>()),
  ]);

  return Promise.all(
    rows.map(async (c) => {
      const mine = photos.filter((p) => p.characterId === c.id);
      const counts = photoCounts(mine);
      const { total, uploaded, accepted, rejected, analyzing, pending, holdout } = counts;
      const ref = refs.get(c.id) ?? null;
      // Cover: the reference photo; until there is one, the first photo still being checked.
      const waiting = mine.find((p) => p.status === "uploaded" || p.status === "analyzing");
      const coverKey = ref ? (ref.thumbKey ?? ref.storageKey) : waiting ? (waiting.analysis?.thumbKey ?? waiting.storageKey) : null;
      return {
        id: c.id,
        name: c.name,
        coverPhotoUrl: coverKey ? await presignGet(coverKey) : null,
        photos: { total, uploaded, accepted, rejected, analyzing, pending, holdout },
        // M4: the LoRA fields come from server/loras.ts (both stay off while LoRA is switched off).
        readiness: { ...readiness(counts, ref?.id ?? null), ...loraReadiness(loraOn, counts, ready.get(c.id) ?? null) },
        consent: { version: c.consentVersion, acceptedAt: c.consentAcceptedAt.toISOString() },
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
      } satisfies Character;
    }),
  );
}

export async function serializePhoto(p: PhotoRow, isReference = false): Promise<Photo> {
  const visible = p.status !== "pending_upload";
  const a = p.analysis;
  const analysed = Boolean(a && (a.detScore != null || a.qualityReject));
  const pose = (p.facePose ?? null) as { yaw: number; pitch: number; roll: number } | null;
  return {
    id: p.id,
    status: p.status,
    role: p.role,
    rejectReason: p.rejectReason as RejectReason | null,
    // The worker's 256 px WebP thumbnail when there is one (saves egress), else the original.
    thumbnailUrl: visible ? await presignGet(a?.thumbKey ?? p.storageKey) : null,
    contentType: p.contentType,
    sizeBytes: p.sizeBytes,
    width: p.width,
    height: p.height,
    analysis: analysed
      ? {
          detScore: a?.detScore ?? null,
          faceSize: a?.faceShortSide ?? null,
          sharpness: a?.sharpness ?? null,
          pose,
          quality: p.status === "accepted" || p.status === "rejected" ? p.quality : null,
        }
      : null,
    analysisError: p.status === "uploaded" ? (a?.error ?? null) : null,
    isReference,
    createdAt: p.createdAt.toISOString(),
  };
}

/** Serializes one character's photos, marking the reference photo (rule A7). */
export async function serializePhotos(characterId: string, rows: PhotoRow[]): Promise<Photo[]> {
  const ref = (await referencePhotos([characterId])).get(characterId)?.id ?? null;
  return Promise.all(rows.map((p) => serializePhoto(p, p.id === ref)));
}
