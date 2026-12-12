import { randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { generations, jobs } from "@/db/schema";
import { PACK_IMAGE_RESERVE_USD } from "@/lib/capacity-rule";
import { LIMITS } from "@/lib/schemas";
import { createPackSchema, layoutSize } from "@/lib/pack-schemas";
import { effectiveFaceMethod } from "@/lib/ui-config/composer-fields";
import { PACK_SIZE, findPack, packNegativePrompt } from "@/lib/ui-config/photo-packs";
import { assertCapacity } from "@/server/capacity";
import { getOwnedCharacter } from "@/server/characters";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { serializeGenerations } from "@/server/generations";
import { DAILY_IMAGE_LIMIT_PER_USER, MAX_ACTIVE_PACKS, activePacks, imagesUsedToday, secondsUntilUtcMidnight } from "@/server/guards";
import { expireOverdueForUser } from "@/server/housekeeping";
import { ApiError, authed, isUniqueViolation, json, readJson } from "@/server/http";
import { log } from "@/server/log";
import { readyLoraIds, reservedTrainingUsd } from "@/server/loras";
import { assertReadyForMethod } from "@/server/photo-analysis";
import { scheduleWake } from "@/server/wake";

type GenRow = typeof generations.$inferSelect;

/**
 * Photoshoot pack: one image per scene of a pack (lib/ui-config/photo-packs.ts) for a saved character, in one go.
 * Checks, in order: signed in, kill switch, body (pack id from the config, layout), character owned, Idempotency-Key
 * replay, the character has an accepted photo, then inside the per-user lock: replay again, one active pack per user
 * (429 USER_QUEUE_LIMIT; a pack does not use the 3-generation / 8-image slots of Create), the daily image cap (the pack
 * counts PACK_SIZE images), the cloud gate with a reserve for the pack's images. Inserts the PACK_SIZE generations
 * (sharing pack_id and pack_name) and their jobs in one transaction, then wakes the cloud worker once.
 * Face method: like Create's Auto, LoRA + InstantID when the character has a ready LoRA (and LoRA is on), else InstantID.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  const body = await readJson(req, createPackSchema);
  const pack = findPack(body.packId)!; // the schema only lets config ids through
  const character = await getOwnedCharacter(user.id, body.characterId);

  // The key is stored on the pack's first generation (the column is unique per user), and a replay returns the pack.
  const idemHeader = req.headers.get("idempotency-key");
  let idempotencyKey = idemHeader && /^[0-9a-f-]{36}$/i.test(idemHeader) ? idemHeader.toLowerCase() : null;
  const findPrev = async (exec: Pick<typeof db, "select">, withinDay = true): Promise<GenRow | undefined> => {
    const [prev] = await exec
      .select()
      .from(generations)
      .where(
        and(
          eq(generations.userId, user.id),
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
      .where(and(eq(generations.userId, user.id), eq(generations.packId, packId)))
      // Scene 1 is the newest row (see the insert), so newest first is scene order.
      .orderBy(desc(generations.createdAt), generations.id);
  const respond = async (packId: string, rows: GenRow[], status: 200 | 202) =>
    json({ packId, generations: await serializeGenerations(rows, { withQueuePosition: true }) }, status);
  if (idempotencyKey) {
    const prev = await findPrev(db);
    if (prev?.packId) return respond(prev.packId, await packRows(db, prev.packId), 200);
    // The key belongs to a single Create generation (a client bug): make the pack without a key rather than fail.
    if (prev) idempotencyKey = null;
  }

  // Every scene copies the face, so the character needs an accepted photo (409 PHOTOS_STILL_ANALYZING / NOT_ENOUGH_PHOTOS).
  await assertReadyForMethod(character.id, "instantid");
  await expireOverdueForUser(user.id, requestId);

  const loraId = e.LORA_ENABLED ? ((await readyLoraIds(db, [character.id])).get(character.id) ?? null) : null;
  const faceMethod = effectiveFaceMethod("character", "auto", Boolean(loraId));
  const size = layoutSize(body.layout);
  const settings = {
    steps: LIMITS.steps.default,
    guidanceScale: LIMITS.guidanceScale.default,
    width: size.w,
    height: size.h,
    identityStrength: LIMITS.identityStrength.default,
    loraStrength: LIMITS.loraStrength.default,
  };
  const negativePrompt = packNegativePrompt(body.negativePrompt);
  const scenes = pack.scenes.slice(0, PACK_SIZE);

  let created: { packId: string; rows: GenRow[] } | { replayOf: string };
  try {
    created = await db.transaction(async (tx) => {
      // The same per-user lock as POST /generations: a pack and a Create click never pass the caps together.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"gen:" + user.id}))`);
      if (idempotencyKey) {
        const prev = await findPrev(tx);
        if (prev?.packId) return { replayOf: prev.packId };
      }
      if ((await activePacks(tx, user.id)) >= MAX_ACTIVE_PACKS) {
        throw new ApiError(
          429,
          "USER_QUEUE_LIMIT",
          "A photoshoot pack is already running",
          "You can have 1 photoshoot pack queued or running at once. Wait for it to finish.",
          {},
          { "Retry-After": "60" },
        );
      }
      const used = await imagesUsedToday(tx, user.id);
      if (used + scenes.length > DAILY_IMAGE_LIMIT_PER_USER) {
        throw new ApiError(
          429,
          "USER_DAILY_LIMIT",
          "Daily image limit reached",
          `You have used ${used} of ${DAILY_IMAGE_LIMIT_PER_USER} images today. This needs ${scenes.length}. Resets at 00:00 UTC.`,
          {},
          { "Retry-After": String(secondsUntilUtcMidnight()) },
        );
      }
      const reserved = e.LORA_ENABLED ? await reservedTrainingUsd(tx) : 0;
      await assertCapacity(tx, new Date(), reserved + scenes.length * PACK_IMAGE_RESERVE_USD);

      const packId = randomUUID();
      const rows = await tx
        .insert(generations)
        .values(
          scenes.map((s, i) => ({
            userId: user.id,
            characterId: character.id,
            loraId,
            baseModel: "sdxl",
            faceMethod,
            prompt: s.prompt,
            negativePrompt,
            numImages: 1,
            // Server-drawn, < 2^52 (as in POST /generations).
            seed: Number(randomBytes(8).readBigUInt64BE() >> BigInt(12)),
            settings,
            status: "queued" as const,
            stage: "queued",
            progress: 0,
            idempotencyKey: i === 0 ? idempotencyKey : null,
            packId,
            packName: pack.name,
            // Scene 1 a millisecond newer than scene 2, …: newest-first lists (Gallery, the feed) show the pack in order.
            createdAt: sql`now() - make_interval(secs => ${i / 1000})`,
          })),
        )
        .returning();
      rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      await tx.insert(jobs).values(rows.map((g) => ({ type: "generate" as const, status: "waiting" as const, payload: { generationId: g.id }, requestId })));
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

  log.info("pack_queued", { requestId, userId: user.id, packId: created.packId, pack: pack.id, generations: created.rows.length });
  // One wake: the worker drains every waiting job once it is up (the feed's polling re-wakes a stuck one).
  scheduleWake(created.rows[0].id, requestId, "created");
  return respond(created.packId, created.rows, 202);
});
