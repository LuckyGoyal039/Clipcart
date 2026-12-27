/**
 * Videos (V2: image -> video): ownership lookups, source resolution and the API serializer.
 * Ownership rule: another user's video, image or photo is 404, never 403 (existence is not leaked).
 */
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { characterPhotos, characters, generationImages, generations, jobs, VIDEO_JOB_TYPES, videos, type StorySceneJson } from "@/db/schema";
import { VIDEO_CAMERAS, readVideoSettings, type CreateVideoBody, type StoredEndFrame, type VideoCamera } from "@/lib/video-schemas";
import { STORY_JOINS } from "@/lib/story-schemas";
import {
  SCRIPT_KEYFRAME_PACK,
  scriptPromptPreview,
  type ScriptCoherency,
  type ScriptImageRef,
  type ScriptScene,
  type ScriptSettings,
} from "@/lib/script-schemas";
import {
  VIDEO_STAGES,
  type StoryCoherency,
  type StoryCoherencyScene,
  type Video,
  type VideoEndFrame,
  type VideoScript,
  type VideoStage,
  type VideoStory,
} from "@/lib/video-types";
import { VOICE_IDS, voiceLabel, type VoiceId } from "@/lib/voices";
import { db } from "./db";
import { ApiError, notFound } from "./http";
import { shareUrlOf } from "./share-url";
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

/** A video's source as stored. characterId and storageKey are null only for a story script (its first keyframe). */
export type ResolvedSource = {
  kind: VideoSource["kind"];
  characterId: string | null;
  generationId: string | null;
  imageId: string | null;
  photoId: string | null;
  storageKey: string | null;
};

/**
 * The source (or end frame) image or photo, owned by `userId` (404 otherwise, whether it belongs to someone else or
 * does not exist). A photo must have passed the face check (409).
 */
export async function resolveSource(userId: string, source: VideoSource, role: "start" | "end" = "start"): Promise<ResolvedSource> {
  const end = role === "end";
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
    if (!row) throw notFound(end ? "End frame image" : "Image");
    // A video belongs to a character (its key and job live under it): an image made without one cannot be animated.
    if (!row.characterId) {
      throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", "1 field is invalid.", {
        errors: [{ path: end ? "endFrame" : "source", message: "This image was made without a character. Videos need an image of a character." }],
      });
    }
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
  if (!row) throw notFound(end ? "End frame photo" : "Photo");
  if (row.status !== "accepted") {
    throw new ApiError(
      409,
      "SOURCE_NOT_READY",
      "Photo not ready",
      end ? "Only photos that passed the face check can be used as the end frame." : "Only photos that passed the face check can be animated.",
    );
  }
  return { kind: source.kind, characterId: row.characterId, generationId: null, imageId: null, photoId: row.photoId, storageKey: row.storageKey };
}

/**
 * Story mode: each scene's image, owned by `userId` (404 otherwise) and made with a character (422 at
 * scenes.<i>.imageId). Returns them in scene order; scene 1 is the video's source.
 */
export async function resolveSceneImages(userId: string, imageIds: string[]): Promise<ResolvedSource[]> {
  const ids = [...new Set(imageIds.map((id) => id.toLowerCase()))];
  const rows = await db
    .select({
      imageId: generationImages.id,
      storageKey: generationImages.storageKey,
      generationId: generations.id,
      characterId: generations.characterId,
    })
    .from(generationImages)
    .innerJoin(generations, eq(generations.id, generationImages.generationId))
    .where(and(inArray(generationImages.id, ids), eq(generations.userId, userId)));
  const byId = new Map(rows.map((r) => [r.imageId.toLowerCase(), r]));
  const out: ResolvedSource[] = [];
  const noCharacter: { path: string; message: string }[] = [];
  for (const [i, id] of imageIds.entries()) {
    const row = byId.get(id.toLowerCase());
    if (!row) throw notFound("Image");
    if (!row.characterId) {
      noCharacter.push({ path: `scenes.${i}.imageId`, message: "This image was made without a character. Stories need images of a character." });
      continue;
    }
    out.push({ kind: "generation_image", characterId: row.characterId, generationId: row.generationId, imageId: row.imageId, photoId: null, storageKey: row.storageKey });
  }
  if (noCharacter.length) {
    const n = noCharacter.length;
    throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", `${n} field${n === 1 ? " is" : "s are"} invalid.`, { errors: noCharacter });
  }
  return out;
}

