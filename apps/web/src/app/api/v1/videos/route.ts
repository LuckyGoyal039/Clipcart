import { and, eq } from "drizzle-orm";
import { videos } from "@/db/schema";
import { createVideoSchema, listVideosQuerySchema } from "@/lib/video-schemas";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { expireOverdueVideosForUser } from "@/server/housekeeping";
import { ApiError, authed, decodeCursor, encodeCursor, json, parseQuery, readJson } from "@/server/http";
import { newestFirst, olderThan } from "@/server/pagination";
import { queueVideo } from "@/server/queue-video";
import { resolveSource, serializeVideos } from "@/server/videos";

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
 * switches (GENERATION_ENABLED, VIDEO_ENABLED), body, then server/queue-video.ts: idempotency replay, source owned
 * (404) and ready (409), lazy expiry, and inside the per-user lock: replay again, active cap (2 queued + running),
 * daily cap (10 per UTC day). Inserts the video and its generate_video job in one transaction.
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
  return queueVideo({
    userId: user.id,
    requestId,
    req,
    jobType: "generate_video",
    prepare: async () => ({
      source: await resolveSource(user.id, body.source),
      values: { kind: "animate", prompt: body.prompt, durationS: body.durationS, motion: body.motion, aspect: body.aspect, seed: body.seed },
    }),
  });
});
