import { and, eq } from "drizzle-orm";
import { videos } from "@/db/schema";
import { VIDEO_CAMERA_MOTION, createVideoSchema, listVideosQuerySchema } from "@/lib/video-schemas";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { expireOverdueVideosForUser } from "@/server/housekeeping";
import { ApiError, authed, decodeCursor, encodeCursor, json, parseQuery, readJson } from "@/server/http";
import { unsupportedSettings } from "@/lib/video-capabilities";
import { newestFirst, olderThan } from "@/server/pagination";
import { queueVideo } from "@/server/queue-video";
import { getVideoCapabilities } from "@/server/video-capabilities";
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
    // A story script's prompt is its whole story: lists show its start (GET /videos/{id} has it all).
    data: await serializeVideos(page, { previewPrompt: true }),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
  });
});

/**
 * Queue a video from one of the user's generated images or accepted photos. Checks, in order: signed in, kill
 * switches (GENERATION_ENABLED, VIDEO_ENABLED), body, then server/queue-video.ts: idempotency replay, then this route's
 * checks (the live engines' capabilities, V3: 422 per unsupported field; source owned 404 and ready 409; the end
 * frame, V3: owned 404, ready 409, same character 422), lazy expiry, and inside the per-user lock: replay again,
 * active cap (2 queued + running), daily cap (10 per UTC day; an end-frame video counts as one video). Inserts the
 * video and its generate_video job in one transaction.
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
    prepare: async () => {
      // What the live video workers can make (V3). An option one of them lacks is refused here, before any lookup.
      const unsupported = unsupportedSettings(body, await getVideoCapabilities());
      if (unsupported.length) {
        const n = unsupported.length;
        throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", `${n} field${n === 1 ? " is" : "s are"} invalid.`, {
          errors: unsupported,
        });
      }
      const source = await resolveSource(user.id, body.source);
      // The end frame: owned (404 first, so another user's image never reveals its character), ready (409), and of the
      // same character as the start (422).
      const end = body.endFrame ? await resolveSource(user.id, body.endFrame, "end") : null;
      if (end && end.characterId !== source.characterId) {
        throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", "1 field is invalid.", {
          errors: [{ path: "endFrame", message: "The end frame must show the same character." }],
        });
      }
      return {
        source,
        values: {
          kind: "animate",
          prompt: body.prompt,
          durationS: body.durationS,
          // The legacy column keeps one of the five V2 motions (the 0007 CHECK); the V3 controls go to settings.
          motion: VIDEO_CAMERA_MOTION[body.camera],
          settings: {
            v: 1,
            camera: body.camera,
            intensity: body.intensity,
            ...(end &&
              (end.kind === "generation_image"
                ? { end: { kind: end.kind, imageId: end.imageId!, generationId: end.generationId! } }
                : { end: { kind: end.kind, photoId: end.photoId! } })),
          },
          aspect: body.aspect,
          seed: body.seed,
        },
      };
    },
  });
});
