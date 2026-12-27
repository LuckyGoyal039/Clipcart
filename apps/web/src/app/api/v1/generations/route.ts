import { randomBytes } from "node:crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import { generations, jobs } from "@/db/schema";
import { isLoraMethod } from "@/lib/lora";
import { createGenerationSchema, createGenerationSchemaWithLora, listGenerationsQuerySchema } from "@/lib/schemas";
import { getOwnedCharacter } from "@/server/characters";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { serializeGenerations } from "@/server/generations";
import { assertGuestCanGenerate, guestIpHash } from "@/server/guests";
import { expireOverdueForUser } from "@/server/housekeeping";
import {
  DAILY_IMAGE_LIMIT_PER_USER,
  MAX_ACTIVE_GENERATIONS,
  MAX_ACTIVE_IMAGES,
  activeLoad,
  imagesUsedToday,
  notKeyframe,
  secondsUntilUtcMidnight,
} from "@/server/guards";
import {
  ApiError,
  authed,
  decodeCursor,
  encodeCursor,
  isUniqueViolation,
  json,
  parseQuery,
  readJson,
} from "@/server/http";
import { log } from "@/server/log";
import { readyLoraIds, reservedTrainingUsd } from "@/server/loras";
import { newestFirst, olderThan } from "@/server/pagination";
import { assertReadyForMethod } from "@/server/photo-analysis";
import { assertCapacity } from "@/server/capacity";
import { maybeRewake, scheduleWake } from "@/server/wake";

