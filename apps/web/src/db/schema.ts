/**
 * Database schema (docs/02-system-design.md §3).
 *
 * The Python GPU worker reads and writes generations, generation_images, jobs and
 * character_photos (and, since V2, videos) with raw SQL, so column names and CHECK constraints are
 * part of a contract.
 * loras (M4) is created by migration 0009_loras.
 * eval_runs / eval_results are written only by the Python test bench (`clipcart-bench sync`).
 * face_compares (the Face match game) is created by migration 0016_face_compare and written by the worker too.
 */
import { sql } from "drizzle-orm";
// Type-only (erased): the stored shapes of a story script's scenes and coherency report.
import type { ScriptCoherency, ScriptScene } from "../lib/script-schemas";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => tz("created_at").notNull().defaultNow();
const updatedAt = () =>
  tz("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

// ------------------------------------------------------------------ Better Auth
// Better Auth owns these four (singular names). Its drizzle adapter maps by JS property names.

export const user = pgTable(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    // A guest ("Try it free", Better Auth's anonymous plugin). Migration 0019; the Modal sweep deletes guests after 24 h.
    isAnonymous: boolean("is_anonymous").default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("user_anonymous_created_idx").on(t.createdAt).where(sql`${t.isAnonymous} = true`)],
);

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: tz("expires_at").notNull(),
    token: text("token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("session_user_idx").on(t.userId)],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: tz("access_token_expires_at"),
    refreshTokenExpiresAt: tz("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("account_user_idx").on(t.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: tz("expires_at").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("verification_identifier_idx").on(t.identifier)],
);

// ------------------------------------------------------------------ ClipCart

export const characters = pgTable(
  "characters",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    consentVersion: text("consent_version").notNull(),
    consentAcceptedAt: tz("consent_accepted_at").notNull(),
    arcfaceRef: vector("arcface_ref", { dimensions: 512 }),
    facenetRef: vector("facenet_ref", { dimensions: 512 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("characters_user_id_name_key").on(t.userId, t.name),
    index("characters_user_idx").on(t.userId, t.createdAt.desc()),
    check("characters_name_check", sql`char_length(${t.name}) BETWEEN 1 AND 60`),
  ],
);

export const PHOTO_STATUSES = ["pending_upload", "uploaded", "analyzing", "accepted", "rejected"] as const;
export const PHOTO_ROLES = ["unassigned", "train", "holdout"] as const;
/** snake_case reject reasons (D15); the worker writes exactly these (clipcart_core.photo_analysis.REJECT_REASONS). */
export const REJECT_REASONS = [
  "no_face",
  "multiple_faces",
  "face_too_small",
  "too_blurry",
  "duplicate",
  "different_person",
  "unreadable",
  "too_small",
] as const;

/** character_photos.analysis (written by the analyze_photos worker). */
export type PhotoAnalysisJson = {
  v?: string;
  detScore?: number | null;
  faceShortSide?: number | null;
  sharpness?: number | null;
  qualityReject?: string | null;
  consistency?: number | null;
  thumbKey?: string | null;
  error?: string | null;
};

export const characterPhotos = pgTable(
  "character_photos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    storageKey: text("storage_key").notNull().unique(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256"),
    status: text("status", { enum: PHOTO_STATUSES }).notNull().default("pending_upload"),
    role: text("role", { enum: PHOTO_ROLES }).notNull().default("unassigned"),
    rejectReason: text("reject_reason"),
    width: integer("width"),
    height: integer("height"),
    faceCount: smallint("face_count"),
    faceBbox: jsonb("face_bbox"),
    facePose: jsonb("face_pose"),
    arcfaceEmbedding: vector("arcface_embedding", { dimensions: 512 }),
    facenetEmbedding: vector("facenet_embedding", { dimensions: 512 }),
    quality: real("quality"),
    analysis: jsonb("analysis").$type<PhotoAnalysisJson>(),
    analyzedAt: tz("analyzed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("character_photos_char_idx").on(t.characterId, t.status),
    check(
      "character_photos_content_type_check",
      sql`${t.contentType} IN ('image/jpeg','image/png','image/webp')`,
    ),
    check("character_photos_size_bytes_check", sql`${t.sizeBytes} BETWEEN 1 AND 5242880`),
    check(
      "character_photos_status_check",
      sql`${t.status} IN ('pending_upload','uploaded','analyzing','accepted','rejected')`,
    ),
    check("character_photos_role_check", sql`${t.role} IN ('unassigned','train','holdout')`),
    check(
      "character_photos_reject_reason_check",
      sql`${t.rejectReason} IS NULL OR ${t.rejectReason} IN ('no_face','multiple_faces','face_too_small','too_blurry','duplicate','different_person','unreadable','too_small')`,
    ),
  ],
);

export const GENERATION_STATUSES = ["queued", "running", "succeeded", "failed", "canceled"] as const;
export const FACE_METHODS = ["prompt_only", "instantid", "lora", "lora_instantid"] as const;

export type GenerationSettingsJson = {
  steps: number;
  guidanceScale: number;
  width: number;
  height: number;
  identityStrength: number;
  loraStrength: number;
  /** A story script's keyframe: the generated image whose face InstantID copies (no character; lib/script-schemas.ts). */
  referenceImageId?: string;
};

export const generations = pgTable(
  "generations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Null = plain text-to-image (prompt_only, no reference photo, no face score). Migration 0011.
    characterId: uuid("character_id").references(() => characters.id, { onDelete: "cascade" }),
    loraId: uuid("lora_id").references((): AnyPgColumn => loras.id, { onDelete: "set null" }),
    baseModel: text("base_model").notNull(),
    faceMethod: text("face_method", { enum: FACE_METHODS }).notNull(),
    prompt: text("prompt").notNull(),
    negativePrompt: text("negative_prompt"),
    numImages: smallint("num_images").notNull().default(1),
    seed: bigint("seed", { mode: "number" }).notNull(),
    settings: jsonb("settings").$type<GenerationSettingsJson>().notNull(),
    status: text("status", { enum: GENERATION_STATUSES }).notNull().default("queued"),
    stage: text("stage").notNull().default("queued"),
    progress: smallint("progress").notNull().default(0),
    idempotencyKey: text("idempotency_key"),
    // Photoshoot pack (migration 0018): the 5 generations of one pack share pack_id; pack_name is the pack's
    // name when it was made (lib/ui-config/photo-packs.ts). Null for a normal generation.
    packId: uuid("pack_id"),
    packName: text("pack_name"),
    gpuType: text("gpu_type"),
    queueMs: integer("queue_ms"),
    coldStartMs: integer("cold_start_ms"),
    runMs: integer("run_ms"),
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    lastWakeAt: tz("last_wake_at"),
    // Set only on a guest's generation: a keyed hash of the client IP (server/guests.ts). Migration 0019.
    guestIpHash: text("guest_ip_hash"),
    createdAt: createdAt(),
    startedAt: tz("started_at"),
    completedAt: tz("completed_at"),
    updatedAt: updatedAt(),
    // Public share link (0014): a random URL-safe token while shared, null otherwise (src/server/share.ts).
    shareToken: text("share_token"),
    sharedAt: tz("shared_at"),
  },
  (t) => [
    unique("generations_user_id_idempotency_key_key").on(t.userId, t.idempotencyKey),
    uniqueIndex("generations_share_token_idx").on(t.shareToken).where(sql`share_token IS NOT NULL`),
    index("generations_user_idx").on(t.userId, t.createdAt.desc()),
    index("generations_char_idx").on(t.characterId, t.createdAt.desc()),
    index("generations_lora_idx").on(t.loraId),
    index("generations_guest_day_idx").on(t.createdAt).where(sql`${t.guestIpHash} IS NOT NULL`),
    check(
      "generations_face_method_check",
      sql`${t.faceMethod} IN ('prompt_only','instantid','lora','lora_instantid')`,
    ),
    check("generations_prompt_check", sql`char_length(${t.prompt}) BETWEEN 1 AND 1000`),
    check("generations_num_images_check", sql`${t.numImages} BETWEEN 1 AND 4`),
    check(
      "generations_status_check",
      sql`${t.status} IN ('queued','running','succeeded','failed','canceled')`,
    ),
    check("generations_progress_check", sql`${t.progress} BETWEEN 0 AND 100`),
  ],
);

