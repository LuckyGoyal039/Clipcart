import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { generations, jobs } from "@/db/schema";
import { LIMITS } from "@/lib/schemas";
import {
  SCRIPT_KEYFRAME_PACK,
  createScriptSchema,
  keyframePromptOf,
  parseScript,
  planScript,
  scriptKey,
  scriptMaxS,
  type ScriptAspect,
  type ScriptCastMember,
  type ScriptImageRef,
  type ScriptSettings,
} from "@/lib/script-schemas";
import { STORY_CLIP_S } from "@/lib/story-schemas";
import { LAYOUT_PRESETS } from "@/lib/ui-config/composer-fields";
import { PACK_NEGATIVE_PROMPT } from "@/lib/ui-config/photo-packs";
import { unsupportedSettings } from "@/lib/video-capabilities";
import { NARRATOR_VOICE } from "@/lib/voices";
import { env } from "@/server/env";
import { MAX_ACTIVE_SCRIPTS, activeScripts } from "@/server/guards";
import { ApiError, authed, readJson } from "@/server/http";
import { newSeed, queueVideo, scriptReserveUsd } from "@/server/queue-video";
import { getVideoCapabilities } from "@/server/video-capabilities";
import { resolveCastImages } from "@/server/videos";
import { scheduleWake } from "@/server/wake";

/** A failed script re-renders only the scenes it has not stored yet (parts resume), so its job keeps the column's 3 tries. */
const SCRIPT_MAX_ATTEMPTS = 3;
/** Seconds between the keyframe jobs' run_after (as the storyboard's 20 s, a little tighter: at most 36 setups). */
const KEYFRAME_STAGGER_S = 15;
/** Seeds stay below 2^52 (exact in JS, as everywhere else). */
const SEED_SPAN = 2 ** 52;

const SIZE: Record<ScriptAspect, { w: number; h: number }> = {
  landscape: LAYOUT_PRESETS.find((p) => p.label === "Wide") ?? { w: 1216, h: 768 },
  portrait: LAYOUT_PRESETS.find((p) => p.label === "Tall") ?? { w: 768, h: 1216 },
  square: LAYOUT_PRESETS.find((p) => p.label === "Square") ?? { w: 1024, h: 1024 },
};

const invalid = (errors: { path: string; message: string }[]) => {
  const n = errors.length;
  return new ApiError(422, "VALIDATION_FAILED", "Request validation failed", `${n} field${n === 1 ? " is" : "s are"} invalid.`, { errors });
};

/**
 * Queue a video from a story (kind script): the story text (names, descriptions, dialogue, action lines), a picture and
 * a voice per on-screen character, an optional narrator, a frame shape, a look and a video model (ltx_2b, or ltx_13b or
 * ltx_2_5 where the video engine is ltx_modal, else 422 at model). Checks, in order: signed in, kill
 * switches (GENERATION_ENABLED, VIDEO_ENABLED), body, then: the story parsed again here (a problem is 422 at `story`
 * with its line), the cast rows name exactly the story's on-screen characters (422 at cast), every one has a picture
 * (422 at cast.<i>.image: "Make or pick a picture for ANNA first."), the live engines take the frame shape (422 at
 * aspect); then the shared video steps in server/queue-video.ts: idempotency replay, each picture owned (404) and ready
 * (422), lazy expiry, inside the per-user lock the active and daily video caps, one story script at a time (429
 * USER_QUEUE_LIMIT), the cloud gate with scriptReserveUsd. One transaction inserts a keyframe generation and its
 * `generate` job per camera setup (pack_id = the video's id, pack_name video:scenes, run_after staggered), the video
 * (no character; its source is setup 1's keyframe) and its generate_story job. Then the image and media pools are woken.
 * The plan is the server's own (lib/script-plan.ts): never a client's. A story longer than the model's longest video (12
 * minutes, 1 minute on ltx_13b and ltx_2_5) is cut, no warning.
 */
