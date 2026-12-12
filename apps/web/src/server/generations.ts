import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { characters, generationImages, generations, jobs } from "@/db/schema";
import { IDENTITY_THRESHOLD, type Generation, type GenerationStage } from "@/lib/api-types";
import { db } from "./db";
import { notFound } from "./http";
import { shareUrlOf } from "./share-url";
import { presignGet } from "./storage";

type GenRow = typeof generations.$inferSelect;
type ImgRow = typeof generationImages.$inferSelect;

const RETRYABLE = new Set(["GPU_OUT_OF_MEMORY", "TIMEOUT", "WORKER_CRASHED", "STORAGE_ERROR"]);
const STAGES: GenerationStage[] = ["queued", "starting_gpu", "loading_model", "generating", "scoring", "uploading", "done"];

export async function getOwnedGeneration(userId: string, id: string): Promise<GenRow> {
  const [row] = await db
    .select()
    .from(generations)
    .where(and(eq(generations.id, id), eq(generations.userId, userId)));
  if (!row) throw notFound("Generation");
  return row;
}

/** 1 = next to run. Counts waiting generate jobs created before this generation. */
async function queuePosition(g: GenRow): Promise<number | null> {
  if (g.status !== "queued") return null;
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(eq(jobs.type, "generate"), eq(jobs.status, "waiting"), lt(jobs.createdAt, g.createdAt)));
  return n + 1;
}

async function serializeImage(i: ImgRow): Promise<Generation["images"][number]> {
  const [url, thumbnailUrl] = await Promise.all([presignGet(i.storageKey), presignGet(i.thumbKey)]);
  return {
    id: i.id,
    position: i.position,
    seed: i.seed,
    url,
    thumbnailUrl,
    width: i.width,
    height: i.height,
    faceDetected: i.faceDetected,
    scores: {
      arcface: i.arcfaceScore,
      facenet: i.facenetScore,
      identityPass: i.arcfaceScore == null ? null : i.arcfaceScore >= IDENTITY_THRESHOLD,
      clip: i.clipScore,
    },
  };
}

export async function serializeGenerations(
  rows: GenRow[],
  opts: { withQueuePosition?: boolean } = {},
): Promise<Generation[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [imgs, chars] = await Promise.all([
    db
      .select()
      .from(generationImages)
      .where(inArray(generationImages.generationId, ids))
      .orderBy(asc(generationImages.position)),
    db
      .select({ id: characters.id, name: characters.name })
      .from(characters)
      .where(
        inArray(
          characters.id,
          [...new Set(rows.flatMap((r) => (r.characterId ? [r.characterId] : [])))],
        ),
      ),
  ]);
  const nameById = new Map(chars.map((c) => [c.id, c.name]));

  return Promise.all(
    rows.map(async (g) => {
      const images = await Promise.all(imgs.filter((i) => i.generationId === g.id).map(serializeImage));
      const totalMs = g.completedAt ? g.completedAt.getTime() - g.createdAt.getTime() : null;
      const stage = (STAGES as string[]).includes(g.stage) ? (g.stage as GenerationStage) : "queued";
      return {
        id: g.id,
        characterId: g.characterId,
        characterName: g.characterId ? nameById.get(g.characterId) : undefined,
        loraId: g.loraId,
        baseModel: "sdxl",
        faceMethod: g.faceMethod,
        prompt: g.prompt,
        negativePrompt: g.negativePrompt,
        numImages: g.numImages,
        seed: g.seed,
        settings: g.settings,
        status: g.status,
        stage,
        progress: g.progress,
        queuePosition: opts.withQueuePosition ? await queuePosition(g) : null,
        pack: g.packId ? { id: g.packId, name: g.packName ?? "Pack" } : null,
        images,
        timings: {
          queueMs: g.queueMs ?? (g.startedAt ? g.startedAt.getTime() - g.createdAt.getTime() : null),
          coldStartMs: g.coldStartMs,
          runMs: g.runMs,
          totalMs,
        },
        gpuType: g.gpuType,
        costUsd: g.costUsd,
        error:
          g.status === "failed" || g.errorCode
            ? {
                code: g.errorCode ?? "INTERNAL",
                message: g.errorMessage ?? "The generation failed.",
                // A succeeded generation with an error is a finished partial: nothing will retry it.
                retryable: g.status !== "succeeded" && RETRYABLE.has(g.errorCode ?? ""),
              }
            : null,
        createdAt: g.createdAt.toISOString(),
        startedAt: g.startedAt?.toISOString() ?? null,
        completedAt: g.completedAt?.toISOString() ?? null,
        shareUrl: shareUrlOf(g.shareToken),
      } satisfies Generation;
    }),
  );
}