/**
 * Story scripts: each cast member's picture, owned by `userId` and ready. A generated image must belong to the named
 * generation (404 "Image" otherwise); a photo must belong to the named character and have passed the face check
 * (404 "Photo" otherwise, 422 at cast.<i>.image when it is not accepted). Returns, per member, the storage key.
 */
export async function resolveCastImages(userId: string, cast: { name: string; image: ScriptImageRef }[]): Promise<string[]> {
  const imageIds = [...new Set(cast.flatMap((c) => (c.image.kind === "generation_image" ? [c.image.imageId.toLowerCase()] : [])))];
  const photoIds = [...new Set(cast.flatMap((c) => (c.image.kind === "character_photo" ? [c.image.photoId.toLowerCase()] : [])))];
  const [imgs, photos] = await Promise.all([
    imageIds.length
      ? db
          .select({ id: generationImages.id, generationId: generations.id, storageKey: generationImages.storageKey, packName: generations.packName })
          .from(generationImages)
          .innerJoin(generations, eq(generations.id, generationImages.generationId))
          .where(and(inArray(generationImages.id, imageIds), eq(generations.userId, userId)))
      : Promise.resolve([]),
    photoIds.length
      ? db
          .select({ id: characterPhotos.id, characterId: characterPhotos.characterId, storageKey: characterPhotos.storageKey, status: characterPhotos.status })
          .from(characterPhotos)
          .innerJoin(characters, eq(characters.id, characterPhotos.characterId))
          .where(and(inArray(characterPhotos.id, photoIds), eq(characters.userId, userId)))
      : Promise.resolve([]),
  ]);
  const imgById = new Map(imgs.map((i) => [i.id.toLowerCase(), i]));
  const photoById = new Map(photos.map((p) => [p.id.toLowerCase(), p]));
  const notReady: { path: string; message: string }[] = [];
  const keys = cast.map((c, i) => {
    if (c.image.kind === "generation_image") {
      const row = imgById.get(c.image.imageId.toLowerCase());
      // A scene keyframe is never a cast picture (it is deleted with its video).
      if (!row || row.generationId.toLowerCase() !== c.image.generationId.toLowerCase() || row.packName === SCRIPT_KEYFRAME_PACK) throw notFound("Image");
      return row.storageKey;
    }
    const row = photoById.get(c.image.photoId.toLowerCase());
    if (!row || row.characterId.toLowerCase() !== c.image.characterId.toLowerCase()) throw notFound("Photo");
    if (row.status !== "accepted") notReady.push({ path: `cast.${i}.image`, message: `Pick a photo of ${c.name} that passed the face check.` });
    return row.storageKey;
  });
  if (notReady.length) {
    const n = notReady.length;
    throw new ApiError(422, "VALIDATION_FAILED", "Request validation failed", `${n} field${n === 1 ? " is" : "s are"} invalid.`, { errors: notReady });
  }
  return keys;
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

type EndLookup = { userId: string; characterId: string | null; thumbKey: string; generationId: string | null };

/**
 * The end frames' live rows, by id, with the owner and character they belong to. settings.end holds ids only, so a
 * deleted image or photo simply has no row here (and a tampered id that is not this user's and character's is
 * ignored, the same scope as the worker's lookup).
 */
async function loadEndFrames(ends: StoredEndFrame[]): Promise<Map<string, EndLookup>> {
  const imageIds = [...new Set(ends.flatMap((e) => (e.kind === "generation_image" ? [e.imageId] : [])))];
  const photoIds = [...new Set(ends.flatMap((e) => (e.kind === "character_photo" ? [e.photoId] : [])))];
  const [imgs, photos] = await Promise.all([
    imageIds.length
      ? db
          .select({ id: generationImages.id, thumbKey: generationImages.thumbKey, generationId: generations.id, userId: generations.userId, characterId: generations.characterId })
          .from(generationImages)
          .innerJoin(generations, eq(generations.id, generationImages.generationId))
          .where(inArray(generationImages.id, imageIds))
      : Promise.resolve([]),
    photoIds.length
      ? db
          .select({ id: characterPhotos.id, storageKey: characterPhotos.storageKey, analysis: characterPhotos.analysis, userId: characters.userId, characterId: characterPhotos.characterId })
          .from(characterPhotos)
          .innerJoin(characters, eq(characters.id, characterPhotos.characterId))
          .where(inArray(characterPhotos.id, photoIds))
      : Promise.resolve([]),
  ]);
  const out = new Map<string, EndLookup>();
  for (const i of imgs) out.set(`i:${i.id}`, { userId: i.userId, characterId: i.characterId, thumbKey: i.thumbKey, generationId: i.generationId });
  for (const p of photos) out.set(`p:${p.id}`, { userId: p.userId, characterId: p.characterId, thumbKey: p.analysis?.thumbKey ?? p.storageKey, generationId: null });
  return out;
}

async function endFrameOf(v: VideoRow, end: StoredEndFrame | null, live: Map<string, EndLookup>): Promise<VideoEndFrame | null> {
  if (!end) return null;
  const key = end.kind === "generation_image" ? `i:${end.imageId}` : `p:${end.photoId}`;
  const row = live.get(key);
  if (!row || row.userId !== v.userId || row.characterId !== v.characterId) {
    return { kind: end.kind, generationId: null, imageId: null, photoId: null, thumbnailUrl: null };
  }
  return {
    kind: end.kind,
    generationId: row.generationId,
    imageId: end.kind === "generation_image" ? end.imageId : null,
    photoId: end.kind === "character_photo" ? end.photoId : null,
    thumbnailUrl: await presignGet(row.thumbKey),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A story's scenes as the API shows them. videos.scenes holds ids only; a scene whose image was deleted (or is not
 * this user's) reads null ids and thumbnail, like an end frame. A malformed stored entry is skipped, never a 500.
 */
async function storyOf(v: VideoRow, imgs: Map<string, { id: string; thumbKey: string; userId: string }>): Promise<VideoStory> {
  const raw: StorySceneJson[] = Array.isArray(v.scenes) ? (v.scenes as StorySceneJson[]) : [];
  let scenes0 = 0;
  const scenes = await Promise.all(
    raw.flatMap((sc) => {
      if (!sc || typeof sc !== "object" || typeof sc.motion !== "string") return [];
      const camera = (VIDEO_CAMERAS as readonly string[]).includes(sc.camera) ? (sc.camera as VideoCamera) : "auto";
      const live = typeof sc.imageId === "string" ? imgs.get(sc.imageId.toLowerCase()) : undefined;
      const mine = live && live.userId === v.userId ? live : undefined;
      const k = scenes0++;
      // Long story fields; rows written before it read seq 0, a dissolve after scene 1 (the old crossfade) and no place.
      const seq = typeof sc.seq === "number" && Number.isInteger(sc.seq) && sc.seq >= 0 ? sc.seq : 0;
      const join = k === 0 ? "cut" : (STORY_JOINS as readonly string[]).includes(sc.join ?? "") ? sc.join! : "dissolve";
      const place = typeof sc.place === "string" ? sc.place : "";
      return [
        (async () => ({
          generationId: mine && typeof sc.generationId === "string" ? sc.generationId : null,
          imageId: mine ? mine.id : null,
          motion: sc.motion,
          camera,
          thumbnailUrl: mine ? await presignGet(mine.thumbKey) : null,
          seq,
          join,
          place,
        }))(),
      ];
    }),
  );
  return {
    scenes,
    voice: (v.voice as VoiceId | null) ?? null,
    voiceLabel: v.voice ? voiceLabel(v.voice) : null,
    audioDurationMs: v.audioDurationMs,
    ttsEngine: v.ttsEngine,
    coherency: coherencyOf(v.coherency),
  };
}

/** The stored coherency report, shallowly checked (an object with a `scenes` array), else null. Never a 500. */
function coherencyOf(raw: unknown): StoryCoherency | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Partial<StoryCoherency>;
  if (!Array.isArray(c.scenes)) return null;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  return {
    v: num(c.v) ?? 1,
    score: num(c.score),
    identity: num(c.identity),
    weak: num(c.weak) ?? 0,
    scenes: c.scenes.filter((s): s is StoryCoherencyScene => !!s && typeof s === "object" && typeof s.status === "string"),
  };
}

// ---------------------------------------------------------------- story scripts

/** settings.script, shallowly checked (the web wrote it; a malformed one reads as an empty plan, never a 500). */
export function scriptSettingsOf(settings: unknown): ScriptSettings {
  const s = (settings && typeof settings === "object" ? (settings as { script?: unknown }).script : null) as Partial<ScriptSettings> | null;
  const arr = <T,>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
  return {
    v: 1,
    aspect: s?.aspect ?? "landscape",
    style: typeof s?.style === "string" ? s.style : "",
    places: arr<unknown>(s?.places).filter((p): p is string => typeof p === "string"),
    narrator: s?.narrator && typeof s.narrator === "object" ? s.narrator : null,
    cast: arr<ScriptSettings["cast"][number]>(s?.cast).filter((m) => !!m && typeof m === "object" && !!m.image && typeof m.image === "object"),
    setups: arr<ScriptSettings["setups"][number]>(s?.setups),
    plannedCut: s?.plannedCut && typeof s.plannedCut === "object" && !Array.isArray(s.plannedCut) ? s.plannedCut : null,
  };
}

type ScriptLookups = {
  /** Cast pictures by lower-cased image / photo id: their thumbnail and owner. */
  images: Map<string, { thumbKey: string; userId: string }>;
  photos: Map<string, { thumbKey: string; userId: string }>;
  /** Per script video: its keyframes, finished (succeeded, failed or canceled) and in all. */
  keyframes: Map<string, { done: number; total: number }>;
  /** First keyframe images (the source thumbnail), by lower-cased generation id. */
  firstFrames: Map<string, string>;
};

async function loadScriptLookups(rows: VideoRow[]): Promise<ScriptLookups> {
  const scripts = rows.filter((r) => r.kind === "script");
  const out: ScriptLookups = { images: new Map(), photos: new Map(), keyframes: new Map(), firstFrames: new Map() };
  if (scripts.length === 0) return out;
  const cast = scripts.flatMap((r) => scriptSettingsOf(r.settings).cast.map((m) => m.image));
  const imageIds = [...new Set(cast.flatMap((i) => (i.kind === "generation_image" && UUID.test(i.imageId) ? [i.imageId] : [])))];
  const photoIds = [...new Set(cast.flatMap((i) => (i.kind === "character_photo" && UUID.test(i.photoId) ? [i.photoId] : [])))];
  const sourceGens = [...new Set(scripts.flatMap((r) => (r.sourceGenerationId ? [r.sourceGenerationId] : [])))];
  const [imgs, photos, frames, counts] = await Promise.all([
    imageIds.length
      ? db
          .select({ id: generationImages.id, thumbKey: generationImages.thumbKey, userId: generations.userId })
          .from(generationImages)
          .innerJoin(generations, eq(generations.id, generationImages.generationId))
          .where(inArray(generationImages.id, imageIds))
      : Promise.resolve([]),
    photoIds.length
      ? db
          .select({ id: characterPhotos.id, storageKey: characterPhotos.storageKey, analysis: characterPhotos.analysis, userId: characters.userId })
          .from(characterPhotos)
          .innerJoin(characters, eq(characters.id, characterPhotos.characterId))
          .where(inArray(characterPhotos.id, photoIds))
      : Promise.resolve([]),
    sourceGens.length
      ? db
          .select({ generationId: generationImages.generationId, thumbKey: generationImages.thumbKey })
          .from(generationImages)
          .where(and(inArray(generationImages.generationId, sourceGens), eq(generationImages.position, 0)))
      : Promise.resolve([]),
    db
      .select({
        videoId: generations.packId,
        done: sql<number>`count(*) filter (where ${generations.status} in ('succeeded','failed','canceled'))::int`,
        total: sql<number>`count(*)::int`,
      })
      .from(generations)
      .where(and(inArray(generations.packId, scripts.map((r) => r.id)), eq(generations.packName, SCRIPT_KEYFRAME_PACK)))
      .groupBy(generations.packId),
  ]);
  for (const i of imgs) out.images.set(i.id.toLowerCase(), { thumbKey: i.thumbKey, userId: i.userId });
  for (const p of photos) out.photos.set(p.id.toLowerCase(), { thumbKey: p.analysis?.thumbKey ?? p.storageKey, userId: p.userId });
  for (const f of frames) out.firstFrames.set(f.generationId.toLowerCase(), f.thumbKey);
  for (const c of counts) if (c.videoId) out.keyframes.set(c.videoId.toLowerCase(), { done: Number(c.done), total: Number(c.total) });
  return out;
}

const counter = (x: unknown): { done: number; total: number } | null => {
  const c = x as { done?: unknown; total?: unknown } | null;
  return c && typeof c.done === "number" && typeof c.total === "number" ? { done: c.done, total: c.total } : null;
};

/** A story script as the API shows it: cast with thumbnails, plan sizes, the cut and the live counters. */
async function scriptOf(v: VideoRow, lk: ScriptLookups): Promise<VideoScript> {
  const s = scriptSettingsOf(v.settings);
  const scenes: ScriptScene[] = Array.isArray(v.scenes) ? (v.scenes as ScriptScene[]) : [];
  const raw = v.coherency && typeof v.coherency === "object" && !Array.isArray(v.coherency) ? (v.coherency as Partial<ScriptCoherency>) : null;
  const c = raw?.kind === "script" ? raw : null;
  const done = c && Array.isArray(c.scenes) ? c.scenes.filter((x) => !!x && typeof x === "object") : [];
  const lipsync = { synced: 0, plain: 0, none: 0 };
  for (const x of done) if (x.lipsync === "synced" || x.lipsync === "plain" || x.lipsync === "none") lipsync[x.lipsync] += 1;
  const known = (id: unknown): id is VoiceId => typeof id === "string" && (VOICE_IDS as readonly string[]).includes(id);
  const cast = await Promise.all(
    s.cast.map(async (m) => {
      const ref = m.image;
      const live = ref.kind === "generation_image" ? lk.images.get(String(ref.imageId).toLowerCase()) : lk.photos.get(String(ref.photoId).toLowerCase());
      const mine = live && live.userId === v.userId ? live : undefined;
      const voice: VoiceId = known(m.voice) ? m.voice : "en_us_female";
      return {
        name: String(m.name ?? ""),
        description: String(m.description ?? ""),
        gender: m.gender === "female" || m.gender === "male" ? m.gender : ("neutral" as const),
        voice,
        voiceLabel: voiceLabel(voice),
        characterId: ref.kind === "character_photo" && typeof ref.characterId === "string" ? ref.characterId : null,
        thumbnailUrl: mine ? await presignGet(mine.thumbKey) : null,
      };
    }),
  );
  const frames = lk.keyframes.get(v.id.toLowerCase());
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  return {
    cast,
    narrator: s.narrator && known(s.narrator.voice) ? { voice: s.narrator.voice, voiceLabel: voiceLabel(s.narrator.voice) } : null,
    places: s.places,
    scenes: scenes.length,
    setups: s.setups.length,
    cut: (c?.cut && typeof c.cut === "object" && !Array.isArray(c.cut) ? c.cut : null) ?? s.plannedCut,
    pictures: { done: frames?.done ?? counter(c?.pictures)?.done ?? 0, total: s.setups.length },
    voices: counter(c?.voices),
    scenesDone: { done: done.length, total: scenes.length },
    lipsync,
    score: num(c?.score),
    weak: num(c?.weak) ?? 0,
  };
}

export async function serializeVideos(
  rows: VideoRow[],
  opts: { withQueuePosition?: boolean; previewPrompt?: boolean } = {},
): Promise<Video[]> {
  if (rows.length === 0) return [];
  const controls = new Map(rows.map((r) => [r.id, readVideoSettings(r.settings, r.motion)]));
  const ends = [...controls.values()].flatMap((c) => (c.end ? [c.end] : []));
  const sceneIds = rows.flatMap((r) => (r.kind === "story" && Array.isArray(r.scenes) ? (r.scenes as StorySceneJson[]).map((sc) => sc?.imageId) : []));
  const imageIds = [...new Set([...rows.map((r) => r.sourceImageId), ...sceneIds].filter((x): x is string => typeof x === "string" && UUID.test(x)))];
  const photoIds = [...new Set(rows.map((r) => r.sourcePhotoId).filter((x): x is string => !!x))];
  const characterIds = [...new Set(rows.flatMap((r) => (r.characterId ? [r.characterId] : [])))];
  const [imgs, photos, chars, endRows, scriptLookups] = await Promise.all([
    imageIds.length
      ? db
          .select({ id: generationImages.id, thumbKey: generationImages.thumbKey, userId: generations.userId })
          .from(generationImages)
          .innerJoin(generations, eq(generations.id, generationImages.generationId))
          .where(inArray(generationImages.id, imageIds))
      : Promise.resolve([]),
    photoIds.length
      ? db
          .select({ id: characterPhotos.id, storageKey: characterPhotos.storageKey, analysis: characterPhotos.analysis })
          .from(characterPhotos)
          .where(inArray(characterPhotos.id, photoIds))
      : Promise.resolve([]),
    characterIds.length
      ? db.select({ id: characters.id, name: characters.name }).from(characters).where(inArray(characters.id, characterIds))
      : Promise.resolve([]),
    ends.length ? loadEndFrames(ends) : Promise.resolve(new Map<string, EndLookup>()),
    loadScriptLookups(rows),
  ]);
  const imgThumb = new Map(imgs.map((i) => [i.id, i.thumbKey]));
  const imgOwner = new Map(imgs.map((i) => [i.id.toLowerCase(), i]));
  const photoThumb = new Map(photos.map((p) => [p.id, p.analysis?.thumbKey ?? p.storageKey]));
  const nameById = new Map(chars.map((c) => [c.id, c.name]));

  return Promise.all(
    rows.map(async (v) => {
      // A story script's source is its first keyframe generation (no image id is stored): its first image once made.
      const sourceKey = v.sourceImageId
        ? imgThumb.get(v.sourceImageId)
        : v.sourcePhotoId
          ? photoThumb.get(v.sourcePhotoId)
          : v.kind === "script" && v.sourceGenerationId
            ? scriptLookups.firstFrames.get(v.sourceGenerationId.toLowerCase())
            : undefined;
      const done = v.status === "succeeded" && v.storageKey && v.posterKey && v.thumbKey;
      const c = controls.get(v.id)!;
      const [url, posterUrl, thumbnailUrl, sourceThumb, endFrame, story, script] = await Promise.all([
        done ? presignGet(v.storageKey!) : null,
        done ? presignGet(v.posterKey!) : null,
        done ? presignGet(v.thumbKey!) : null,
        sourceKey ? presignGet(sourceKey) : null,
        endFrameOf(v, c.end, endRows),
        v.kind === "story" ? storyOf(v, imgOwner) : null,
        v.kind === "script" ? scriptOf(v, scriptLookups) : null,
      ]);
      const stage = (VIDEO_STAGES as readonly string[]).includes(v.stage) ? (v.stage as VideoStage) : "queued";
      return {
        id: v.id,
        characterId: v.characterId,
        characterName: v.characterId ? nameById.get(v.characterId) : undefined,
        source: {
          kind: v.sourceKind,
          generationId: v.sourceGenerationId,
          imageId: v.sourceImageId,
          photoId: v.sourcePhotoId,
          thumbnailUrl: sourceThumb,
        },
        kind: v.kind,
        prompt: opts.previewPrompt && v.kind === "script" ? scriptPromptPreview(v.prompt) : v.prompt,
        durationS: v.durationS,
        motion: v.motion,
        camera: c.camera,
        intensity: c.intensity,
        endFrame,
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
        story,
        script,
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
        shareUrl: shareUrlOf(v.shareToken),
      } satisfies Video;
    }),
  );
}
