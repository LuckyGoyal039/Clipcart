/** Video API types (docs/api/openapi.yaml: Video, VideoStage). Shared by the API serializer and the UI. */
import type { GenerationStatus } from "@/lib/api-types";
import type { VideoAspect, VideoCamera, VideoMotion } from "@/lib/video-schemas";
import type { VoiceId } from "@/lib/voices";

export type VideoStatus = GenerationStatus;
/** Every stage, in order. `speaking` (V4) belongs to talking videos (and a story's voiceover); stagesFor(kind) gives one kind's list. */
export const VIDEO_STAGES = ["queued", "preparing", "speaking", "loading_model", "rendering", "uploading", "done"] as const;
export type VideoStage = (typeof VIDEO_STAGES)[number];
export type VideoKind = "animate" | "talking" | "story" | "script";
/**
 * The stages one kind of video goes through (animate never speaks, so its stepper is V2's). A story's stepper is
 * animate's too: its optional voiceover is made during "Preparing" (the `speaking` stage shows as that step). A story
 * script makes its voices and scene pictures in that one "Preparing" step too (its counters are in `script`).
 */
export const stagesFor = (kind: VideoKind): readonly VideoStage[] =>
  kind === "talking" ? VIDEO_STAGES : VIDEO_STAGES.filter((s) => s !== "speaking");
export type VideoSourceKind = "generation_image" | "character_photo";
export type { VideoCamera };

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
  /** null for a story script (its cast is in `script.cast`). */
  characterId: string | null;
  characterName?: string;
  source: {
    kind: VideoSourceKind;
    generationId: string | null;
    imageId: string | null;
    photoId: string | null;
    /** null once the source image or photo was deleted. */
    thumbnailUrl: string | null;
  };
  /**
   * animate (V2: a still image animated from a prompt), talking (V4: a still image speaking a script) or story
   * (2-36 scenes joined into one video of up to 3 minutes, with an optional voiceover; `source` is scene 1) or script
   * (a pasted story: one scene per line, voiced per character, up to 12 minutes; `source` is its first scene picture).
   */
  kind: VideoKind;
  /**
   * The text the clip was made from: the animate prompt, the talking script, a story's voiceover ('' = none), or a
   * story script's story (in lists cut to SCRIPT_PROMPT_PREVIEW code points + "…"; the full text on GET /videos/{id}).
   */
  prompt: string;
  durationS: number;
  /** The legacy column (V2 readers): the nearest of the five motions to `camera`. */
  motion: VideoMotion;
  /** V3 camera preset (V2 rows: the motion). */
  camera: VideoCamera;
  /** 0..100; 50 = the V2 strength (V2 rows: 50). */
  intensity: number;
  /** The image the clip ends on, or null. Its ids and thumbnail read null once that image or photo was deleted. */
  endFrame: VideoEndFrame | null;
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
  /** Story videos only (null otherwise). */
  story: VideoStory | null;
  /** Story script videos only (null otherwise; optional so older fixtures still type-check). */
  script?: VideoScript | null;
  timings: { queueMs: number | null; runMs: number | null; totalMs: number | null };
  gpuType: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  /** The public link while shared (POST .../share), else null. Optional so older fixtures still type-check. */
  shareUrl?: string | null;
};

export type VideoEndFrame = {
  kind: VideoSourceKind;
  generationId: string | null;
  imageId: string | null;
  photoId: string | null;
  thumbnailUrl: string | null;
};

export type VideoStoryScene = {
  /** null once the scene's image was deleted. */
  generationId: string | null;
  imageId: string | null;
  motion: string;
  camera: VideoCamera;
  thumbnailUrl: string | null;
  /** Sequence index (0 for scene 1); stories made before the long story read 0. */
  seq: number;
  /** The seam before this scene as planned (scene 1 "cut"; older stories "dissolve" after scene 1). */
  join: "cut" | "dissolve" | "continue";
  /** The sequence's place ("" = none). */
  place: string;
};

/** One scene of a story's coherency report (the worker's checks; `face` and `seam` null when not measured). */
export type StoryCoherencyScene = {
  status: "ok" | "weak" | "fallback";
  tries: number;
  face: number | null;
  flicker: number;
  frozen: boolean;
  black: boolean;
  join: "cut" | "dissolve" | "continue";
  seam: number | null;
};

/**
 * A story's coherency report, written by the worker after every scene (`scenes` grows while it renders) and scored at
 * the end (`score` 0-100, null until then). `weak` counts scenes whose status is not "ok".
 */
