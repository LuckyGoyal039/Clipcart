/**
 * A batch of generations that share a pack (generations.pack_id / pack_name): the insert both POST /api/v1/packs
 * (photoshoot pack) and POST /api/v1/packs/storyboard (long story keyframes) use, moved out of the pack route
 * unchanged. From the Idempotency-Key on, in order: replay (a replay returns the pack, 200), the character has an
 * accepted photo (every image copies the face), lazy expiry, then inside the per-user lock: replay again, one active
 * pack per user (429 USER_QUEUE_LIMIT; a pack does not use the 3-generation / 8-image slots of Create), the daily
 * image cap (the pack counts one image per prompt), the cloud gate with a reserve of PACK_IMAGE_RESERVE_USD per image.
 * Inserts the generations and their jobs in one transaction, then wakes the cloud worker once.
 * Face method: like Create's Auto, LoRA + InstantID when the character has a ready LoRA (and LoRA is on), else InstantID.
 * Without a character (a story script's AI cast portraits): plain text-to-image (prompt_only), no photo check.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { generations, jobs } from "@/db/schema";
import { PACK_IMAGE_RESERVE_USD } from "@/lib/capacity-rule";
import { LIMITS } from "@/lib/schemas";
import { layoutSize } from "@/lib/pack-schemas";
import { effectiveFaceMethod } from "@/lib/ui-config/composer-fields";
import { assertCapacity } from "@/server/capacity";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { serializeGenerations } from "@/server/generations";
import { DAILY_IMAGE_LIMIT_PER_USER, MAX_ACTIVE_PACKS, activePacks, imagesUsedToday, secondsUntilUtcMidnight } from "@/server/guards";
import { expireOverdueForUser } from "@/server/housekeeping";
import { ApiError, isUniqueViolation, json } from "@/server/http";
import { log } from "@/server/log";
import { readyLoraIds, reservedTrainingUsd } from "@/server/loras";
import { assertReadyForMethod } from "@/server/photo-analysis";
import { scheduleWake } from "@/server/wake";

type GenRow = typeof generations.$inferSelect;

/** A new random seed below 2^52 (exact in JS), as in POST /generations. */
export const newPackSeed = () => Number(randomBytes(8).readBigUInt64BE() >> BigInt(12));

export type PackInput = {
  req: Request;
  requestId: string;
  userId: string;
  /** null = no character: prompt_only images (a story script's cast portraits). */
  characterId: string | null;
  /** One generation per entry, in order (entry 1 is the pack's first image). No seed = a new random one. */
  prompts: { prompt: string; seed?: number }[];
  packName: string;
  negativePrompt: string;
  /** A PACK_LAYOUTS id. */
  layout: string;
  /** Job i may start `i * staggerS` seconds from now (the 30-minute queue timeout counts from run_after). Default 0. */
  staggerS?: number;
  /** What the 429 one-active-pack message calls it (default "photoshoot pack"). */
  noun?: string;
  /** Extra fields for the pack_queued log line (ids and numbers only). */
  logFields?: Record<string, string | number>;
  /** Apply the one-active-pack rule (default true). Cast portraits skip it: a re-roll must never wait on it. */
  onePack?: boolean;
};

