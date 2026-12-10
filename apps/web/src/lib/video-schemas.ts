/**
 * Zod schemas for the video API (V2: image -> video; V3: camera, intensity, end frame), shared by the UI and the
 * API. The enum lists come from the DB schema (one TS source); clipcart_core.video.api holds the same lists
 * (contract-tested).
 */
import { z } from "zod";
import { VIDEO_ASPECTS, VIDEO_CAMERAS, VIDEO_CAMERA_MOTION, VIDEO_INTENSITY, VIDEO_MOTIONS, VIDEO_STATUSES } from "@/db/schema";
import { MAX_SEED, int, listQuerySchema, text } from "@/lib/schemas";

export { VIDEO_ASPECTS, VIDEO_CAMERAS, VIDEO_CAMERA_MOTION, VIDEO_INTENSITY, VIDEO_MOTIONS };

export const VIDEO_DURATIONS = [3, 4, 5] as const;
export const VIDEO_PROMPT_MAX = 500;
/** `motion` stays for V2 readers; V3 forms use `camera` and `intensity`. */
export const DEFAULT_VIDEO = { durationS: 4, motion: "auto", camera: "auto", intensity: VIDEO_INTENSITY.default, aspect: "source" } as const;
/** Pre-filled prompt for a photo source (a generation source uses its own prompt). */
export const DEFAULT_PHOTO_PROMPT = "subtle natural motion";

export type VideoMotion = (typeof VIDEO_MOTIONS)[number];
export type VideoCamera = (typeof VIDEO_CAMERAS)[number];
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
/** A start or end image as the client names it (the same union as `source`). */
export type EndFrameRef = z.output<typeof videoSourceSchema>;

/** Same image? UUIDs compare case-insensitively (Postgres reads an upper-case id as the same row). */
const sameId = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
const sameImage = (a: EndFrameRef, b: EndFrameRef) =>
  a.kind === "generation_image"
    ? b.kind === "generation_image" && sameId(a.imageId, b.imageId)
    : b.kind === "character_photo" && sameId(a.photoId, b.photoId);

export const createVideoSchema = z
  .strictObject({
    source: videoSourceSchema,
    prompt: text(VIDEO_PROMPT_MAX, 1, false),
    durationS: z.literal(VIDEO_DURATIONS, { error: `Must be one of ${VIDEO_DURATIONS.join(", ")}` }).default(DEFAULT_VIDEO.durationS),
    camera: z.enum(VIDEO_CAMERAS, { error: `Must be one of ${VIDEO_CAMERAS.join(", ")}` }).optional(),
    /** The V2 name, still accepted (one of the five legacy cameras). Send `camera` or `motion`, not both. */
    motion: z.enum(VIDEO_MOTIONS, { error: `Must be one of ${VIDEO_MOTIONS.join(", ")}` }).optional(),
    intensity: int(VIDEO_INTENSITY.min, VIDEO_INTENSITY.max).default(VIDEO_INTENSITY.default),
    aspect: z.enum(VIDEO_ASPECTS, { error: `Must be one of ${VIDEO_ASPECTS.join(", ")}` }).default(DEFAULT_VIDEO.aspect),
    seed: int(0, MAX_SEED).nullish(),
    /** Optional end frame: an image or accepted photo of the same character, not the start image. */
    endFrame: videoSourceSchema.nullish(),
  })
  .superRefine((v, ctx) => {
    if (v.camera !== undefined && v.motion !== undefined) {
      ctx.addIssue({ code: "custom", path: ["motion"], message: "Send camera or motion, not both." });
    }
    if (v.endFrame && sameImage(v.endFrame, v.source)) {
      ctx.addIssue({ code: "custom", path: ["endFrame"], message: "Pick a different image for the end frame." });
    }
  })
  .transform(({ motion, camera, endFrame, ...rest }) => ({
    ...rest,
    camera: (camera ?? motion ?? DEFAULT_VIDEO.camera) as VideoCamera,
    endFrame: endFrame ?? null,
  }));
export type CreateVideoInput = z.input<typeof createVideoSchema>;
export type CreateVideoBody = z.output<typeof createVideoSchema>;

/**
 * videos.settings as stored (tolerant read: each field falls back on its own, unknown keys are ignored, never a 500).
 * A V2 row holds {}: camera = motion, intensity 50, no end frame.
 */
const settingsEndSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("generation_image"), imageId: z.uuid(), generationId: z.uuid().optional() }),
  z.object({ kind: z.literal("character_photo"), photoId: z.uuid() }),
]);
export type StoredEndFrame = z.output<typeof settingsEndSchema>;

export function readVideoSettings(settings: unknown, motion: VideoMotion): { camera: VideoCamera; intensity: number; end: StoredEndFrame | null } {
  const s = settings && typeof settings === "object" && !Array.isArray(settings) ? (settings as Record<string, unknown>) : {};
  const camera = z.enum(VIDEO_CAMERAS).safeParse(s.camera);
  const intensity = int(VIDEO_INTENSITY.min, VIDEO_INTENSITY.max).safeParse(s.intensity);
  const end = settingsEndSchema.safeParse(s.end);
  return {
    camera: camera.success ? camera.data : (VIDEO_CAMERAS as readonly string[]).includes(motion) ? motion : "auto",
    intensity: intensity.success ? intensity.data : VIDEO_INTENSITY.default,
    end: end.success ? end.data : null,
  };
}

export const listVideosQuerySchema = listQuerySchema.extend({
  characterId: z.uuid().optional(),
  status: z.enum(VIDEO_STATUSES).optional(),
});
