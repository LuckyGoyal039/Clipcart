/**
 * M4 LoRA, web side: serializing, readiness, and the guards the training POST runs under the per-user lock.
 *
 * Which photos count comes from the photo check (server/photo-analysis.ts): a training uses the accepted photos
 * that are not held out (rule A7, `referenceWhere`), in the reference order (best quality first), at most 20;
 * photos still waiting for their check block a training (A's `photoCounts().analyzing`).
 */
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { characterPhotos, characters, jobs, loras } from "@/db/schema";
import type { Character, Lora } from "@/lib/api-types";
import { LORA_CONFIG } from "@/lib/lora";
import type { db } from "./db";
import { notFound } from "./http";
import { photoCounts, referenceOrder, referenceWhere } from "./photo-analysis";

type LoraRow = typeof loras.$inferSelect;
/** db itself or a transaction handle. */
type Exec = Pick<typeof db, "select" | "selectDistinctOn" | "execute">;

export type LoraPhotoCounts = { accepted: number; acceptedTrain: number; analyzing: number };

/** Accepted photos, accepted non-holdout photos, photos still waiting for their check (the photo check's counts). */
export async function loraPhotoCounts(ex: Exec, characterId: string): Promise<LoraPhotoCounts> {
  const rows = await ex
    .select({ status: characterPhotos.status, role: characterPhotos.role, analysis: characterPhotos.analysis })
    .from(characterPhotos)
    .where(eq(characterPhotos.characterId, characterId));
  const c = photoCounts(rows);
  return { accepted: c.accepted, acceptedTrain: c.acceptedTrain, analyzing: c.analyzing };
}

/** The photos a training uses: accepted, not held out (A7), in the reference order, at most maxTrain (20). */
export async function trainSet(ex: Exec, characterId: string): Promise<string[]> {
  const rows = await ex
    .select({ id: characterPhotos.id })
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, characterId), referenceWhere))
    .orderBy(referenceOrder)
    .limit(LORA_CONFIG.maxTrain);
  return rows.map((r) => r.id);
}

/** Enough photos to train: >= 10 accepted (the contract), >= 8 of them not held out, none still being checked. */
export function canTrain(c: LoraPhotoCounts): boolean {
  return c.accepted >= LORA_CONFIG.minAccepted && c.acceptedTrain >= LORA_CONFIG.minTrain && c.analyzing === 0;
}

/** The LoRA fields of Character.readiness. Both stay off (false / null) while LoRA is switched off. */
export function loraReadiness(
  enabled: boolean,
  c: LoraPhotoCounts,
  readyLoraId: string | null,
): Pick<Character["readiness"], "canTrainLora" | "readyLoraId"> {
  return { canTrainLora: enabled && canTrain(c), readyLoraId: enabled ? readyLoraId : null };
}

/** The latest ready LoRA per character (the one LoRA generations use). */
export async function readyLoraIds(ex: Exec, characterIds: string[]): Promise<Map<string, string>> {
  if (characterIds.length === 0) return new Map();
  const rows = await ex
    .selectDistinctOn([loras.characterId], { characterId: loras.characterId, id: loras.id })
    .from(loras)
    .where(and(inArray(loras.characterId, characterIds), eq(loras.status, "ready")))
    .orderBy(loras.characterId, desc(loras.completedAt), desc(loras.createdAt));
  return new Map(rows.map((r) => [r.characterId, r.id]));
}

const dayStart = sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`;

/**
 * Trainings this user started today (UTC), in any state. Counted from `jobs` (payload.userId), not from loras,
 * so deleting a character (which cascades its loras) can never reset the daily limit.
 */
export async function trainingsToday(ex: Exec, userId: string): Promise<number> {
  const [row] = await ex
    .select({ n: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(eq(jobs.type, "train_lora"), sql`${jobs.payload}->>'userId' = ${userId}`, gte(jobs.createdAt, dayStart)));
  return row?.n ?? 0;
}

/** Queued + training LoRAs of this user (any character). */
export async function activeTrainings(ex: Exec, userId: string): Promise<number> {
  const [row] = await ex
    .select({ n: sql<number>`count(*)::int` })
    .from(loras)
    .innerJoin(characters, eq(characters.id, loras.characterId))
    .where(and(eq(characters.userId, userId), inArray(loras.status, ["queued", "training"])));
  return row?.n ?? 0;
}

/** Money reserved by every queued or training LoRA (all users): their worst case is not in the ledger yet. */
export async function reservedTrainingUsd(ex: Exec): Promise<number> {
  const fallback = LORA_CONFIG.presets.standard.reserveUsd;
  const [row] = await ex
    .select({
      usd: sql<string>`coalesce(sum(coalesce((${loras.config}->>'reserveUsd')::numeric, ${fallback}::numeric)), 0)::text`,
    })
    .from(loras)
    .where(inArray(loras.status, ["queued", "training"]));
  return Number(row?.usd ?? 0);
}

export async function getOwnedLora(ex: Exec, userId: string, characterId: string, loraId: string): Promise<LoraRow> {
  const [row] = await ex
    .select({ l: loras })
    .from(loras)
    .innerJoin(characters, eq(characters.id, loras.characterId))
    .where(and(eq(loras.id, loraId), eq(loras.characterId, characterId), eq(characters.userId, userId)));
  if (!row) throw notFound("LoRA");
  return row.l;
}

/** API shape. Never includes volume_path, the config or the photo ids themselves. */
export function serializeLora(l: LoraRow): Lora {
  const total = l.totalSteps ?? null;
  const step = l.step ?? null;
  const progress =
    l.status === "ready" ? 100 : l.status === "training" && total && step != null ? Math.floor((100 * step) / total) : 0;
  return {
    id: l.id,
    characterId: l.characterId,
    baseModel: "sdxl",
    preset: l.preset,
    status: l.status,
    progress: Math.max(0, Math.min(100, progress)),
    step,
    totalSteps: total,
    photoCount: l.photoIds.length,
    triggerWord: l.triggerWord,
    trainSeconds: l.trainSeconds ?? null,
    costUsd: l.costUsd ?? null,
    error:
      l.status === "failed" || l.errorCode
        ? {
            code: l.errorCode ?? "INTERNAL",
            message: l.errorMessage ?? "The training failed.",
            // A training is never retried by the queue (max_attempts 1); the user can train again.
            retryable: false,
          }
        : null,
    createdAt: l.createdAt.toISOString(),
    startedAt: l.startedAt?.toISOString() ?? null,
    completedAt: l.completedAt?.toISOString() ?? null,
  };
}
