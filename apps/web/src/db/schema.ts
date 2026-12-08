/**
 * Database schema (docs/02-system-design.md §3).
 *
 * The Python GPU worker reads and writes generations, generation_images, jobs and
 * character_photos with raw SQL, so column names and CHECK constraints are part of a contract.
 * eval_* tables are not created yet. loras (M4) is created by migration 0006_loras.
 */
import { sql } from "drizzle-orm";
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

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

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
      sql`${t.rejectReason} IS NULL OR ${t.rejectReason} IN ('no_face','multiple_faces','face_too_small','too_blurry','duplicate','different_person','unreadable')`,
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
};

export const generations = pgTable(
  "generations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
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
    gpuType: text("gpu_type"),
    queueMs: integer("queue_ms"),
    coldStartMs: integer("cold_start_ms"),
    runMs: integer("run_ms"),
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    lastWakeAt: tz("last_wake_at"),
    createdAt: createdAt(),
    startedAt: tz("started_at"),
    completedAt: tz("completed_at"),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("generations_user_id_idempotency_key_key").on(t.userId, t.idempotencyKey),
    index("generations_user_idx").on(t.userId, t.createdAt.desc()),
    index("generations_char_idx").on(t.characterId, t.createdAt.desc()),
    index("generations_lora_idx").on(t.loraId),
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

export const JOB_TYPES = ["analyze_photos", "train_lora", "generate"] as const;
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
    check("jobs_type_check", sql`${t.type} IN ('analyze_photos','train_lora','generate')`),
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
      sql`${t.kind} IN ('generate','train_lora','analyze_photos','bench')`,
    ),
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
