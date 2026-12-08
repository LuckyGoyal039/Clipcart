import { randomInt } from "node:crypto";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { jobs, loras, usageEvents } from "@/db/schema";
import { LORA_CONFIG } from "@/lib/lora";
import { createLoraSchema } from "@/lib/schemas";
import { getOwnedCharacter } from "@/server/characters";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { secondsUntilUtcMidnight } from "@/server/guards";
import { ApiError, authed, json, readJson, uuidParam } from "@/server/http";
import {
  activeTrainings,
  loraPhotoCounts,
  reservedTrainingUsd,
  serializeLora,
  trainSet,
  trainingsToday,
} from "@/server/loras";
import { log } from "@/server/log";
import { scheduleTrainWake } from "@/server/wake";

/** Max LoRA trainings queued or running per user at once. */
const MAX_ACTIVE_TRAININGS_PER_USER = 1;

/** Newest first. While LoRA is switched off nothing is shown (and the loras table is not read). */
export const GET = authed(async ({ user, params }) => {
  const c = await getOwnedCharacter(user.id, uuidParam(params.characterId, "Character"));
  if (!env().LORA_ENABLED) return json({ data: [] });
  const rows = await db.select().from(loras).where(eq(loras.characterId, c.id)).orderBy(desc(loras.createdAt));
  return json({ data: rows.map(serializeLora) });
});

/**
 * Start a LoRA training. Order: signed in, LoRA switched on (503 TRAINING_DISABLED), kill switch, body, character
 * owned, idempotency replay; then inside pg_advisory_xact_lock(hashtext('gen:' || userId)) (the SAME lock as the
 * generations POST, so the two budget checks cannot race): replay again, one active training per character
 * (409) and per user (429), photos still checked (409), enough photos (409), 2 trainings per UTC day (429, counted
 * from jobs so deleting a character does not reset it), the global budget with every in-flight training's reserve
 * (429). Inserts the lora and its train_lora job (max_attempts 1) in one transaction, then wakes the worker.
 */
