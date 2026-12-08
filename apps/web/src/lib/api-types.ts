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

export type Me = {
  id: string;
  name: string;
  email: string;
  image: string | null;
  /** The kill switch: false means nobody can generate right now. */
  generationEnabled: boolean;
  usageToday: { images: number; loraTrainings: number; costUsd: string };
  limits: { imagesPerDay: number; loraTrainingsPerDay: number; characters: number; queuedJobs: number };
  /** loraTraining: false until the paid cloud GPU is switched on (LORA_ENABLED). */
  features: { loraTraining: boolean };
};

export type Character = {
  id: string;
  name: string;
  coverPhotoUrl: string | null;
  photos: { total: number; uploaded: number; accepted: number; rejected: number; analyzing: number; pending: number };
  readiness: { canUseInstantId: boolean; canTrainLora: boolean; readyLoraId: string | null };
  consent: { version: string; acceptedAt: string };
  generationCount?: number;
  createdAt: string;
  updatedAt: string;
};

export type Photo = {
  id: string;
  status: PhotoStatus;
  role: "unassigned" | "train" | "holdout";
  rejectReason: string | null;
  thumbnailUrl: string | null;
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
  characterId: string;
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
  images: GeneratedImage[];
  timings: { queueMs: number | null; coldStartMs: number | null; runMs: number | null; totalMs: number | null };
  gpuType: string | null;
  costUsd: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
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