export const generationImages = pgTable(
  "generation_images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    generationId: uuid("generation_id")
      .notNull()
      .references(() => generations.id, { onDelete: "cascade" }),
    position: smallint("position").notNull(),
    seed: bigint("seed", { mode: "number" }).notNull(),
    storageKey: text("storage_key").notNull().unique(),
    thumbKey: text("thumb_key").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    faceDetected: boolean("face_detected").notNull(),
    arcfaceScore: real("arcface_score"),
    facenetScore: real("facenet_score"),
    clipScore: real("clip_score"),
    facePose: jsonb("face_pose"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("generation_images_generation_id_position_key").on(t.generationId, t.position),
    check("generation_images_position_check", sql`${t.position} BETWEEN 0 AND 3`),
  ],
);

// ------------------------------------------------------------------ videos (V2: image -> video)
// Written by the web app (create/cancel/delete) and the local worker's generate_video handler
// (ai_worker/local_gpu clipcart_local/videos_db.py). Enum lists are a contract with
// clipcart_core.video.api (MOTIONS, ASPECTS) — see the contract test.

export const VIDEO_STATUSES = GENERATION_STATUSES;
export const VIDEO_SOURCE_KINDS = ["generation_image", "character_photo"] as const;
/** snake_case enums (D15). */
export const VIDEO_MOTIONS = ["auto", "zoom_in", "zoom_out", "pan_left", "pan_right"] as const;
/**
 * Camera presets (V3), stored in videos.settings.camera. The five legacy motions come first in the same order;
 * videos.motion always holds the mapped legacy value (VIDEO_CAMERA_MOTION), so the 0007 CHECK is unchanged.
 */
