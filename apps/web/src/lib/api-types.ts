/** Response shapes of /api/v1 (camelCase, see docs/api/openapi.yaml). Shared by UI and API. */

export type GenerationStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";
export type GenerationStage =
  | "queued"
  | "starting_gpu"
  | "loading_model"
  | "generating"
  | "scoring"
  | "uploading"
  | "done";
export type PhotoStatus = "pending_upload" | "uploaded" | "analyzing" | "accepted" | "rejected";
/** snake_case, same values as the DB CHECK and the worker (clipcart_core.photo_analysis.REJECT_REASONS). */
export type RejectReason =
  | "no_face"
  | "multiple_faces"
  | "face_too_small"
  | "too_blurry"
  | "duplicate"
  | "different_person"
  | "unreadable"
  | "too_small";
export type ReadinessState = "analyzing" | "ready" | "needs_photos";

export type Me = {
  id: string;
  name: string;
  email: string;
  image: string | null;
  /** The kill switch: false means nobody can generate right now. */
  generationEnabled: boolean;
  usageToday: { images: number; loraTrainings: number; costUsd: string };
  limits: { imagesPerDay: number; loraTrainingsPerDay: number; characters: number; queuedJobs: number };
  capacity: Capacity;
  /** loraTraining: false until the paid cloud GPU is switched on (LORA_ENABLED). */
  features: { loraTraining: boolean };
};

export type Character = {
  id: string;
  name: string;
  coverPhotoUrl: string | null;
  /**
   * analyzing = waiting for or in the face check (a photo whose check failed for good is not counted:
   * it waits for a Re-check); holdout = accepted scoring-only photos.
   */
  photos: {
    total: number;
    uploaded: number;
    accepted: number;
    rejected: number;
    analyzing: number;
    pending: number;
    holdout: number;
  };
  readiness: {
    canUseInstantId: boolean;
    canTrainLora: boolean;
    readyLoraId: string | null;
    referencePhotoId: string | null;
    state: ReadinessState;
  };
  consent: { version: string; acceptedAt: string };
  generationCount?: number;
  createdAt: string;
  updatedAt: string;
};

export type Photo = {
  id: string;
  status: PhotoStatus;
  role: "unassigned" | "train" | "holdout";
  rejectReason: RejectReason | null;
  thumbnailUrl: string | null;
  /** Face-check facts; null until the photo has been analysed. */
  analysis: {
    detScore: number | null;
    faceSize: number | null;
    sharpness: number | null;
    pose: { yaw: number; pitch: number; roll: number } | null;
    quality: number | null;
  } | null;
  /** Error code of a face check that failed for good (the photo is back to `uploaded`); null otherwise. */
  analysisError: string | null;
  /** The face the generator copies (rule: accepted, not holdout, best quality, oldest). */
  isReference: boolean;
  contentType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  createdAt: string;
};

export type LoraStatus = "queued" | "training" | "ready" | "failed" | "canceled";

export type Lora = {
  id: string;
  characterId: string;
  baseModel: "sdxl";
  preset: "quick" | "standard";
  status: LoraStatus;
  progress: number;
  step: number | null;
  totalSteps: number | null;
  photoCount: number;
  triggerWord: string;
  trainSeconds: number | null;
  costUsd: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

export const TERMINAL_LORA_STATUSES: LoraStatus[] = ["ready", "failed", "canceled"];

export type UploadTicket = {
  photoId: string;
  uploadUrl: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
};

export type GenerationSettings = {
  steps: number;
  guidanceScale: number;
  width: number;
  height: number;
  identityStrength: number;
  loraStrength: number;
};

export type GeneratedImage = {
  id: string;
  position: number;
  seed: number;
  url: string;
  thumbnailUrl: string;
  width: number;
  height: number;
  faceDetected: boolean;
  scores: { arcface: number | null; facenet: number | null; identityPass: boolean | null; clip: number | null };
};

export type Generation = {
  id: string;
  /** Null for plain text-to-image (no character: prompt_only, no face score). */
  characterId: string | null;
  characterName?: string;
  loraId: string | null;
  baseModel: "sdxl";
  faceMethod: "prompt_only" | "instantid" | "lora" | "lora_instantid";
  prompt: string;
  negativePrompt: string | null;
  numImages: number;
  seed: number;
  settings: GenerationSettings;
  status: GenerationStatus;
  stage: GenerationStage;
  progress: number;
  queuePosition: number | null;
  /** Set when the generation is one scene of a photoshoot pack (POST /api/v1/packs). */
  pack: { id: string; name: string } | null;
  images: GeneratedImage[];
  timings: { queueMs: number | null; coldStartMs: number | null; runMs: number | null; totalMs: number | null };
  gpuType: string | null;
  costUsd: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  /** The public link while shared (POST .../share), else null. Optional so older fixtures still type-check. */
  shareUrl?: string | null;
};

export type FaceMethod = Generation["faceMethod"];
export const FACE_METHOD_LABEL: Record<FaceMethod, string> = {
  instantid: "InstantID",
  prompt_only: "Prompt only",
  lora: "LoRA",
  lora_instantid: "LoRA + InstantID",
};

export type Page<T> = { data: T[]; nextCursor: string | null };

export type Problem = {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  requestId: string;
  errors?: { path: string; message: string }[];
};

export const TERMINAL_STATUSES: GenerationStatus[] = ["succeeded", "failed", "canceled"];

/** Provisional ArcFace cosine threshold for "same person" until the bench calibrates one. */
export const IDENTITY_THRESHOLD = 0.4;

/** GET /api/v1/worker-status */
export type WorkerStatus = {
  mode: "local" | "modal";
  state:
    | "online"
    | "busy"
    | "starting"
    | "paused"
    | "offline"
    | "on_demand"
    | "warm"
    | "paused_budget"
    | "paused_owner"
    | "unavailable";
  lastSeenAt: string | null;
};

/** Can new cloud work start now? (GET /api/v1/me `capacity`; the same gate as POST /generations.) */
export type Capacity = {
  state: "ok" | "paused_budget" | "paused_owner" | "unavailable";
  /** Which budget is used up (paused_budget only). */
  budget: "daily" | "monthly" | null;
  /** When it opens again by itself (paused_budget only), ISO time. */
  resetsAt: string | null;
  /** One plain sentence for the UI (null when ok). */
  message: string | null;
};

/** DELETE /api/v1/account (200) */
export type DeleteAccountResponse = {
  deleted: { characters: number; photos: number; generations: number; images: number; jobs: number; objects: number };
  filesPending: boolean;
  message?: string;
};

/** The Face match game (POST /face-compares, GET /face-compares/{compareId}). */
export type FaceCompare = {
  id: string;
  status: "waiting" | "running" | "done" | "failed";
  /** ArcFace cosine of the two largest faces (-1..1); null until done, and when either photo has no usable face. */
  score: number | null;
  faceA: boolean | null;
  faceB: boolean | null;
  /** Error code when failed (e.g. TIMEOUT, BUDGET_EXHAUSTED, SERVICE_PAUSED, VALIDATION_FAILED, INTERNAL). */
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
};

export type FaceMatchUploadTicket = { key: string; uploadUrl: string; method: "PUT"; headers: Record<string, string>; expiresAt: string };

/** POST /face-compares/uploads. */
export type FaceCompareUploads = { compareId: string; a: FaceMatchUploadTicket; b: FaceMatchUploadTicket };
