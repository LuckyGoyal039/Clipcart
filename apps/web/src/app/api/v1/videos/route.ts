import { randomBytes } from "node:crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import { jobs, videos } from "@/db/schema";
import { createVideoSchema, listVideosQuerySchema } from "@/lib/video-schemas";
import { assertCapacity, videoReserveUsd } from "@/server/capacity";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { DAILY_VIDEO_LIMIT_PER_USER, MAX_ACTIVE_VIDEOS, activeVideos, secondsUntilUtcMidnight, videosUsedToday } from "@/server/guards";
import { expireOverdueVideosForUser } from "@/server/housekeeping";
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
import { reservedTrainingUsd } from "@/server/loras";
import { newestFirst, olderThan } from "@/server/pagination";
import { resolveSource, serializeVideos, type VideoRow } from "@/server/videos";
import { scheduleQueueWake } from "@/server/wake";

export const GET = authed(async ({ req, user, requestId }) => {
  const q = parseQuery(req, listVideosQuerySchema);
  await expireOverdueVideosForUser(user.id, requestId);
  const cur = decodeCursor(q.cursor);
  const rows = await db
    .select()
    .from(videos)
    .where(
      and(
        eq(videos.userId, user.id),
        q.characterId ? eq(videos.characterId, q.characterId) : undefined,
        q.status ? eq(videos.status, q.status) : undefined,
        olderThan(videos.createdAt, videos.id, cur),
      ),
    )
    .orderBy(...newestFirst(videos.createdAt, videos.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return json({
    data: await serializeVideos(page),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
  });
});

/**
 * Queue a video from one of the user's generated images or accepted photos. Checks, in order: signed in, kill
 * switches (GENERATION_ENABLED, VIDEO_ENABLED), body, idempotency replay, source owned (404) and ready (409),
 * then inside the per-user lock: replay again, active cap (2 queued + running), daily cap (10 per UTC day).
 * Inserts the video and its generate_video job in one transaction; the laptop worker polls `jobs`.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  if (!e.VIDEO_ENABLED) {
    throw new ApiError(503, "VIDEO_DISABLED", "Videos are switched off", "Making videos is turned off right now. Try again later.");
  }
  const body = await readJson(req, createVideoSchema);

  const idemHeader = req.headers.get("idempotency-key");
  const idempotencyKey = idemHeader && /^[0-9a-f-]{36}$/i.test(idemHeader) ? idemHeader.toLowerCase() : null;
  // A replay returns the first result (200), whatever the body says now.
  const findPrev = (exec: Pick<typeof db, "select">, withinDay = true) =>
    exec
      .select()
      .from(videos)
      .where(
        and(
          eq(videos.userId, user.id),
          eq(videos.idempotencyKey, idempotencyKey!),
          withinDay ? gte(videos.createdAt, sql`now() - interval '24 hours'`) : undefined,
        ),
      )
      .limit(1);
  const replay = async (prev: VideoRow) => json((await serializeVideos([prev], { withQueuePosition: true }))[0], 200);
  if (idempotencyKey) {
    const [prev] = await findPrev(db);
    if (prev) return replay(prev);
  }

  const source = await resolveSource(user.id, body.source);

  // Frees queue slots held by videos no worker picked up in 30 minutes (before the active cap check).
  await expireOverdueVideosForUser(user.id, requestId);

  const seed = body.seed ?? Number(randomBytes(8).readBigUInt64BE() >> BigInt(12)); // < 2^52, exact in JS

  let created: { video: VideoRow; jobId: string } | { replayOf: VideoRow };
  try {
    created = await db.transaction(async (tx) => {
      // One user at a time through the cap checks, so two fast clicks cannot both pass.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"video:" + user.id}))`);
      if (idempotencyKey) {
        const [prev] = await findPrev(tx);
        if (prev) return { replayOf: prev };
      }
      if ((await activeVideos(tx, user.id)) >= MAX_ACTIVE_VIDEOS) {
        throw new ApiError(
          429,
          "USER_QUEUE_LIMIT",
          "Too many videos in progress",
          `You can have ${MAX_ACTIVE_VIDEOS} videos queued or running at once.`,
          {},
          { "Retry-After": "60" },
        );
      }
      const used = await videosUsedToday(tx, user.id);
      if (used >= DAILY_VIDEO_LIMIT_PER_USER) {
        throw new ApiError(
          429,
          "USER_DAILY_LIMIT",
          "Daily video limit reached",
          `You have made ${used} of ${DAILY_VIDEO_LIMIT_PER_USER} videos today. Resets at 00:00 UTC.`,
          {},
          { "Retry-After": String(secondsUntilUtcMidnight()) },
        );
      }
      // Videos run on the Modal media pool (and may call a real-model GPU): the cloud gate, with a reserve that
      // must still fit under today's and this month's budget: one per video that can still run (every user's:
      // running, or queued for less than the 30-minute queue timeout), one for this video, and every in-flight
      // LoRA training's reserve.
      const [{ n: inFlight }] = (await tx.execute(
        sql`select count(*)::int as n from videos
             where status = 'running' or (status = 'queued' and created_at > now() - interval '30 minutes')`,
      )) as unknown as { n: number }[];
      const trainings = e.LORA_ENABLED ? await reservedTrainingUsd(tx) : 0;
      await assertCapacity(tx, new Date(), videoReserveUsd(e) * (Number(inFlight) + 1) + trainings);

      const [video] = await tx
        .insert(videos)
        .values({
          userId: user.id,
          characterId: source.characterId,
          sourceKind: source.kind,
          sourceGenerationId: source.generationId,
          sourceImageId: source.imageId,
          sourcePhotoId: source.photoId,
          sourceStorageKey: source.storageKey,
          prompt: body.prompt,
          durationS: body.durationS,
          motion: body.motion,
          aspect: body.aspect,
          seed,
          status: "queued",
          stage: "queued",
          progress: 0,
          idempotencyKey,
        })
        .returning();
      // characterId in the payload: the worker's --user-email-like filter and account erasure (by characterId)
      // cover video jobs with no SQL change.
      const [job] = await tx
        .insert(jobs)
        .values({ type: "generate_video", status: "waiting", payload: { videoId: video.id, characterId: source.characterId }, requestId })
        .returning({ id: jobs.id });
      return { video, jobId: job.id };
    });
  } catch (err) {
    // Belt and braces: another request inserted the same key first (unique per user).
    if (idempotencyKey && isUniqueViolation(err, "videos_user_id_idempotency_key_key")) {
      const [prev] = await findPrev(db, false);
      if (prev) return replay(prev);
    }
    throw err;
  }
  if ("replayOf" in created) return replay(created.replayOf);

  log.info("video_queued", { requestId, userId: user.id, videoId: created.video.id, jobId: created.jobId });
  scheduleQueueWake("video", created.video.id, requestId);
  const [out] = await serializeVideos([created.video], { withQueuePosition: true });
  return json(out, 202, { Location: `/api/v1/videos/${created.video.id}` });
});