export const VIDEO_CAMERAS = [
  "auto",
  "zoom_in",
  "zoom_out",
  "pan_left",
  "pan_right",
  "static",
  "slow_push",
  "dolly_in",
  "dolly_out",
  "crash_zoom",
  "whip_pan",
  "tilt_up",
  "tilt_down",
  "crane_up",
  "crane_down",
  "orbit_left",
  "orbit_right",
  "handheld",
] as const;
export const VIDEO_CAMERA_MOTION = {
  auto: "auto",
  zoom_in: "zoom_in",
  zoom_out: "zoom_out",
  pan_left: "pan_left",
  pan_right: "pan_right",
  static: "auto",
  slow_push: "zoom_in",
  dolly_in: "zoom_in",
  dolly_out: "zoom_out",
  crash_zoom: "zoom_in",
  whip_pan: "pan_right",
  tilt_up: "auto",
  tilt_down: "auto",
  crane_up: "zoom_out",
  crane_down: "zoom_in",
  orbit_left: "pan_left",
  orbit_right: "pan_right",
  handheld: "auto",
} as const satisfies Record<(typeof VIDEO_CAMERAS)[number], (typeof VIDEO_MOTIONS)[number]>;
/** Camera intensity, 0 = no camera move; 50 = the V2 amplitudes exactly. */
export const VIDEO_INTENSITY = { min: 0, max: 100, default: 50 } as const;
/**
 * videos.settings (V3, written only by the server; ids only, never a storage key). V2 rows hold {}: camera =
 * motion, intensity 50, no end frame. Unknown extra keys are kept for future engines.
 */
export type VideoSettingsJson = {
  v?: number;
  camera?: string;
  intensity?: number;
  end?: { kind: "generation_image"; imageId: string; generationId: string } | { kind: "character_photo"; photoId: string };
  [key: string]: unknown;
};
export const VIDEO_ASPECTS = ["source", "landscape", "portrait", "square"] as const;
/** Largest mp4 the worker may upload (bytes); the same as clipcart_core.video.api.MAX_VIDEO_BYTES. */
export const MAX_VIDEO_BYTES = 52_428_800;
/**
 * V4: a video is an `animate` clip (V2) or a `talking` clip (a script spoken over the image). A talking row keeps
 * its script in `prompt` (1-2500 code points since 0012; an animate prompt stays 1-500), stores motion 'auto', and
 * adds voice, audio_duration_ms and tts_engine (`engine` keeps the animator, e.g. audiopulse@1). Voice ids are checked for
 * format only; the catalogue (src/lib/voices.ts) is enforced by the API and the worker.
 *
 * Story scripts (0021): a `script` row is made from a pasted story (lib/script-schemas.ts). It has no single character
 * (character_id and source_storage_key are null; its cast lives in settings.script), its prompt is the story (1-30000
 * code points), it runs 2-720 s, its mp4 may be up to 200 MiB and its voice is the narrator's (or null).
 */
