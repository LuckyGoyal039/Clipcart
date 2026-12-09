/**
 * Videos (V2: image -> video): ownership lookups, source resolution and the API serializer.
 * Ownership rule: another user's video, image or photo is 404, never 403 (existence is not leaked).
 */
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { characterPhotos, characters, generationImages, generations, jobs, VIDEO_JOB_TYPES, videos } from "@/db/schema";
import type { CreateVideoBody } from "@/lib/video-schemas";
import { VIDEO_STAGES, type Video, type VideoStage } from "@/lib/video-types";
import { voiceLabel, type VoiceId } from "@/lib/voices";
import { db } from "./db";
import { ApiError, notFound } from "./http";
import { presignGet } from "./storage";

export type VideoRow = typeof videos.$inferSelect;
type VideoSource = CreateVideoBody["source"];

/** Error codes a later attempt (or a new try) may fix. */
const RETRYABLE = new Set(["GPU_OUT_OF_MEMORY", "TIMEOUT", "WORKER_CRASHED", "STORAGE_ERROR", "ENGINE_UNAVAILABLE"]);

export async function getOwnedVideo(userId: string, id: string): Promise<VideoRow> {
  const [row] = await db
    .select()
    .from(videos)
    .where(and(eq(videos.id, id), eq(videos.userId, userId)));
  if (!row) throw notFound("Video");
  return row;
}

export type ResolvedSource = {
  kind: VideoSource["kind"];
  characterId: string;
  generationId: string | null;
  imageId: string | null;
  photoId: string | null;
  storageKey: string;
};

/** The source image or photo, owned by `userId` (404 otherwise). A photo must have passed the face check (409). */
export async function resolveSource(userId: string, source: VideoSource): Promise<ResolvedSource> {
  if (source.kind === "generation_image") {
    const [row] = await db
      .select({
        imageId: generationImages.id,
        storageKey: generationImages.storageKey,
        generationId: generations.id,
        characterId: generations.characterId,
      })
      .from(generationImages)
      .innerJoin(generations, eq(generations.id, generationImages.generationId))
      .where(and(eq(generationImages.id, source.imageId), eq(generations.userId, userId)));
    if (!row) throw notFound("Image");
    return { kind: source.kind, characterId: row.characterId, generationId: row.generationId, imageId: row.imageId, photoId: null, storageKey: row.storageKey };
  }
  const [row] = await db
    .select({
      photoId: characterPhotos.id,
      storageKey: characterPhotos.storageKey,
      status: characterPhotos.status,
      characterId: characterPhotos.characterId,
    })
    .from(characterPhotos)
    .innerJoin(characters, eq(characters.id, characterPhotos.characterId))
    .where(and(eq(characterPhotos.id, source.photoId), eq(characters.userId, userId)));
  if (!row) throw notFound("Photo");
  if (row.status !== "accepted") {
    throw new ApiError(409, "SOURCE_NOT_READY", "Photo not ready", "Only photos that passed the face check can be animated.");
  }
  return { kind: source.kind, characterId: row.characterId, generationId: null, imageId: null, photoId: row.photoId, storageKey: row.storageKey };
}

/** 1 = next to run. Counts waiting video jobs (both kinds share one worker queue) created before this video. */
async function queuePosition(v: VideoRow): Promise<number | null> {
  if (v.status !== "queued") return null;
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(inArray(sql<string>`${jobs.type}`, [...VIDEO_JOB_TYPES]), eq(jobs.status, "waiting"), lt(jobs.createdAt, v.createdAt)));
  return n + 1;
}