export async function createPackGenerations({
  req,
  requestId,
  userId,
  characterId,
  prompts,
  packName,
  negativePrompt,
  layout,
  staggerS = 0,
  noun = "photoshoot pack",
  logFields = {},
  onePack = true,
}: PackInput): Promise<Response> {
  const e = env();
  // The key is stored on the pack's first generation (the column is unique per user), and a replay returns the pack.
  const idemHeader = req.headers.get("idempotency-key");
  let idempotencyKey = idemHeader && /^[0-9a-f-]{36}$/i.test(idemHeader) ? idemHeader.toLowerCase() : null;
  const findPrev = async (exec: Pick<typeof db, "select">, withinDay = true): Promise<GenRow | undefined> => {
    const [prev] = await exec
      .select()
      .from(generations)
      .where(
        and(
          eq(generations.userId, userId),
          eq(generations.idempotencyKey, idempotencyKey!),
          withinDay ? gte(generations.createdAt, sql`now() - interval '24 hours'`) : undefined,
        ),
      )
      .limit(1);
    return prev;
  };
  const packRows = (exec: Pick<typeof db, "select">, packId: string) =>
    exec
      .select()
      .from(generations)
      .where(and(eq(generations.userId, userId), eq(generations.packId, packId)))
      // Image 1 is the newest row (see the insert), so newest first is the pack's order.
      .orderBy(desc(generations.createdAt), generations.id);
  const respond = async (packId: string, rows: GenRow[], status: 200 | 202) =>
    json({ packId, generations: await serializeGenerations(rows, { withQueuePosition: true }) }, status);
  if (idempotencyKey) {
    const prev = await findPrev(db);
    if (prev?.packId) return respond(prev.packId, await packRows(db, prev.packId), 200);
    // The key belongs to a single Create generation (a client bug): make the pack without a key rather than fail.
    if (prev) idempotencyKey = null;
  }

  // Every image copies the face, so the character needs an accepted photo (409 PHOTOS_STILL_ANALYZING / NOT_ENOUGH_PHOTOS).
  if (characterId) await assertReadyForMethod(characterId, "instantid");
  await expireOverdueForUser(userId, requestId);

  const loraId = e.LORA_ENABLED && characterId ? ((await readyLoraIds(db, [characterId])).get(characterId) ?? null) : null;
  const faceMethod = effectiveFaceMethod(characterId ? "character" : "nobody", "auto", Boolean(loraId));
  const size = layoutSize(layout);
  const settings = {
    steps: LIMITS.steps.default,
    guidanceScale: LIMITS.guidanceScale.default,
    width: size.w,
    height: size.h,
    identityStrength: LIMITS.identityStrength.default,
    loraStrength: LIMITS.loraStrength.default,
  };

  let created: { packId: string; rows: GenRow[] } | { replayOf: string };
  try {
    created = await db.transaction(async (tx) => {
      // The same per-user lock as POST /generations: a pack and a Create click never pass the caps together.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"gen:" + userId}))`);
      if (idempotencyKey) {
        const prev = await findPrev(tx);
        if (prev?.packId) return { replayOf: prev.packId };
      }
      if (onePack && (await activePacks(tx, userId)) >= MAX_ACTIVE_PACKS) {
        throw new ApiError(
          429,
          "USER_QUEUE_LIMIT",
          `A ${noun} is already running`,
          `You can have 1 ${noun} queued or running at once. Wait for it to finish.`,
          {},
          { "Retry-After": "60" },
        );
      }
      const used = await imagesUsedToday(tx, userId);
      if (used + prompts.length > DAILY_IMAGE_LIMIT_PER_USER) {
        throw new ApiError(
          429,
          "USER_DAILY_LIMIT",
          "Daily image limit reached",
          `You have used ${used} of ${DAILY_IMAGE_LIMIT_PER_USER} images today. This needs ${prompts.length}. Resets at 00:00 UTC.`,
          {},
          { "Retry-After": String(secondsUntilUtcMidnight()) },
        );
      }
      const reserved = e.LORA_ENABLED ? await reservedTrainingUsd(tx) : 0;
      await assertCapacity(tx, new Date(), reserved + prompts.length * PACK_IMAGE_RESERVE_USD);

      const packId = randomUUID();
      const rows = await tx
        .insert(generations)
        .values(
          prompts.map((p, i) => ({
            userId,
            characterId,
            loraId,
            baseModel: "sdxl",
            faceMethod,
            prompt: p.prompt,
            negativePrompt,
            numImages: 1,
            // Server-drawn, < 2^52 (as in POST /generations).
            seed: p.seed ?? newPackSeed(),
            settings,
            status: "queued" as const,
            stage: "queued",
            progress: 0,
            idempotencyKey: i === 0 ? idempotencyKey : null,
            packId,
            packName,
            // Image 1 a millisecond newer than image 2, …: newest-first lists (Gallery, the feed) show the pack in order.
            createdAt: sql`now() - make_interval(secs => ${i / 1000})`,
          })),
        )
        .returning();
      rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      await tx.insert(jobs).values(
        rows.map((g, i) => ({
          type: "generate" as const,
          status: "waiting" as const,
          payload: { generationId: g.id },
          requestId,
          ...(staggerS > 0 && i > 0 ? { runAfter: sql`now() + make_interval(secs => ${i * staggerS})` } : {}),
        })),
      );
      return { packId, rows };
    });
  } catch (err) {
    // Belt and braces: another request inserted the same key first (unique per user).
    if (idempotencyKey && isUniqueViolation(err, "generations_user_id_idempotency_key_key")) {
      const prev = await findPrev(db, false);
      if (prev?.packId) return respond(prev.packId, await packRows(db, prev.packId), 200);
    }
    throw err;
  }
  if ("replayOf" in created) return respond(created.replayOf, await packRows(db, created.replayOf), 200);

  log.info("pack_queued", { requestId, userId, packId: created.packId, ...logFields, generations: created.rows.length });
  // One wake: the worker drains every waiting job once it is up (the feed's polling re-wakes a stuck one).
  scheduleWake(created.rows[0].id, requestId, "created");
  return respond(created.packId, created.rows, 202);
}