export const VIDEO_KINDS = ["animate", "talking", "story", "script"] as const;
/** Longest talking clip (seconds); clipcart_core.talking.api.MAX_AUDIO_MS / 1000. */
export const MAX_TALKING_S = 180;
/**
 * Story mode (0017, long story 0020): a `story` row joins 2-36 scenes (up to 3 minutes) into one video. `scenes` holds
 * the scene list (ids only, never a storage key; the worker reads each image's key from the live row); `prompt` holds
 * the optional voiceover script (0-2500 code points; '' when there is none, the only kind whose prompt may be empty)
 * and `voice` its voice (null without one). The source columns point at scene 1. clipcart_core.video.story parses the
 * same shape. Since 0020 the web writes `seq` (sequence index: 0 for scene 1, then +0 or +1 per scene), `join` (the
 * seam before this scene; scene 1 always "cut") and `place` (the sequence's "@" line, "" = none); rows written before
 * that have none of them (read as seq 0, join "dissolve" after scene 1, place "").
 */
export type StorySceneJson = {
  generationId: string;
  imageId: string;
  motion: string;
  camera: string;
  seq?: number;
  join?: "cut" | "dissolve" | "continue";
  place?: string;
};

/** One scene of `videos.coherency` (written by the worker only; clipcart_core.video.coherency.SceneResult.to_json). */
export type StoryCoherencySceneJson = {
  status: "ok" | "weak" | "fallback";
  tries: number;
  face: number | null;
  flicker: number;
  frozen: boolean;
  black: boolean;
  join: "cut" | "dissolve" | "continue";
  seam: number | null;
};
/** `videos.coherency` (0020): the worker's per-scene checks, written after every scene; `score` is null until the end. */
export type StoryCoherencyJson = {
  v: 1;
  score: number | null;
  identity: number | null;
  weak: number;
  scenes: StoryCoherencySceneJson[];
};