export const POST = authed(async ({ req, user, params, requestId }) => {
  const e = env();
  if (!e.LORA_ENABLED) {
    throw new ApiError(
      503,
      "TRAINING_DISABLED",
      "LoRA training is switched off",
      "LoRA training is locked until the cloud GPU is switched on.",
    );
  }
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "GPU work is turned off right now. Try again later.");
  }
  const characterId = uuidParam(params.characterId, "Character");
  const body = await readJson(req, createLoraSchema);
  const character = await getOwnedCharacter(user.id, characterId);
  const preset = LORA_CONFIG.presets[body.preset];

  const idemHeader = req.headers.get("idempotency-key");
  const idempotencyKey = idemHeader && /^[0-9a-f-]{36}$/i.test(idemHeader) ? idemHeader.toLowerCase() : null;
  const findPrev = (exec: Pick<typeof db, "select">, withinDay = true) =>
    exec
      .select()
      .from(loras)
      .where(
        and(
          eq(loras.characterId, character.id),
          eq(loras.idempotencyKey, idempotencyKey!),
          withinDay ? gte(loras.createdAt, sql`now() - interval '24 hours'`) : undefined,
        ),
      )
      .limit(1);
  if (idempotencyKey) {
    const [prev] = await findPrev(db);
    if (prev) return json(serializeLora(prev), 200);
  }

  let created: { lora: typeof loras.$inferSelect; jobId: string } | { replayOf: typeof loras.$inferSelect };
  try {
    created = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"gen:" + user.id}))`);
      if (idempotencyKey) {
        const [prev] = await findPrev(tx);
        if (prev) return { replayOf: prev };
      }
      const [busy] = await tx
        .select({ id: loras.id })
        .from(loras)
        .where(and(eq(loras.characterId, character.id), sql`${loras.status} in ('queued','training')`))
        .limit(1);
      if (busy) throw trainingInProgress();
      if ((await activeTrainings(tx, user.id)) >= MAX_ACTIVE_TRAININGS_PER_USER) {
        throw new ApiError(
          429,
          "USER_QUEUE_LIMIT",
          "A training is already running",
          "You can train one LoRA at a time. Wait for the current training to finish.",
          {},
          { "Retry-After": "60" },
        );
      }
      const counts = await loraPhotoCounts(tx, character.id);
      if (counts.analyzing > 0) {
        throw new ApiError(
          409,
          "PHOTOS_STILL_ANALYZING",
          "Photos are still being checked",
          `${counts.analyzing} photo${counts.analyzing === 1 ? " is" : "s are"} still being checked. Try again when the check is done.`,
          {},
          { "Retry-After": "5" },
        );
      }
      if (counts.accepted < LORA_CONFIG.minAccepted || counts.acceptedTrain < LORA_CONFIG.minTrain) {
        throw new ApiError(
          409,
          "NOT_ENOUGH_PHOTOS",
          "Not enough photos to train",
          `Training needs at least ${LORA_CONFIG.minAccepted} accepted photos (${counts.accepted} now), ` +
            `of which at least ${LORA_CONFIG.minTrain} are not held out for scoring (${counts.acceptedTrain} now).`,
        );
      }
      const today = await trainingsToday(tx, user.id);
      if (today >= LORA_CONFIG.trainingsPerDay) {
        throw new ApiError(
          429,
          "USER_DAILY_LORA_LIMIT",
          "Daily LoRA training limit reached",
          `You have started ${today} of ${LORA_CONFIG.trainingsPerDay} LoRA trainings today. Resets at 00:00 UTC.`,
          {},
          { "Retry-After": String(secondsUntilUtcMidnight()) },
        );
      }
      const [{ spent }] = await tx
        .select({ spent: sql<string>`coalesce(sum(${usageEvents.costUsd}), 0)::text` })
        .from(usageEvents)
        .where(gte(usageEvents.createdAt, sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`));
      const reserved = await reservedTrainingUsd(tx);
      if (Number(spent) + reserved + Number(preset.reserveUsd) > e.DAILY_BUDGET_USD) {
        throw new ApiError(
          429,
          "GLOBAL_DAILY_BUDGET",
          "Daily budget used up",
          `Today's GPU budget cannot cover a ${body.preset} training (it reserves $${preset.reserveUsd}). It resets at 00:00 UTC.`,
          {},
          { "Retry-After": String(secondsUntilUtcMidnight()) },
        );
      }
      const photoIds = await trainSet(tx, character.id);
      const seed = randomInt(0, 2 ** 31 - 1);
      const [lora] = await tx
        .insert(loras)
        .values({
          characterId: character.id,
          baseModel: body.baseModel,
          preset: body.preset,
          status: "queued",
          triggerWord: LORA_CONFIG.trigger,
          config: {
            preset: body.preset,
            steps: preset.steps,
            resolution: preset.resolution,
            rank: preset.rank,
            alpha: preset.alpha,
            learningRate: preset.learningRate,
            warmupSteps: preset.warmupSteps,
            seed,
            triggerWord: LORA_CONFIG.trigger,
            softDeadlineS: preset.softDeadlineS,
            baseModel: body.baseModel,
            reserveUsd: preset.reserveUsd,
          },
          photoIds,
          step: 0,
          totalSteps: preset.steps,
          idempotencyKey,
        })
        .returning();
      const [job] = await tx
        .insert(jobs)
        .values({
          type: "train_lora",
          status: "waiting",
          maxAttempts: 1,
          payload: { loraId: lora.id, characterId: character.id, userId: user.id },
          requestId,
        })
        .returning({ id: jobs.id });
      return { lora, jobId: job.id };
    });
  } catch (err) {
    if (idempotencyKey && uniqueViolation(err, "loras_character_id_idempotency_key_key")) {
      const [prev] = await findPrev(db, false);
      if (prev) return json(serializeLora(prev), 200);
    }
    if (uniqueViolation(err, "loras_one_active_idx")) throw trainingInProgress();
    throw err;
  }
  if ("replayOf" in created) return json(serializeLora(created.replayOf), 200);

  log.info("lora_queued", { requestId, userId: user.id, loraId: created.lora.id, jobId: created.jobId, preset: body.preset });
  scheduleTrainWake(created.lora.id, requestId);
  return json(serializeLora(created.lora), 202, {
    Location: `/api/v1/characters/${character.id}/loras/${created.lora.id}`,
  });
});

const trainingInProgress = () =>
  new ApiError(409, "TRAINING_IN_PROGRESS", "A training is already running", "This character already has a LoRA training queued or running.");

/** Postgres unique_violation (23505) on `constraint`, also when wrapped by drizzle (`cause`). */
function uniqueViolation(err: unknown, constraint: string): boolean {
  for (let e = err as { code?: string; constraint_name?: string; cause?: unknown } | undefined, i = 0; e && i < 5; i++) {
    if (e.code === "23505" && e.constraint_name === constraint) return true;
    e = e.cause as typeof e;
  }
  return false;
}