export type StoryCoherency = {
  v: number;
  score: number | null;
  identity: number | null;
  weak: number;
  scenes: StoryCoherencyScene[];
};

/** A story's scenes in order, and its voiceover voice (null without a voiceover; the script is `prompt`). */
export type VideoStory = {
  scenes: VideoStoryScene[];
  voice: VoiceId | null;
  voiceLabel: string | null;
  audioDurationMs: number | null;
  ttsEngine: string | null;
  /** The coherency report: null for stories made before the long story; the empty report
   * `{ v: 1, score: null, identity: null, weak: 0, scenes: [] }` while the first scene renders (a retry starts from it
   * again); then one more scene after every scene, and the score at the end. */
  coherency: StoryCoherency | null;
};

/** One cast member of a story script as the API shows it. `thumbnailUrl` is null once the picture was deleted. */
export type VideoScriptCast = {
  name: string;
  description: string;
  gender: "female" | "male" | "neutral";
  voice: VoiceId;
  voiceLabel: string;
  /** The character the picture is a photo of (null for a generated portrait or image). */
  characterId: string | null;
  thumbnailUrl: string | null;
};

/** done / total of one kind of work (null total = not known yet). */
export type VideoScriptCounter = { done: number; total: number };

/**
 * A story script: its cast, narrator, places, plan and live counters. `cut` is where the story was cut to fit 12
 * minutes (the worker's measured cut once it has one, else the planned one; null = nothing cut).
 */
export type VideoScript = {
  cast: VideoScriptCast[];
  narrator: { voice: VoiceId; voiceLabel: string } | null;
  places: string[];
  /** Planned scenes and camera setups (one picture each). */
  scenes: number;
  setups: number;
  cut: { line: number; lines: number } | null;
  /** Live counters from the worker's report (pictures and voices while preparing, scenes while rendering). */
  pictures: VideoScriptCounter;
  voices: VideoScriptCounter | null;
  scenesDone: VideoScriptCounter;
  /** Lip-sync outcome per kind, counted over the finished scenes. */
  lipsync: { synced: number; plain: number; none: number };
  /** 0-100 once finished (null before), with the weak scene count. */
  score: number | null;
  weak: number;
};

/** Score bands of a story's coherency: 80+ Good, 60-79 Fair, under 60 Poor. */
export const coherencyBand = (score: number): "Good" | "Fair" | "Poor" => (score >= 80 ? "Good" : score >= 60 ? "Fair" : "Poor");

export type VideoList = { data: Video[]; nextCursor: string | null };

export const CAMERA_LABEL: Record<VideoCamera, string> = {
  auto: "Auto",
  zoom_in: "Zoom in",
  zoom_out: "Zoom out",
  pan_left: "Pan left",
  pan_right: "Pan right",
  static: "Static",
  slow_push: "Slow push",
  dolly_in: "Dolly in",
  dolly_out: "Dolly out",
  crash_zoom: "Crash zoom",
  whip_pan: "Whip pan",
  tilt_up: "Tilt up",
  tilt_down: "Tilt down",
  crane_up: "Crane up",
  crane_down: "Crane down",
  orbit_left: "Orbit left",
  orbit_right: "Orbit right",
  handheld: "Handheld",
};

/** One line per camera, shown under the picker (titles never show on a phone). */
export const CAMERA_HINT: Record<VideoCamera, string> = {
  auto: "Lets the engine choose the move (a gentle zoom in).",
  zoom_in: "Moves closer to the center of the frame.",
  zoom_out: "Starts close and pulls back to the full frame.",
  pan_left: "Slides across the frame to the left.",
  pan_right: "Slides across the frame to the right.",
  static: "No camera move: a locked-off shot.",
  slow_push: "A slow, steady push in.",
  dolly_in: "Pushes in toward the subject's face.",
  dolly_out: "Pulls back away from the subject's face.",
  crash_zoom: "A fast punch in, then it settles.",
  whip_pan: "A quick whip from left to right.",
  tilt_up: "Tilts from the bottom of the frame to the top.",
  tilt_down: "Tilts from the top of the frame to the bottom.",
  crane_up: "Rises up while it pulls back.",
  crane_down: "Lowers down while it pushes in.",
  orbit_left: "Circles the subject to the left.",
  orbit_right: "Circles the subject to the right.",
  handheld: "A subtle handheld wobble.",
};

/** 0-24 Subtle, 25-74 Medium, 75-100 Strong. */
export const intensityWord = (v: number) => (v < 25 ? "Subtle" : v < 75 ? "Medium" : "Strong");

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