export const videos = pgTable(
  "videos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Null only on a `script` row (0021; videos_character_required_check).
    characterId: uuid("character_id").references(() => characters.id, { onDelete: "cascade" }),
    sourceKind: text("source_kind", { enum: VIDEO_SOURCE_KINDS }).notNull(),
    sourceGenerationId: uuid("source_generation_id").references(() => generations.id, {
      onDelete: "set null",
    }),
    sourceImageId: uuid("source_image_id").references(() => generationImages.id, { onDelete: "set null" }),
    sourcePhotoId: uuid("source_photo_id").references(() => characterPhotos.id, { onDelete: "set null" }),
    // A copy of the source key: the worker needs no join, and a null FK above tells it the source was deleted.
    // Null only on a `script` row (its source is its first keyframe generation, made after the row).
    sourceStorageKey: text("source_storage_key"),
    prompt: text("prompt").notNull(),
    durationS: smallint("duration_s").notNull(),
    motion: text("motion", { enum: VIDEO_MOTIONS }).notNull(),
    aspect: text("aspect", { enum: VIDEO_ASPECTS }).notNull(),
    seed: bigint("seed", { mode: "number" }).notNull(),
    settings: jsonb("settings").$type<VideoSettingsJson>().notNull().default(sql`'{}'::jsonb`),
    status: text("status", { enum: VIDEO_STATUSES }).notNull().default("queued"),
    stage: text("stage").notNull().default("queued"),
    progress: smallint("progress").notNull().default(0),
    idempotencyKey: text("idempotency_key"),
    engine: text("engine"),
    storageKey: text("storage_key").unique(),
    posterKey: text("poster_key"),
    thumbKey: text("thumb_key"),
    width: integer("width"),
    height: integer("height"),
    fps: smallint("fps"),
    frameCount: integer("frame_count"),
    durationMs: integer("duration_ms"),
    sizeBytes: integer("size_bytes"),
    gpuType: text("gpu_type"),
    queueMs: integer("queue_ms"),
    runMs: integer("run_ms"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: createdAt(),
    startedAt: tz("started_at"),
    completedAt: tz("completed_at"),
    updatedAt: updatedAt(),
    kind: text("kind", { enum: VIDEO_KINDS }).notNull().default("animate"),
    voice: text("voice"),
    audioDurationMs: integer("audio_duration_ms"),
    ttsEngine: text("tts_engine"),
    scenes: jsonb("scenes").$type<StorySceneJson[] | ScriptScene[]>(),
    // Long story (0020): the worker's coherency report, story and script rows only.
    coherency: jsonb("coherency").$type<StoryCoherencyJson | ScriptCoherency>(),
    // Public share link (0014), as on generations.
    shareToken: text("share_token"),
    sharedAt: tz("shared_at"),
  },
  (t) => [
    unique("videos_user_id_idempotency_key_key").on(t.userId, t.idempotencyKey),
    uniqueIndex("videos_share_token_idx").on(t.shareToken).where(sql`share_token IS NOT NULL`),
    index("videos_user_idx").on(t.userId, t.createdAt.desc()),
    index("videos_char_idx").on(t.characterId, t.createdAt.desc()),
    index("videos_source_generation_idx").on(t.sourceGenerationId),
    index("videos_source_image_idx").on(t.sourceImageId),
    index("videos_source_photo_idx").on(t.sourcePhotoId),
    check("videos_source_kind_check", sql`${t.sourceKind} IN ('generation_image','character_photo')`),
    check(
      "videos_source_check",
      sql`(${t.sourceKind} = 'generation_image' AND ${t.sourcePhotoId} IS NULL) OR (${t.sourceKind} = 'character_photo' AND ${t.sourceImageId} IS NULL AND ${t.sourceGenerationId} IS NULL)`,
    ),
    check(
      "videos_character_required_check",
      sql`${t.kind} = 'script' OR (${t.characterId} IS NOT NULL AND ${t.sourceStorageKey} IS NOT NULL)`,
    ),
    check(
      "videos_prompt_check",
      sql`(${t.kind} = 'animate' AND char_length(${t.prompt}) BETWEEN 1 AND 500) OR (${t.kind} = 'talking' AND char_length(${t.prompt}) BETWEEN 1 AND 2500) OR (${t.kind} = 'story' AND char_length(${t.prompt}) BETWEEN 0 AND 2500) OR (${t.kind} = 'script' AND char_length(${t.prompt}) BETWEEN 1 AND 30000)`,
    ),
    check(
      "videos_duration_s_check",
      sql`(${t.kind} = 'animate' AND ${t.durationS} BETWEEN 1 AND 10) OR (${t.kind} = 'talking' AND ${t.durationS} BETWEEN 1 AND 180) OR (${t.kind} = 'story' AND ${t.durationS} BETWEEN 2 AND 180) OR (${t.kind} = 'script' AND ${t.durationS} BETWEEN 2 AND 720)`,
    ),
    check("videos_kind_check", sql`${t.kind} IN ('animate','talking','story','script')`),
    check("videos_voice_check", sql`${t.voice} IS NULL OR ${t.voice} ~ '^[a-z][a-z0-9_]{0,39}$'`),
    check(
      "videos_audio_duration_ms_check",
      sql`${t.audioDurationMs} IS NULL OR (${t.kind} <> 'script' AND ${t.audioDurationMs} BETWEEN 1 AND 180000) OR (${t.kind} = 'script' AND ${t.audioDurationMs} BETWEEN 1 AND 720000)`,
    ),
    check(
      "videos_kind_fields_check",
      sql`(${t.kind} = 'animate' AND ${t.voice} IS NULL AND ${t.audioDurationMs} IS NULL AND ${t.ttsEngine} IS NULL) OR (${t.kind} = 'talking' AND ${t.voice} IS NOT NULL) OR (${t.kind} = 'story' AND ${t.scenes} IS NOT NULL AND (${t.voice} IS NOT NULL OR char_length(${t.prompt}) = 0)) OR (${t.kind} = 'script' AND ${t.scenes} IS NOT NULL)`,
    ),
    check("videos_scenes_check", sql`${t.scenes} IS NULL OR (${t.kind} IN ('story','script') AND jsonb_typeof(${t.scenes}) = 'array')`),
    check("videos_coherency_check", sql`${t.coherency} IS NULL OR (${t.kind} IN ('story','script') AND jsonb_typeof(${t.coherency}) = 'object')`),
    check("videos_motion_check", sql`${t.motion} IN ('auto','zoom_in','zoom_out','pan_left','pan_right')`),
    check("videos_aspect_check", sql`${t.aspect} IN ('source','landscape','portrait','square')`),
    check(
      "videos_status_check",
      sql`${t.status} IN ('queued','running','succeeded','failed','canceled')`,
    ),
    check("videos_progress_check", sql`${t.progress} BETWEEN 0 AND 100`),
    check(
      "videos_size_bytes_check",
      sql`${t.sizeBytes} IS NULL OR (${t.kind} <> 'script' AND ${t.sizeBytes} BETWEEN 1 AND 52428800) OR (${t.kind} = 'script' AND ${t.sizeBytes} BETWEEN 1 AND 209715200)`,
    ),
    check(
      "videos_succeeded_has_files_check",
      sql`${t.status} <> 'succeeded' OR (${t.storageKey} IS NOT NULL AND ${t.posterKey} IS NOT NULL AND ${t.thumbKey} IS NOT NULL)`,
    ),
  ],
);

