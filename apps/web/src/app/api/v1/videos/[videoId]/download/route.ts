import { ApiError, authed, uuidParam } from "@/server/http";
import { presignDownload } from "@/server/storage";
import { getOwnedVideo } from "@/server/videos";

/**
 * Download the mp4: a 302 to a short-lived presigned URL with Content-Disposition: attachment. Because this
 * same-origin route redirects, the browser saves the file even though the bucket is on another origin.
 */
export const GET = authed(async ({ user, params }) => {
  const v = await getOwnedVideo(user.id, uuidParam(params.videoId, "Video"));
  if (v.status !== "succeeded" || !v.storageKey) {
    throw new ApiError(409, "VIDEO_NOT_READY", "Video not ready", "This video is not finished yet.");
  }
  const url = await presignDownload(v.storageKey, `clipcart-${v.id.slice(0, 8)}.mp4`);
  return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store" } });
});
