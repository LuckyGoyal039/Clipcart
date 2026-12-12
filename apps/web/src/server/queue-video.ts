/**
 * Queue one video (animate, talking or story): the create steps the POST routes share, moved out of V2's
 * app/api/v1/videos/route.ts unchanged. In order:
 *   1. idempotency replay (a replay returns the first result with 200, whatever its kind or the body says now);
 *   2. `prepare()`: the route's own checks (V3 capabilities and end frame, source owned 404 / ready 409) and the row
 *      values (V3 camera/intensity/end go in `settings`);
 *   3. lazy expiry of this user's overdue videos (frees queue slots before the cap check);
 *   4. inside the per-user advisory lock: replay again, active cap (2 queued + running), daily cap (10 per UTC day).
 *      Both caps count every videos row, so animate and talking share them (owner decision);
 *   5. the cloud gate (cloud-first): the owner's pause and today's and this month's budget, with a reserve: one per
 *      video that can still run (every user's; a talking one at the talking reserve; a story at one video reserve per
 *      scene, plus the talking reserve with a voiceover), one for this video, and every in-flight LoRA training's reserve;
 *   6. insert the video and its job (payload {videoId, characterId}) in one transaction, then wake the Modal worker
 *      (media pool) after the response.
 */
import { randomBytes } from "node:crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import { jobs, videos, type VIDEO_JOB_TYPES } from "@/db/schema";
import { assertCapacity, talkingReserveUsd, videoReserveUsd } from "@/server/capacity";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { DAILY_VIDEO_LIMIT_PER_USER, MAX_ACTIVE_VIDEOS, activeVideos, secondsUntilUtcMidnight, videosUsedToday } from "@/server/guards";
import { expireOverdueVideosForUser } from "@/server/housekeeping";
import { ApiError, isUniqueViolation, json } from "@/server/http";
import { log } from "@/server/log";
import { reservedTrainingUsd } from "@/server/loras";
import { serializeVideos, type ResolvedSource, type VideoRow } from "@/server/videos";
import { scheduleQueueWake } from "@/server/wake";

type VideoInsert = typeof videos.$inferInsert;
/** The per-kind columns a route chooses; everything else (owner, source, status, key) is set here. */
export type VideoValues = Pick<VideoInsert, "kind" | "prompt" | "durationS" | "motion" | "aspect" | "voice" | "settings" | "scenes"> & {
  seed?: number | null;
};

export type QueueVideoInput = {
  userId: string;
  requestId: string;
  req: Request;
  jobType: (typeof VIDEO_JOB_TYPES)[number];
  /** The route's own checks after the first replay check; returns the resolved source and the row values. */
  prepare: () => Promise<{ source: ResolvedSource; values: VideoValues }>;
  /** The budget headroom this video needs (USD); default reserveFor(jobType). A story passes its own (per scene). */
  reserveUsd?: number;
};

/** A UUID Idempotency-Key header, lower-cased, or null (any other value is ignored, as in V2). */
export function idempotencyKeyOf(req: Request): string | null {
  const h = req.headers.get("idempotency-key");
  return h && /^[0-9a-f-]{36}$/i.test(h) ? h.toLowerCase() : null;
}

/** A new random seed below 2^52 (exact in JS). */
export const newSeed = () => Number(randomBytes(8).readBigUInt64BE() >> BigInt(12));

/** The budget headroom a new video of this job type needs (USD). */
export function reserveFor(jobType: QueueVideoInput["jobType"]): number {
  const e = env();
  return jobType === "generate_talking" ? talkingReserveUsd(e) : videoReserveUsd(e);
}

/** A story's reserve: one video reserve per scene, plus the talking reserve when it has a voiceover. */
export function storyReserveUsd(scenes: number, voiced: boolean): number {
  const e = env();
  return videoReserveUsd(e) * scenes + (voiced ? talkingReserveUsd(e) : 0);
}

export async function queueVideo({ userId, requestId, req, jobType, prepare, reserveUsd }: QueueVideoInput): Promise<Response> {
  const idempotencyKey = idempotencyKeyOf(req);
  const findPrev = (exec: Pick<typeof db, "select">, withinDay = true) =>
    exec
      .select()
      .from(videos)
      .where(
        and(
          eq(videos.userId, userId),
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

  const { source, values } = await prepare();

  // Frees queue slots held by videos no worker picked up in 30 minutes (before the active cap check).
  await expireOverdueVideosForUser(userId, requestId);

  const seed = values.seed ?? newSeed();

  let created: { video: VideoRow; jobId: string } | { replayOf: VideoRow };
  try {
    created = await db.transaction(async (tx) => {
      // One user at a time through the cap checks, so two fast clicks cannot both pass.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"video:" + userId}))`);
      if (idempotencyKey) {
        const [prev] = await findPrev(tx);
        if (prev) return { replayOf: prev };
      }
      if ((await activeVideos(tx, userId)) >= MAX_ACTIVE_VIDEOS) {
        throw new ApiError(
          429,
          "USER_QUEUE_LIMIT",
          "Too many videos in progress",
          `You can have ${MAX_ACTIVE_VIDEOS} videos queued or running at once.`,
          {},
          { "Retry-After": "60" },
        );
      }
      const used = await videosUsedToday(tx, userId);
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
      // running, or queued for less than the 30-minute queue timeout; talking videos at the talking reserve; a
      // story at one video reserve per scene, plus the talking reserve with a voiceover), one for this video, and
      // every in-flight LoRA training's reserve.
      const e = env();
      const [{ clips, voices }] = (await tx.execute(
        sql`select (count(*) filter (where kind = 'animate')
                    + coalesce(sum(jsonb_array_length(scenes)) filter (where kind = 'story' and jsonb_typeof(scenes) = 'array'), 0))::int as clips,
                   count(*) filter (where kind = 'talking' or (kind = 'story' and char_length(prompt) > 0))::int as voices
              from videos
             where status = 'running' or (status = 'queued' and created_at > now() - interval '30 minutes')`,
      )) as unknown as { clips: number; voices: number }[];
      const trainings = e.LORA_ENABLED ? await reservedTrainingUsd(tx) : 0;
      const inFlight = videoReserveUsd(e) * Number(clips) + talkingReserveUsd(e) * Number(voices);
      await assertCapacity(tx, new Date(), inFlight + (reserveUsd ?? reserveFor(jobType)) + trainings);

      const [video] = await tx
        .insert(videos)
        .values({
          userId,
          characterId: source.characterId,
          sourceKind: source.kind,
          sourceGenerationId: source.generationId,
          sourceImageId: source.imageId,
          sourcePhotoId: source.photoId,
          sourceStorageKey: source.storageKey,
          kind: values.kind,
          prompt: values.prompt,
          durationS: values.durationS,
          motion: values.motion,
          aspect: values.aspect,
          voice: values.voice ?? null,
          scenes: values.scenes ?? null,
          ...(values.settings ? { settings: values.settings } : {}),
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
        .values({ type: jobType, status: "waiting", payload: { videoId: video.id, characterId: source.characterId }, requestId })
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

  log.info("video_queued", { requestId, userId, videoId: created.video.id, jobId: created.jobId, kind: values.kind });
  scheduleQueueWake("video", created.video.id, requestId);
  const [out] = await serializeVideos([created.video], { withQueuePosition: true });
  return json(out, 202, { Location: `/api/v1/videos/${created.video.id}` });
}