export const JOB_TYPES = ["analyze_photos", "train_lora", "generate", "generate_video", "generate_talking", "face_compare", "generate_story"] as const;
// V4: the job types whose payload is {videoId, characterId} and whose subject is a `videos` row. Cancel, lazy
// expiry, queue position and character delete treat them alike (story mode's generate_story too).
export const VIDEO_JOB_TYPES = ["generate_video", "generate_talking", "generate_story"] as const;
/** `('generate_video','generate_talking','generate_story')` for raw SQL. Built from the constants above, never from input. */
export const VIDEO_JOB_TYPES_SQL = `(${VIDEO_JOB_TYPES.map((t) => `'${t}'`).join(",")})`;
export const JOB_STATUSES = ["waiting", "running", "done", "failed"] as const;

export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type", { enum: JOB_TYPES }).notNull(),
    status: text("status", { enum: JOB_STATUSES }).notNull().default("waiting"),
    payload: jsonb("payload").notNull(),
    result: jsonb("result"),
    attempts: smallint("attempts").notNull().default(0),
    maxAttempts: smallint("max_attempts").notNull().default(3),
    runAfter: tz("run_after").notNull().defaultNow(),
    lockedAt: tz("locked_at"),
    lockedBy: text("locked_by"),
    lastError: text("last_error"),
    requestId: text("request_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    finishedAt: tz("finished_at"),
  },
  (t) => [
    index("jobs_waiting_idx").on(t.runAfter).where(sql`status = 'waiting'`),
    index("jobs_running_idx").on(t.lockedAt).where(sql`status = 'running'`),
    // The per-user LoRA trainings-per-day count reads jobs (it survives character deletion).
    index("jobs_train_user_day_idx")
      .on(sql`(${t.payload}->>'userId')`, t.createdAt)
      .where(sql`type = 'train_lora'`),
    check(
      "jobs_type_check",
      sql`${t.type} IN ('analyze_photos','train_lora','generate','generate_video','generate_talking','face_compare','generate_story')`,
    ),
    check("jobs_status_check", sql`${t.status} IN ('waiting','running','done','failed')`),
  ],
);

export const usageEvents = pgTable(
  "usage_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    gpuType: text("gpu_type").notNull(),
    gpuSeconds: numeric("gpu_seconds", { precision: 10, scale: 3 }).notNull(),
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("usage_events_time_idx").on(t.createdAt),
    index("usage_events_user_idx").on(t.userId, t.createdAt),
    check(
      "usage_events_kind_check",
      sql`${t.kind} IN ('generate','train_lora','analyze_photos','bench','generate_video','generate_talking')`,
    ),
  ],
);

// ------------------------------------------------------------------ Face match game (migration 0016)
export const FACE_COMPARE_STATUSES = ["waiting", "running", "done", "failed"] as const;

/**
 * One "How alike are these two faces?" round. The two photos live at u/{userId}/fm/{id}/{a|b}.{ext} only until the
 * worker scores them (then it deletes them; the sweeper deletes any left after 1 h). Its face_compare job has the SAME
 * id, so the API reads the job's state with a primary-key join. The Python worker (clipcart_local/face_compare.py)
 * writes status, score (ArcFace cosine, NULL when either photo has no usable face), face_a, face_b and finished_at.
 */
export const faceCompares = pgTable(
  "face_compares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    status: text("status", { enum: FACE_COMPARE_STATUSES }).notNull().default("waiting"),
    score: real("score"),
    faceA: boolean("face_a"),
    faceB: boolean("face_b"),
    error: text("error"),
    createdAt: createdAt(),
    finishedAt: tz("finished_at"),
  },
  (t) => [
    index("face_compares_user_idx").on(t.userId, t.createdAt.desc()),
    check("face_compares_status_check", sql`${t.status} IN ('waiting','running','done','failed')`),
    check("face_compares_score_check", sql`${t.score} IS NULL OR ${t.score} BETWEEN -1 AND 1`),
  ],
);

