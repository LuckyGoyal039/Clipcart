import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { generations, jobs, videos } from "@/db/schema";
import { SCRIPT_KEYFRAME_PACK } from "@/lib/script-schemas";
import { db } from "@/server/db";
import { expireOverdueVideosForUser } from "@/server/housekeeping";
import { ApiError, authed, json, noContent, uuidParam } from "@/server/http";
import { log } from "@/server/log";
import { deletePrefix, keys } from "@/server/storage";
import { getOwnedVideo, serializeVideos } from "@/server/videos";
import { maybeRewake, maybeRewakeQueued } from "@/server/wake";

/** A story script's scene keyframes: generations with pack_id = the video's id (and the keyframe pack name). */
const keyframesOf = (userId: string, videoId: string) =>
  and(eq(generations.userId, userId), eq(generations.packId, videoId), eq(generations.packName, SCRIPT_KEYFRAME_PACK));

/**
 * Live progress endpoint: the UI polls this every 2 s (4 s after 30 s). Never cached. A story script still waiting
 * for scene pictures re-wakes the GPU pool for its oldest queued keyframe (at most once a minute; the keyframes run on
 * the image pool while the video's own job waits on the media pool).
 */
export const GET = authed(async ({ user, params, requestId }) => {
  const id = uuidParam(params.videoId, "Video");
  await expireOverdueVideosForUser(user.id, requestId);
  const v = await getOwnedVideo(user.id, id);
  maybeRewakeQueued("video", v, requestId);
  if (v.kind === "script" && (v.status === "queued" || v.status === "running")) {
    const [kf] = await db
      .select({ id: generations.id, status: generations.status, createdAt: generations.createdAt })
      .from(generations)
      .where(and(keyframesOf(user.id, v.id), eq(generations.status, "queued")))
      .orderBy(asc(generations.createdAt))
      .limit(1);
    if (kf) await maybeRewake(kf, requestId);
  }
  const [out] = await serializeVideos([v], { withQueuePosition: true });
  return json(out);
});

export const DELETE = authed(async ({ user, params, requestId }) => {
  const v = await getOwnedVideo(user.id, uuidParam(params.videoId, "Video"));
  if (v.status === "queued" || v.status === "running") {
    throw new ApiError(409, "VIDEO_ACTIVE", "Still in progress", "This video is still queued or running. Cancel it first.");
  }
  // A story script's scene keyframes go with it (rows, waiting jobs and files); they are never shown on their own.
  const frames = await db.transaction(async (tx) => {
    const rows =
      v.kind === "script"
        ? await tx.select({ id: generations.id, characterId: generations.characterId }).from(generations).where(keyframesOf(user.id, v.id))
        : [];
    if (rows.length) {
      await tx
        .update(jobs)
        .set({ status: "failed", lastError: "video deleted", finishedAt: new Date() })
        .where(and(eq(jobs.status, "waiting"), eq(jobs.type, "generate"), inArray(sql`${jobs.payload}->>'generationId'`, rows.map((r) => r.id))));
      await tx.delete(generations).where(keyframesOf(user.id, v.id));
    }
    await tx.delete(videos).where(eq(videos.id, v.id));
    return rows;
  });
  try {
    await deletePrefix(keys.videoPrefix(user.id, v.characterId, v.id));
    for (const f of frames) await deletePrefix(keys.generationPrefix(user.id, f.characterId, f.id));
  } catch (e) {
    // The laptop sweeper's orphan pass is the backstop for files left here.
    log.error("video_files_delete_failed", { requestId, videoId: v.id, err: String(e) });
  }
  return noContent();
});
