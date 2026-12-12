import { VIDEO_CAMERA_MOTION } from "@/lib/video-schemas";
import { STORY_CLIP_S, createStorySchema, storyDurationS } from "@/lib/story-schemas";
import { unsupportedSettings } from "@/lib/video-capabilities";
import { env } from "@/server/env";
import { ApiError, authed, readJson } from "@/server/http";
import { queueVideo, storyReserveUsd } from "@/server/queue-video";
import { getVideoCapabilities } from "@/server/video-capabilities";
import { resolveSceneImages } from "@/server/videos";

/**
 * Queue a story: 2-6 of the user's images (each made with a character), each with a motion line and a camera,
 * rendered one by one and joined with short crossfades, with an optional voiceover. Checks, in order: signed in,
 * kill switches (GENERATION_ENABLED, VIDEO_ENABLED; a voiceover needs no other switch), body, then the shared video
 * steps in server/queue-video.ts: idempotency replay, this route's checks (each scene's camera against the live
 * engines, 422 at scenes.<i>.camera; each image owned 404 and made with a character 422), lazy expiry, and the caps
 * (a story counts as one video). The budget reserve is one video reserve per scene, plus the talking reserve with a
 * voiceover. Inserts the video (kind story, scene 1 as the source, the voiceover in `prompt`, '' without one, the
 * scene list in `scenes`) and its generate_story job.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  if (!e.VIDEO_ENABLED) {
    throw new ApiError(503, "VIDEO_DISABLED", "Videos are switched off", "Making videos is turned off right now. Try again later.");
  }
  const body = await readJson(req, createStorySchema);
  return queueVideo({
    userId: user.id,
    requestId,
    req,
    jobType: "generate_story",
    reserveUsd: storyReserveUsd(body.scenes.length, body.script !== ""),
    prepare: async () => {
      const caps = await getVideoCapabilities();
      const check = (camera: (typeof body.scenes)[number]["camera"]) =>
        unsupportedSettings({ camera, endFrame: null, durationS: STORY_CLIP_S, aspect: body.aspect }, caps);
      const unsupported = [
        ...body.scenes.flatMap((s, i) => check(s.camera).filter((u) => u.path === "camera").map((u) => ({ ...u, path: `scenes.${i}.camera` }))),
        ...check("auto").filter((u) => u.path === "aspect"),
      ];
      if (unsupported.length) {
        const n = unsupported.length;
        throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", `${n} field${n === 1 ? " is" : "s are"} invalid.`, {
          errors: unsupported,
        });
      }
      const images = await resolveSceneImages(user.id, body.scenes.map((s) => s.imageId));
      return {
        source: images[0],
        values: {
          kind: "story",
          prompt: body.script,
          durationS: storyDurationS(body.scenes.length),
          motion: VIDEO_CAMERA_MOTION[body.scenes[0].camera],
          settings: { v: 1, camera: body.scenes[0].camera },
          aspect: body.aspect,
          voice: body.voice,
          scenes: body.scenes.map((s, i) => ({ generationId: images[i].generationId!, imageId: images[i].imageId!, motion: s.motion, camera: s.camera })),
          seed: body.seed,
        },
      };
    },
  });
});