export const POST = authed(async ({ req, user, requestId }) => {
  const e = env();
  if (!e.GENERATION_ENABLED) {
    throw new ApiError(503, "GENERATION_DISABLED", "Generation is switched off", "Image generation is turned off right now. Try again later.");
  }
  if (!e.VIDEO_ENABLED) {
    throw new ApiError(503, "VIDEO_DISABLED", "Videos are switched off", "Making videos is turned off right now. Try again later.");
  }
  const body = await readJson(req, createScriptSchema);
  if (body.model !== "ltx_2b" && e.CLIPCART_VIDEO_ENGINE !== "ltx_modal") {
    const name = body.model === "ltx_13b" ? "LTX 13B" : "LTX 2.5";
    throw invalid([{ path: "model", message: `${name} is not switched on yet. Pick LTX 2B.` }]);
  }

  const parsed = parseScript(body.story);
  if (parsed.problems.length) {
    throw invalid(parsed.problems.map((p) => ({ path: "story", message: p.line > 0 ? `Line ${p.line}: ${p.message}` : p.message })));
  }
  const onScreen = parsed.characters.filter((c) => c.index !== null).sort((a, b) => a.index! - b.index!);
  const rows = new Map(body.cast.map((c, i) => [scriptKey(c.key), { ...c, i }]));
  const castErrors: { path: string; message: string }[] = [];
  body.cast.forEach((c, i) => {
    if (!onScreen.some((o) => o.key === scriptKey(c.key))) castErrors.push({ path: `cast.${i}.key`, message: "This character is not in the story." });
    else if (rows.get(scriptKey(c.key))!.i !== i) castErrors.push({ path: `cast.${i}.key`, message: "Each character once." });
  });
  for (const o of onScreen) if (!rows.has(o.key)) castErrors.push({ path: "cast", message: `Add ${o.name} to the cast.` });
  if (castErrors.length) throw invalid(castErrors);
  const noImage = onScreen.flatMap((o) => {
    const r = rows.get(o.key)!;
    return r.image ? [] : [{ path: `cast.${r.i}.image`, message: `Make or pick a picture for ${o.name} first.` }];
  });
  if (noImage.length) throw invalid(noImage);

  const plan = planScript(parsed, { narrator: body.narrator !== null, maxS: scriptMaxS(body.model) });
  const narrator = body.narrator ?? (plan.narrator ? { voice: NARRATOR_VOICE } : null);
  const cast: ScriptCastMember[] = onScreen.map((o) => {
    const r = rows.get(o.key)!;
    return { name: o.name, description: r.description, gender: r.gender, voice: r.voice, image: r.image as ScriptImageRef };
  });

  const videoId = randomUUID();
  const keyframeIds = plan.setups.map(() => randomUUID());
  const base = body.seed ?? newSeed();
  const settings: ScriptSettings = {
    v: 1,
    aspect: body.aspect,
    style: body.style,
    places: plan.places,
    narrator,
    cast,
    setups: plan.setups.map((s, i) => ({ generationId: keyframeIds[i], shot: s.shot, place: s.place, cast: s.cast })),
    plannedCut: plan.plannedCut,
    model: body.model,
  };

  const res = await queueVideo({
    userId: user.id,
    requestId,
    req,
    jobType: "generate_story",
    reserveUsd: scriptReserveUsd(plan.scenes.length, plan.setups.length, body.model),
    maxAttempts: SCRIPT_MAX_ATTEMPTS,
    prepare: async () => {
      const caps = await getVideoCapabilities();
      const aspect = unsupportedSettings({ camera: "auto", endFrame: null, durationS: STORY_CLIP_S, aspect: body.aspect }, caps).filter(
        (u) => u.path === "aspect",
      );
      if (aspect.length) throw invalid(aspect);
      await resolveCastImages(user.id, cast);
      return {
        source: { kind: "generation_image", characterId: null, generationId: keyframeIds[0], imageId: null, photoId: null, storageKey: null },
        values: {
          id: videoId,
          kind: "script",
          prompt: parsed.text,
          durationS: plan.durationS,
          motion: "auto",
          aspect: body.aspect,
          voice: narrator?.voice ?? null,
          settings: { v: 1, camera: "auto", script: settings },
          scenes: plan.scenes,
          seed: body.seed,
        },
      };
    },
    checks: async (tx) => {
      if ((await activeScripts(tx, user.id)) >= MAX_ACTIVE_SCRIPTS) {
        throw new ApiError(
          429,
          "USER_QUEUE_LIMIT",
          "A story video is already in progress",
          `You can make ${MAX_ACTIVE_SCRIPTS} story video at a time. Wait for it to finish.`,
          {},
          { "Retry-After": "60" },
        );
      }
    },
    beforeInsert: async (tx) => {
      const size = SIZE[body.aspect];
      const n = plan.setups.length;
      // One picture per camera setup. A single of a character with a photo copies the face from their character
      // (InstantID); a single of an AI portrait or a picked image uses that image as the face reference
      // (settings.referenceImageId); a wide shot is plain text-to-image with everyone described.
      await tx.insert(generations).values(
        plan.setups.map((s, i) => {
          const single = s.shot === "single" ? cast[s.cast[0]] : undefined;
          const ref = single?.image;
          return {
            id: keyframeIds[i],
            userId: user.id,
            characterId: ref?.kind === "character_photo" ? ref.characterId : null,
            baseModel: "sdxl",
            faceMethod: ref ? ("instantid" as const) : ("prompt_only" as const),
            prompt: keyframePromptOf(s, cast, plan.places, body.style),
            negativePrompt: PACK_NEGATIVE_PROMPT,
            numImages: 1,
            // One seed per place: the setups of one place come out with closer light and background.
            seed: (base + s.place * 7919) % SEED_SPAN,
            settings: {
              steps: LIMITS.steps.default,
              guidanceScale: LIMITS.guidanceScale.default,
              width: size.w,
              height: size.h,
              identityStrength: LIMITS.identityStrength.default,
              loraStrength: LIMITS.loraStrength.default,
              ...(ref?.kind === "generation_image" ? { referenceImageId: ref.imageId } : {}),
            },
            status: "queued" as const,
            stage: "queued",
            progress: 0,
            packId: videoId,
            packName: SCRIPT_KEYFRAME_PACK,
            // Setup 1 the oldest: the oldest queued keyframe is the next one the video needs (GET /videos/{id} re-wakes it).
            createdAt: sql`now() - make_interval(secs => ${(n - i) / 1000})`,
          };
        }),
      );
      await tx.insert(jobs).values(
        keyframeIds.map((generationId, i) => ({
          type: "generate" as const,
          status: "waiting" as const,
          payload: { generationId },
          requestId,
          ...(i > 0 ? { runAfter: sql`now() + make_interval(secs => ${i * KEYFRAME_STAGGER_S})` } : {}),
        })),
      );
    },
  });
  // A new video (not a replay): wake the image pool for the keyframes too (the video's own wake covers the media pool).
  if (res.status === 202) scheduleWake(keyframeIds[0], requestId);
  return res;
});
