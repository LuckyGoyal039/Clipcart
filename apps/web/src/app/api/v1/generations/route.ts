import { randomBytes } from "node:crypto";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { characterPhotos, generations, jobs, usageEvents } from "@/db/schema";
import { createGenerationSchema, listGenerationsQuerySchema } from "@/lib/schemas";
import { REFERENCE_STATUSES, getOwnedCharacter } from "@/server/characters";
import { db } from "@/server/db";
import { env, isEmailAllowed } from "@/server/env";
import { serializeGenerations } from "@/server/generations";
import { MAX_ACTIVE_GENERATIONS } from "@/server/guards";
import {
  ApiError,
  authed,
  decodeCursor,
  encodeCursor,
  json,
  parseQuery,
  readJson,
} from "@/server/http";
import { log } from "@/server/log";
import { newestFirst, olderThan } from "@/server/pagination";
import { scheduleWake } from "@/server/wake";

export const GET = authed(async ({ req, user }) => {
  const q = parseQuery(req, listGenerationsQuerySchema);
  const cur = decodeCursor(q.cursor);
  const rows = await db
    .select()
    .from(generations)
    .where(
      and(
        eq(generations.userId, user.id),
        q.characterId ? eq(generations.characterId, q.characterId) : undefined,
        q.status ? eq(generations.status, q.status) : undefined,
        olderThan(generations.createdAt, generations.id, cur),
      ),
    )
    .orderBy(...newestFirst(generations.createdAt, generations.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return json({
    data: await serializeGenerations(page),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
  });
});

/**
 * Queue a generation. Order of checks: signed in, kill switch, body, allowlist, character
 * owned, reference photo, idempotency, per-user queue limit, global daily budget.
 * Inserts the generation and its job in one transaction; the local worker polls `jobs`.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  const body = await readJson(req, createGenerationSchema);
  if (!isEmailAllowed(user.email)) {
    throw new ApiError(403, "NOT_ALLOWED_TO_GENERATE", "Not on the invite list", "Your account is not on the invite list for image generation yet.");
  }
  const character = await getOwnedCharacter(user.id, body.characterId);

  const idemHeader = req.headers.get("idempotency-key");
  const idempotencyKey = idemHeader && /^[0-9a-f-]{36}$/i.test(idemHeader) ? idemHeader.toLowerCase() : null;
  if (idempotencyKey) {
    const [prev] = await db
      .select()
      .from(generations)
      .where(
        and(
          eq(generations.userId, user.id),
          eq(generations.idempotencyKey, idempotencyKey),
          gte(generations.createdAt, sql`now() - interval '24 hours'`),
        ),
      );
    if (prev) return json((await serializeGenerations([prev], { withQueuePosition: true }))[0], 200);
  }

  const [ref] = await db
    .select({ id: characterPhotos.id })
    .from(characterPhotos)
    .where(and(eq(characterPhotos.characterId, character.id), inArray(characterPhotos.status, [...REFERENCE_STATUSES])))
    .limit(1);
  if (!ref) {
    throw new ApiError(409, "NOT_ENOUGH_PHOTOS", "Add a photo first", "This character needs at least one uploaded photo before generating.");
  }

  // Server-drawn seeds are < 2^53 so a JS client reads them exactly.
  const seed = body.seed ?? Number(randomBytes(8).readBigUInt64BE() >> BigInt(11));

  const created = await db.transaction(async (tx) => {
    // One user at a time through the queue-limit check, so two fast clicks cannot both pass.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"gen:" + user.id}))`);
    const [{ active }] = await tx
      .select({ active: sql<number>`count(*)::int` })
      .from(generations)
      .where(and(eq(generations.userId, user.id), inArray(generations.status, ["queued", "running"])));
    if (active >= MAX_ACTIVE_GENERATIONS) {
      throw new ApiError(
        429,
        "USER_QUEUE_LIMIT",
        "Too many generations in progress",
        `You can have ${MAX_ACTIVE_GENERATIONS} generations queued or running at once. Wait for one to finish.`,
        {},
        { "Retry-After": "60" },
      );
    }
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const [{ spent }] = await tx
      .select({ spent: sql<string>`coalesce(sum(${usageEvents.costUsd}), 0)::text` })
      .from(usageEvents)
      .where(gte(usageEvents.createdAt, startOfDay));
    if (Number(spent) >= e.DAILY_BUDGET_USD) {
      throw new ApiError(429, "GLOBAL_DAILY_BUDGET", "Daily budget used up", "Today's GPU budget is used up. It resets at 00:00 UTC.");
    }

    const [gen] = await tx
      .insert(generations)
      .values({
        userId: user.id,
        characterId: character.id,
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
      })
      .returning();
    const [job] = await tx
      .insert(jobs)
      .values({ type: "generate", status: "waiting", payload: { generationId: gen.id }, requestId })
      .returning({ id: jobs.id });
    return { gen, jobId: job.id };
  });

  log.info("generation_queued", { requestId, userId: user.id, generationId: created.gen.id, jobId: created.jobId });
  scheduleWake(created.gen.id, requestId, "created");
  const [out] = await serializeGenerations([created.gen], { withQueuePosition: true });
  return json(out, 202, { Location: `/api/v1/generations/${created.gen.id}` });
});
