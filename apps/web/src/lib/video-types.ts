/** Video API types (docs/api/openapi.yaml: Video, VideoStage). Shared by the API serializer and the UI. */
import type { GenerationStatus } from "@/lib/api-types";
import type { VideoAspect, VideoMotion } from "@/lib/video-schemas";
import type { VoiceId } from "@/lib/voices";

export type VideoStatus = GenerationStatus;
/** Every stage, in order. `speaking` (V4) belongs to talking videos only; stagesFor(kind) gives one kind's list. */
export const VIDEO_STAGES = ["queued", "preparing", "speaking", "loading_model", "rendering", "uploading", "done"] as const;
export type VideoStage = (typeof VIDEO_STAGES)[number];
export type VideoKind = "animate" | "talking";
/** The stages one kind of video goes through (animate never speaks, so its stepper is V2's). */
export const stagesFor = (kind: VideoKind): readonly VideoStage[] =>
  kind === "talking" ? VIDEO_STAGES : VIDEO_STAGES.filter((s) => s !== "speaking");
export type VideoSourceKind = "generation_image" | "character_photo";

export type VideoFile = {
  url: string;
  posterUrl: string;
  thumbnailUrl: string;
  width: number | null;
  height: number | null;
  fps: number | null;
  durationMs: number | null;
  sizeBytes: number | null;
  contentType: "video/mp4";
};

export type Video = {
  id: string;
  characterId: string;
  characterName?: string;
  source: {
    kind: VideoSourceKind;
    generationId: string | null;
    imageId: string | null;
    photoId: string | null;
    /** null once the source image or photo was deleted. */
    thumbnailUrl: string | null;
  };
  /** animate (V2: a still image animated from a prompt) or talking (V4: a still image speaking a script). */
  kind: VideoKind;
  /** The text the clip was made from: the animate prompt, or the talking script (exactly as typed). */
  prompt: string;
  durationS: number;
  motion: VideoMotion;
  aspect: VideoAspect;
  seed: number;
  status: VideoStatus;
  stage: VideoStage;
  progress: number;
  queuePosition: number | null;
  video: VideoFile | null;
  engine: string | null;
  /** Talking videos only (null for animate). */
  talking: { voice: VoiceId; voiceLabel: string; audioDurationMs: number | null; ttsEngine: string | null } | null;
  timings: { queueMs: number | null; runMs: number | null; totalMs: number | null };
  gpuType: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

export type VideoList = { data: Video[]; nextCursor: string | null };

export const MOTION_LABEL: Record<VideoMotion, string> = {
  auto: "Auto",
  zoom_in: "Zoom in",
  zoom_out: "Zoom out",
  pan_left: "Pan left",
  pan_right: "Pan right",
};

export const ASPECT_LABEL: Record<VideoAspect, string> = {
  source: "Source",
  landscape: "Landscape 16:9",
  portrait: "Portrait 9:16",
  square: "Square",
};

export const STAGE_LABEL: Record<VideoStage, string> = {
  queued: "Queued",
  preparing: "Preparing",
  speaking: "Making the voice",
  loading_model: "Loading model",
  rendering: "Rendering",
  uploading: "Uploading",
  done: "Done",
};

export const isActiveVideo = (v: Pick<Video, "status">) => v.status === "queued" || v.status === "running";
