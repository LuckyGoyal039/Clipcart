/**
 * Zod schemas for the video API (V2: image -> video), shared by the UI and the API. The enum lists come from
 * the DB schema (one TS source); clipcart_core.video.api holds the same lists (contract-tested).
 */
import { z } from "zod";
import { VIDEO_ASPECTS, VIDEO_MOTIONS, VIDEO_STATUSES } from "@/db/schema";
import { MAX_SEED, int, listQuerySchema, text } from "@/lib/schemas";

export { VIDEO_ASPECTS, VIDEO_MOTIONS };

export const VIDEO_DURATIONS = [3, 4, 5] as const;
export const VIDEO_PROMPT_MAX = 500;
export const DEFAULT_VIDEO = { durationS: 4, motion: "auto", aspect: "source" } as const;
/** Pre-filled prompt for a photo source (a generation source uses its own prompt). */
export const DEFAULT_PHOTO_PROMPT = "subtle natural motion";

export type VideoMotion = (typeof VIDEO_MOTIONS)[number];
export type VideoAspect = (typeof VIDEO_ASPECTS)[number];
export type VideoDuration = (typeof VIDEO_DURATIONS)[number];

export const videoSourceSchema = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({ kind: z.literal("generation_image"), imageId: z.uuid({ error: "Must be a UUID" }) }),
    z.strictObject({ kind: z.literal("character_photo"), photoId: z.uuid({ error: "Must be a UUID" }) }),
  ],
  { error: "Must be {kind: generation_image, imageId} or {kind: character_photo, photoId}" },
);

export const createVideoSchema = z.strictObject({
  source: videoSourceSchema,
  prompt: text(VIDEO_PROMPT_MAX, 1, false),
  durationS: z.literal(VIDEO_DURATIONS, { error: `Must be one of ${VIDEO_DURATIONS.join(", ")}` }).default(DEFAULT_VIDEO.durationS),
  motion: z.enum(VIDEO_MOTIONS, { error: `Must be one of ${VIDEO_MOTIONS.join(", ")}` }).default(DEFAULT_VIDEO.motion),
  aspect: z.enum(VIDEO_ASPECTS, { error: `Must be one of ${VIDEO_ASPECTS.join(", ")}` }).default(DEFAULT_VIDEO.aspect),
  seed: int(0, MAX_SEED).nullish(),
});
export type CreateVideoInput = z.input<typeof createVideoSchema>;
export type CreateVideoBody = z.output<typeof createVideoSchema>;

export const listVideosQuerySchema = listQuerySchema.extend({
  characterId: z.uuid().optional(),
  status: z.enum(VIDEO_STATUSES).optional(),
});
