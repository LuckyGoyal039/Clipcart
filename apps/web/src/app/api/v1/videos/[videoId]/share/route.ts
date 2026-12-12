import { authed, json, noContent, uuidParam } from "@/server/http";
import { shareVideo, unshareVideo } from "@/server/share";

/** Make (or read back) the public link of a finished video. Idempotent: the same link while it stays shared. */
export const POST = authed(async ({ user, params }) => {
  return json(await shareVideo(user.id, uuidParam(params.videoId, "Video")));
});

/** Stop sharing: the link 404s from now on. Idempotent (204 when it was not shared). */
export const DELETE = authed(async ({ user, params }) => {
  await unshareVideo(user.id, uuidParam(params.videoId, "Video"));
  return noContent();
});