// ------------------------------------------------------------------ M4 LoRA
export const LORA_STATUSES = ["queued", "training", "ready", "failed", "canceled"] as const;
export const LORA_PRESETS = ["quick", "standard"] as const;

/** loras.config (camelCase): the training config the worker reads, plus what the POST reserved. */
export type LoraConfigJson = {
  preset: string;
  steps: number;
  resolution: number;
  rank: number;
  alpha: number;
  learningRate: number;
  warmupSteps: number;
  seed: number;
  triggerWord: string;
  softDeadlineS: number;
  baseModel: string;
  reserveUsd: string;
};

/**
 * One trained (or training) LoRA of a character. The file lives on the Modal Volume `clipcart-loras` at
 * `volume_path` and is never served; the Python worker (cloud/train_sql.py) moves status
 * queued -> training -> ready | failed and writes step, volume_path, train_seconds and cost_usd.
 */
export const loras = pgTable(
  "loras",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    baseModel: text("base_model").notNull(),
    preset: text("preset", { enum: LORA_PRESETS }).notNull(),
    status: text("status", { enum: LORA_STATUSES }).notNull().default("queued"),
    triggerWord: text("trigger_word").notNull(),
    config: jsonb("config").$type<LoraConfigJson>().notNull(),
    photoIds: uuid("photo_ids").array().notNull(),
    step: integer("step"),
    totalSteps: integer("total_steps"),
    volumePath: text("volume_path"),
    trainSeconds: integer("train_seconds"),
    costUsd: numeric("cost_usd", { precision: 10, scale: 4 }),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    idempotencyKey: text("idempotency_key"),
    createdAt: createdAt(),
    startedAt: tz("started_at"),
    completedAt: tz("completed_at"),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("loras_character_id_idempotency_key_key").on(t.characterId, t.idempotencyKey),
    index("loras_char_idx").on(t.characterId, t.createdAt.desc()),
    // At most one queued or training LoRA per character (a second POST gets 409 TRAINING_IN_PROGRESS).
    uniqueIndex("loras_one_active_idx").on(t.characterId).where(sql`status IN ('queued','training')`),
    check("loras_preset_check", sql`${t.preset} IN ('quick','standard')`),
    check("loras_status_check", sql`${t.status} IN ('queued','training','ready','failed','canceled')`),
    check("loras_trigger_word_check", sql`${t.triggerWord} ~ '^[a-z]{3,12}$'`),
    check("loras_total_steps_check", sql`${t.totalSteps} IS NULL OR ${t.totalSteps} BETWEEN 1 AND 1500`),
    check(
      "loras_step_check",
      sql`${t.step} IS NULL OR (${t.step} >= 0 AND (${t.totalSteps} IS NULL OR ${t.step} <= ${t.totalSteps}))`,
    ),
    check("loras_ready_has_path_check", sql`${t.status} <> 'ready' OR ${t.volumePath} IS NOT NULL`),
    check("loras_photo_ids_check", sql`cardinality(${t.photoIds}) BETWEEN 1 AND 20`),
  ],
);

// ------------------------------------------------------------------ test bench (M5)
// Written only by `clipcart-bench sync` (ai_worker/bench). Local-scope subjects never get rows.

export const EVAL_MODES = ["smoke", "quick", "full"] as const;
export const EVAL_RUN_STATUSES = ["running", "paused", "done", "failed"] as const;

