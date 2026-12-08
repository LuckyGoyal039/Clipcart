/**
 * M4 LoRA, web side: serializing, readiness, and the guards the training POST runs under the per-user lock.
 *
 * TRACK A ADAPTER (photo analysis). Which photos count is decided by the photo check (track A, which assigns
 * status accepted/rejected and role train/holdout). Until A is on dev, the two functions marked ADAPTER below
 * read the columns directly with A's documented rules (A7: usable = `status = 'accepted' AND role <> 'holdout'`;
 * a photo still waiting for its check is `uploaded` or `analyzing`). When A lands, switch them to A's
 * `photoCounts()` and `referenceOrder` from server/photo-analysis.ts (same meaning, plus A's "check failed" case
 * and the quality order). Nothing else here depends on A.
 */
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { characterPhotos, characters, jobs, loras } from "@/db/schema";
import type { Character, Lora } from "@/lib/api-types";
import { LORA_CONFIG } from "@/lib/lora";
import type { db } from "./db";
import { notFound } from "./http";

type LoraRow = typeof loras.$inferSelect;
/** db itself or a transaction handle. */
type Exec = Pick<typeof db, "select" | "selectDistinctOn" | "execute">;

/** The A7 rule, verbatim as in track A's REFERENCE_WHERE_SQL. */
export const TRAIN_PHOTO_WHERE_SQL = "status = 'accepted' AND role <> 'holdout'";
/** Order of the training set (ADAPTER: track A orders by `quality DESC NULLS LAST, created_at, id`). */
const TRAIN_ORDER = [asc(characterPhotos.createdAt), asc(characterPhotos.id)];

export type LoraPhotoCounts = { accepted: number; acceptedTrain: number; analyzing: number };

/** ADAPTER: accepted photos, accepted non-holdout photos, photos still waiting for their check. */
export async function loraPhotoCounts(ex: Exec, characterId: string): Promise<LoraPhotoCounts> {
  const [row] = await ex
    .select({
      accepted: sql<number>`count(*) filter (where ${characterPhotos.status} = 'accepted')::int`,
      acceptedTrain: sql<number>`count(*) filter (where ${sql.raw(TRAIN_PHOTO_WHERE_SQL)})::int`,
      analyzing: sql<number>`count(*) filter (where ${characterPhotos.status} in ('uploaded','analyzing'))::int`,
    })
    .from(characterPhotos)
    .where(eq(characterPhotos.characterId, characterId));
  return { accepted: row?.accepted ?? 0, acceptedTrain: row?.acceptedTrain ?? 0, analyzing: row?.analyzing ?? 0 };
}

/** ADAPTER: the photos a training uses: accepted, not held out, in A7 order, at most maxTrain (20). */
export async function trainSet(ex: Exec, characterId: string): Promise<string[]> {
  const rows = await ex
    .select({ id: characterPhotos.id })
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, characterId), sql.raw(TRAIN_PHOTO_WHERE_SQL)))
    .orderBy(...TRAIN_ORDER)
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