export async function serializeVideos(rows: VideoRow[], opts: { withQueuePosition?: boolean } = {}): Promise<Video[]> {
  if (rows.length === 0) return [];
  const imageIds = [...new Set(rows.map((r) => r.sourceImageId).filter((x): x is string => !!x))];
  const photoIds = [...new Set(rows.map((r) => r.sourcePhotoId).filter((x): x is string => !!x))];
  const [imgs, photos, chars] = await Promise.all([
    imageIds.length
      ? db.select({ id: generationImages.id, thumbKey: generationImages.thumbKey }).from(generationImages).where(inArray(generationImages.id, imageIds))
      : Promise.resolve([]),
    photoIds.length
      ? db
          .select({ id: characterPhotos.id, storageKey: characterPhotos.storageKey, analysis: characterPhotos.analysis })
          .from(characterPhotos)
          .where(inArray(characterPhotos.id, photoIds))
      : Promise.resolve([]),
    db
      .select({ id: characters.id, name: characters.name })
      .from(characters)
      .where(inArray(characters.id, [...new Set(rows.map((r) => r.characterId))])),
  ]);
  const imgThumb = new Map(imgs.map((i) => [i.id, i.thumbKey]));
  const photoThumb = new Map(photos.map((p) => [p.id, p.analysis?.thumbKey ?? p.storageKey]));
  const nameById = new Map(chars.map((c) => [c.id, c.name]));

  return Promise.all(
    rows.map(async (v) => {
      const sourceKey = v.sourceImageId ? imgThumb.get(v.sourceImageId) : v.sourcePhotoId ? photoThumb.get(v.sourcePhotoId) : undefined;
      const done = v.status === "succeeded" && v.storageKey && v.posterKey && v.thumbKey;
      const [url, posterUrl, thumbnailUrl, sourceThumb] = await Promise.all([
        done ? presignGet(v.storageKey!) : null,
        done ? presignGet(v.posterKey!) : null,
        done ? presignGet(v.thumbKey!) : null,
        sourceKey ? presignGet(sourceKey) : null,
      ]);
      const stage = (VIDEO_STAGES as readonly string[]).includes(v.stage) ? (v.stage as VideoStage) : "queued";
      return {
        id: v.id,
        characterId: v.characterId,
        characterName: nameById.get(v.characterId),
        source: {
          kind: v.sourceKind,
          generationId: v.sourceGenerationId,
          imageId: v.sourceImageId,
          photoId: v.sourcePhotoId,
          thumbnailUrl: sourceThumb,
        },
        kind: v.kind,
        prompt: v.prompt,
        durationS: v.durationS,
        motion: v.motion,
        aspect: v.aspect,
        seed: v.seed,
        status: v.status,
        stage,
        progress: v.progress,
        queuePosition: opts.withQueuePosition ? await queuePosition(v) : null,
        video:
          done && url && posterUrl && thumbnailUrl
            ? {
                url,
                posterUrl,
                thumbnailUrl,
                width: v.width,
                height: v.height,
                fps: v.fps,
                durationMs: v.durationMs,
                sizeBytes: v.sizeBytes,
                contentType: "video/mp4" as const,
              }
            : null,
        engine: v.engine,
        talking:
          v.kind === "talking"
            ? {
                voice: v.voice as VoiceId,
                voiceLabel: voiceLabel(v.voice ?? ""),
                audioDurationMs: v.audioDurationMs,
                ttsEngine: v.ttsEngine,
              }
            : null,
        timings: {
          queueMs: v.queueMs ?? (v.startedAt ? v.startedAt.getTime() - v.createdAt.getTime() : null),
          runMs: v.runMs,
          totalMs: v.completedAt ? v.completedAt.getTime() - v.createdAt.getTime() : null,
        },
        gpuType: v.gpuType,
        error:
          v.status === "failed"
            ? {
                code: v.errorCode ?? "INTERNAL",
                message: v.errorMessage ?? "The video failed.",
                retryable: RETRYABLE.has(v.errorCode ?? ""),
              }
            : null,
        createdAt: v.createdAt.toISOString(),
        startedAt: v.startedAt?.toISOString() ?? null,
        completedAt: v.completedAt?.toISOString() ?? null,
      } satisfies Video;
    }),
  );
}