export const evalRuns = pgTable(
  "eval_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    mode: text("mode", { enum: EVAL_MODES }).notNull(),
    status: text("status", { enum: EVAL_RUN_STATUSES }).notNull(),
    gitCommit: text("git_commit").notNull(),
    gitDirty: boolean("git_dirty").notNull().default(false),
    promptSetVersion: text("prompt_set_version").notNull(),
    subjectSet: text("subject_set").notNull(),
    calibration: jsonb("calibration").notNull(),
    config: jsonb("config").notNull(),
    configSha256: text("config_sha256").notNull(),
    gpuType: text("gpu_type").notNull(),
    costBasis: text("cost_basis").notNull(),
    imageCount: integer("image_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    totalCostUsd: numeric("total_cost_usd", { precision: 10, scale: 4 }).notNull().default("0"),
    summary: jsonb("summary"),
    published: boolean("published").notNull().default(false),
    publishedAt: tz("published_at"),
    notes: text("notes"),
    startedAt: tz("started_at").notNull().defaultNow(),
    finishedAt: tz("finished_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("eval_runs_published_idx").on(t.finishedAt.desc()).where(sql`published`),
    check("eval_runs_mode_check", sql`${t.mode} IN ('smoke','quick','full')`),
    check("eval_runs_status_check", sql`${t.status} IN ('running','paused','done','failed')`),
    check(
      "eval_runs_publish_check",
      sql`NOT ${t.published} OR (${t.mode} <> 'smoke' AND ${t.status} = 'done' AND ${t.summary} IS NOT NULL AND NOT ${t.gitDirty})`,
    ),
  ],
);

export const evalResults = pgTable(
  "eval_results",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => evalRuns.id, { onDelete: "cascade" }),
    subjectCode: text("subject_code").notNull(),
    subjectKind: text("subject_kind").notNull(),
    promptId: text("prompt_id").notNull(),
    promptCategory: text("prompt_category").notNull(),
    baseModel: text("base_model").notNull(),
    faceMethod: text("face_method").notNull(),
    seed: bigint("seed", { mode: "number" }).notNull(),
    status: text("status").notNull(),
    errorCode: text("error_code"),
    storageKey: text("storage_key"), // null for failed rows and public-numbers-only subjects
    thumbKey: text("thumb_key"),
    faceDetected: boolean("face_detected").notNull().default(false),
    identityPass: boolean("identity_pass").notNull().default(false),
    arcfaceScore: real("arcface_score"),
    arcfaceRefScore: real("arcface_ref_score"),
    sfaceScore: real("sface_score"),
    clipScore: real("clip_score"),
    facePose: jsonb("face_pose"),
    kpsDist: real("kps_dist"),
    poseCopy: boolean("pose_copy"),
    runMs: integer("run_ms").notNull(),
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("eval_results_run_cell_key").on(
      t.runId,
      t.subjectCode,
      t.promptId,
      t.baseModel,
      t.faceMethod,
      t.seed,
    ),
    index("eval_results_run_idx").on(t.runId, t.faceMethod),
    check("eval_results_subject_code_check", sql`${t.subjectCode} ~ '^S[0-9]{2,3}$'`),
    check("eval_results_subject_kind_check", sql`${t.subjectKind} IN ('synthetic','consented')`),
    check("eval_results_status_check", sql`${t.status} IN ('succeeded','failed')`),
  ],
);

// ------------------------------------------------------------------ worker heartbeats
// One row per worker process, refreshed every 30 s (ai_worker/local_gpu clipcart_local/heartbeat.py).
// The web app shows "GPU worker online/busy/paused/offline" from it; the laptop sweeper uses it to tell a
// dead worker's job from a live one. worker_id = jobs.locked_by ("host:pid"). current_job_id has no FK on
// purpose: account deletion removes jobs. info holds only offload, version and pausedReason.
export const WORKER_KINDS = ["local", "modal", "bench"] as const;
export const WORKER_STATES = ["starting", "idle", "busy", "paused", "stopped"] as const;

export const workerHeartbeats = pgTable(
  "worker_heartbeats",
  {
    workerId: text("worker_id").primaryKey(),
    kind: text("kind", { enum: WORKER_KINDS }).notNull(),
    host: text("host").notNull(),
    jobTypes: text("job_types").array().notNull().default(sql`'{}'::text[]`),
    state: text("state", { enum: WORKER_STATES }).notNull(),
    currentJobId: uuid("current_job_id"),
    info: jsonb("info").notNull().default(sql`'{}'::jsonb`),
    startedAt: tz("started_at").notNull().defaultNow(),
    lastSeenAt: tz("last_seen_at").notNull().defaultNow(),
  },
  (t) => [
    index("worker_heartbeats_seen_idx").on(t.lastSeenAt.desc()),
    check("worker_heartbeats_kind_check", sql`${t.kind} IN ('local','modal','bench')`),
    check("worker_heartbeats_state_check", sql`${t.state} IN ('starting','idle','busy','paused','stopped')`),
  ],
);