export const GET = authed(async ({ req, user, requestId }) => {
  const q = parseQuery(req, listGenerationsQuerySchema);
  await expireOverdueForUser(user.id, requestId); // no worker running: fail what timed out (one EXISTS query normally)
  const cur = decodeCursor(q.cursor);
  const rows = await db
    .select()
    .from(generations)
    .where(
      and(
        eq(generations.userId, user.id),
        q.characterId ? eq(generations.characterId, q.characterId) : undefined,
        q.status ? eq(generations.status, q.status) : undefined,
        q.packId ? eq(generations.packId, q.packId) : undefined,
        // A story script's scene keyframes belong to their video: never in the feed, gallery, pickers or character page.
        notKeyframe,
        olderThan(generations.createdAt, generations.id, cur),
      ),
    )
    .orderBy(...newestFirst(generations.createdAt, generations.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  // A pack (a photoshoot pack or a storyboard of up to 36 keyframes) can outlast one GPU drain, and its page polls
  // this list, not GET /generations/{id}: re-wake the worker for the pack's oldest queued image (rate-limited there).
  if (q.packId) {
    const oldestQueued = page.findLast((g) => g.status === "queued");
    if (oldestQueued) await maybeRewake(oldestQueued, requestId);
  }
  return json({
    data: await serializeGenerations(page),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
  });
});

/**
 * Queue a generation. Any signed-in user may generate. Order of checks: signed in, kill switch,
 * body, character owned, idempotency replay, reference photo, then inside the per-user lock:
 * (No characterId = plain text-to-image: the body schema forces prompt_only and the character checks are skipped.)
 * idempotency replay again, per-user queue limit (3 generations / 8 images), daily image cap
 * (DAILY_IMAGE_LIMIT_PER_USER), the cloud capacity gate (owner pause, GPU unavailable, daily + monthly budget).
 * Inserts the generation and its job in one transaction, then wakes the Modal cloud worker.
 * Guests ("Try it free", server/guests.ts) get one image (numImages forced to 1) under the guest caps
 * (403 SIGN_UP_REQUIRED), checked right after the idempotency replay.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  // LoRA methods are 422 (today's message) unless LoRA is switched on.
  const parsed = await readJson(req, e.LORA_ENABLED ? createGenerationSchemaWithLora : createGenerationSchema);
  const guest = Boolean(user.isAnonymous);
  const body = guest ? { ...parsed, numImages: 1 } : parsed;
  const ipHash = guest ? await guestIpHash(req) : null;
  const character = body.characterId ? await getOwnedCharacter(user.id, body.characterId) : null;

  const idemHeader = req.headers.get("idempotency-key");
  const idempotencyKey = idemHeader && /^[0-9a-f-]{36}$/i.test(idemHeader) ? idemHeader.toLowerCase() : null;
  // A replay returns the first result (200), whatever the body says now.
  const findPrev = (exec: Pick<typeof db, "select">, withinDay = true) =>
    exec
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
  const replay = async (prev: typeof generations.$inferSelect) =>
    json((await serializeGenerations([prev], { withQueuePosition: true }))[0], 200);
  if (idempotencyKey) {
    const [prev] = await findPrev(db);
    if (prev) return replay(prev);
  }

  // Methods that copy a reference face need an accepted photo (409 PHOTOS_STILL_ANALYZING / NOT_ENOUGH_PHOTOS).
  if (character) await assertReadyForMethod(character.id, body.faceMethod);

  // Frees queue slots held by generations no worker picked up in 30 minutes (before the queue limit check).
  await expireOverdueForUser(user.id, requestId);

  // M4: a LoRA method uses the character's latest ready LoRA; without one it cannot run.
  let loraId: string | null = null;
  if (character && isLoraMethod(body.faceMethod)) {
    loraId = (await readyLoraIds(db, [character.id])).get(character.id) ?? null;
    if (!loraId) {
      throw new ApiError(409, "LORA_NOT_READY", "No trained LoRA yet", "Train a LoRA for this character first, or use InstantID.");
    }
  }

  // Server-drawn seeds are < 2^52, so seed + numImages - 1 (image i uses seed + i) stays exact in JS.
  const seed = body.seed ?? Number(randomBytes(8).readBigUInt64BE() >> BigInt(12));

  let created: { gen: typeof generations.$inferSelect; jobId: string } | { replayOf: typeof generations.$inferSelect };
  try {
    created = await db.transaction(async (tx) => {
      // One user at a time through the queue-limit check, so two fast clicks cannot both pass.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"gen:" + user.id}))`);
      // Parallel requests with the same key all passed the first lookup; the lock serializes them,
      // so look again here. Before the limits: a replay is never blocked by the queue it filled.
      if (idempotencyKey) {
        const [prev] = await findPrev(tx);
        if (prev) return { replayOf: prev };
      }
      if (ipHash) await assertGuestCanGenerate(tx, user.id, ipHash);
      const active = await activeLoad(tx, user.id);
      if (active.generations >= MAX_ACTIVE_GENERATIONS || active.images + body.numImages > MAX_ACTIVE_IMAGES) {
        throw new ApiError(
          429,
          "USER_QUEUE_LIMIT",
          "Too many generations in progress",
          active.generations >= MAX_ACTIVE_GENERATIONS
            ? `You can have ${MAX_ACTIVE_GENERATIONS} generations queued or running at once. Wait for one to finish.`
            : `You can have ${MAX_ACTIVE_IMAGES} images queued or running at once (${active.images} now, this needs ${body.numImages}). Wait for one to finish.`,
          {},
          { "Retry-After": "60" },
        );
      }
      const limit = DAILY_IMAGE_LIMIT_PER_USER;
      const used = await imagesUsedToday(tx, user.id);
      if (used + body.numImages > limit) {
        throw new ApiError(
          429,
          "USER_DAILY_LIMIT",
          "Daily image limit reached",
          `You have used ${used} of ${limit} images today. This needs ${body.numImages}. Resets at 00:00 UTC.`,
          {},
          { "Retry-After": String(secondsUntilUtcMidnight()) },
        );
      }
      // The cloud gate: owner's pause, an unavailable cloud GPU, today's and this month's budget. Queued or running
      // LoRA trainings have reserved their worst case (same lock as the training POST), so it must fit on top.
      const reserved = e.LORA_ENABLED ? await reservedTrainingUsd(tx) : 0;
      await assertCapacity(tx, new Date(), reserved);

      const [gen] = await tx
        .insert(generations)
        .values({
          userId: user.id,
          characterId: character?.id ?? null,
          loraId,
          baseModel: body.baseModel,
          faceMethod: body.faceMethod,
          prompt: body.prompt,
          negativePrompt: body.negativePrompt ?? null,
          numImages: body.numImages,
          seed,
          settings: body.settings,
          status: "queued",
          stage: "queued",
          progress: 0,
          idempotencyKey,
          guestIpHash: ipHash,
        })
        .returning();
      const [job] = await tx
        .insert(jobs)
        .values({ type: "generate", status: "waiting", payload: { generationId: gen.id }, requestId })
        .returning({ id: jobs.id });
      return { gen, jobId: job.id };
    });
  } catch (err) {
    // Belt and braces: another request inserted the same key first (unique per user).
    if (idempotencyKey && isUniqueViolation(err, "generations_user_id_idempotency_key_key")) {
      const [prev] = await findPrev(db, false);
      if (prev) return replay(prev);
    }
    throw err;
  }
  if ("replayOf" in created) return replay(created.replayOf);

  log.info("generation_queued", { requestId, userId: user.id, generationId: created.gen.id, jobId: created.jobId });
  scheduleWake(created.gen.id, requestId, "created");
  const [out] = await serializeGenerations([created.gen], { withQueuePosition: true });
  return json(out, 202, { Location: `/api/v1/generations/${created.gen.id}` });
}, { guests: true });
