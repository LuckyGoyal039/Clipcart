/** Video API types (docs/api/openapi.yaml: Video, VideoStage). Shared by the API serializer and the UI. */
import type { GenerationStatus } from "@/lib/api-types";
import type { VideoAspect, VideoMotion } from "@/lib/video-schemas";

export type VideoStatus = GenerationStatus;
export const VIDEO_STAGES = ["queued", "preparing", "loading_model", "rendering", "uploading", "done"] as const;
export type VideoStage = (typeof VIDEO_STAGES)[number];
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
  loading_model: "Loading model",
  rendering: "Rendering",
  uploading: "Uploading",
  done: "Done",
};

export const isActiveVideo = (v: Pick<Video, "status">) => v.status === "queued" || v.status === "running";
