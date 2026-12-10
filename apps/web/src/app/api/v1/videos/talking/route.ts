import { createTalkingSchema, estimateSpeechSeconds } from "@/lib/talking-schemas";
import { env } from "@/server/env";
import { ApiError, authed, readJson } from "@/server/http";
import { queueVideo } from "@/server/queue-video";
import { resolveSource } from "@/server/videos";

/**
 * Queue a talking video (V4): one of the user's generated images or accepted photos speaks a script. Checks, in
 * order: signed in, kill switches (GENERATION_ENABLED, VIDEO_ENABLED, TALKING_ENABLED; unset = off), body (the
 * script rules, English only for now), then the shared video steps in server/queue-video.ts: idempotency replay
 * (one key space with animate: a replay returns the original video, whatever its kind), source owned (404) and
 * ready (409), lazy expiry, and the caps animate and talking share. Inserts the video (kind talking, the script in
 * `prompt`, motion 'auto', duration = the speech estimate until the worker records the real length) and its
 * generate_talking job.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  if (!e.VIDEO_ENABLED) {
    throw new ApiError(503, "VIDEO_DISABLED", "Videos are switched off", "Making videos is turned off right now. Try again later.");
  }
  if (!e.TALKING_ENABLED) {
    throw new ApiError(503, "TALKING_DISABLED", "Talking videos are switched off", "Making talking videos is turned off right now. Try again later.");
  }
  const body = await readJson(req, createTalkingSchema);
  return queueVideo({
    userId: user.id,
    requestId,
    req,
    jobType: "generate_talking",
    prepare: async () => ({
      source: await resolveSource(user.id, body.source),
      values: {
        kind: "talking",
        prompt: body.script,
        durationS: estimateSpeechSeconds(body.script),
        motion: "auto",
        aspect: body.aspect,
        voice: body.voice,
        seed: body.seed,
      },
    }),
  });
});
