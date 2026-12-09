import { eq } from "drizzle-orm";
import { videos } from "@/db/schema";
import { db } from "@/server/db";
import { expireOverdueVideosForUser } from "@/server/housekeeping";
import { ApiError, authed, json, noContent, uuidParam } from "@/server/http";
import { log } from "@/server/log";
import { deletePrefix, keys } from "@/server/storage";
import { getOwnedVideo, serializeVideos } from "@/server/videos";
import { maybeRewakeQueued } from "@/server/wake";

/** Live progress endpoint: the UI polls this every 2 s (4 s after 30 s). Never cached. */
export const GET = authed(async ({ user, params, requestId }) => {
  const id = uuidParam(params.videoId, "Video");
  await expireOverdueVideosForUser(user.id, requestId);
  const v = await getOwnedVideo(user.id, id);
  maybeRewakeQueued("video", v, requestId);
  const [out] = await serializeVideos([v], { withQueuePosition: true });
  return json(out);
});

export const DELETE = authed(async ({ user, params, requestId }) => {
  const v = await getOwnedVideo(user.id, uuidParam(params.videoId, "Video"));
  if (v.status === "queued" || v.status === "running") {
    throw new ApiError(409, "VIDEO_ACTIVE", "Still in progress", "This video is still queued or running. Cancel it first.");
  }
  await db.delete(videos).where(eq(videos.id, v.id));
  try {
    await deletePrefix(keys.videoPrefix(user.id, v.characterId, v.id));
  } catch (e) {
    // The laptop sweeper's orphan pass is the backstop for files left here.
    log.error("video_files_delete_failed", { requestId, videoId: v.id, err: String(e) });
  }
  return noContent();
});
