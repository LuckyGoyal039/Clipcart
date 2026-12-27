/**
 * Offline story data: a 1 s 320x180 clip and its poster made by the Ken Burns placeholder (no network). The clip is
 * re-encoded to VP9 WebM because the bundled Chromium that runs the Storybook tests cannot decode H.264.
 */
import clipUrl from "./sample-clip.webm?url";
// Storybook's Next.js image plugin turns a .webp import into StaticImageData (even with ?url): use its src.
import posterImg from "./sample-poster.webp";
import type { StoryCoherency, StoryCoherencyScene, Video } from "@/lib/video-types";

export const posterUrl: string = posterImg.src;
export { clipUrl };

/** Fixed clock for stories: 2026-12-09 12:00:00 UTC. */
export const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

export function sampleVideo(over: Partial<Video> = {}): Video {
  return {
    id: "0f8e2c1a-1111-4222-8333-444455556666",
    characterId: "c0ffee00-1111-4222-8333-444455556666",
    characterName: "Ada",
    source: { kind: "generation_image", generationId: "9a9a9a9a-1111-4222-8333-444455556666", imageId: "8b8b8b8b-1111-4222-8333-444455556666", photoId: null, thumbnailUrl: posterUrl },
    kind: "animate",
    prompt: "a slow cinematic push in on a smiling face",
    durationS: 3,
    motion: "zoom_in",
    camera: "zoom_in",
    intensity: 50,
    endFrame: null,
    aspect: "landscape",
    seed: 42,
    status: "succeeded",
    stage: "done",
    progress: 100,
    queuePosition: null,
    video: { url: clipUrl, posterUrl, thumbnailUrl: posterUrl, width: 320, height: 180, fps: 24, durationMs: 3000, sizeBytes: 812_345, contentType: "video/mp4" },
    engine: "kenburns@1",
    talking: null,
    story: null,
    timings: { queueMs: 1200, runMs: 1800, totalMs: 4200 },
    gpuType: "RTX 4050 (local)",
    error: null,
    createdAt: new Date(NOW - 65_000).toISOString(),
    startedAt: new Date(NOW - 60_000).toISOString(),
    completedAt: new Date(NOW - 58_000).toISOString(),
    ...over,
  };
}

export const queuedVideo = (over: Partial<Video> = {}) =>
  sampleVideo({ status: "queued", stage: "queued", progress: 0, queuePosition: 2, video: null, engine: null, completedAt: null, startedAt: null, ...over });

export const failedVideo = (over: Partial<Video> = {}) =>
  sampleVideo({
    status: "failed",
    stage: "rendering",
    progress: 40,
    video: null,
    error: { code: "SOURCE_MISSING", message: "The source image was deleted before the video started.", retryable: false },
    ...over,
  });

/** A finished talking video (V4): the script is the prompt, the clip is the same offline sample. */
export const talkingVideo = (over: Partial<Video> = {}) =>
  sampleVideo({
    kind: "talking",
    prompt: "Hi! I'm Ada. Thanks for stopping by.\nAsk me anything about the park.",
    durationS: 4,
    motion: "auto",
    aspect: "square",
    engine: "audiopulse@1",
    talking: { voice: "en_us_female", voiceLabel: "Female", audioDurationMs: 3370, ttsEngine: "tones@1" },
    ...over,
  });

/** A finished V3 video: dolly in at 70, ending on another generated image (or a deleted one). */
export const endFrameVideo = (over: Partial<Video> = {}, deleted = false) =>
  sampleVideo({
    camera: "dolly_in",
    motion: "zoom_in",
    intensity: 70,
    engine: "kenburns@2",
    endFrame: deleted
      ? { kind: "generation_image", generationId: null, imageId: null, photoId: null, thumbnailUrl: null }
      : { kind: "generation_image", generationId: "7a7a7a7a-1111-4222-8333-444455556666", imageId: "6b6b6b6b-1111-4222-8333-444455556666", photoId: null, thumbnailUrl: posterUrl },
    ...over,
  });

/** One scene of a story's coherency report (the worker's checks). */
export const coherencyScene = (over: Partial<StoryCoherencyScene> = {}): StoryCoherencyScene => ({
  status: "ok",
  tries: 1,
  face: 0.62,
  flicker: 0.02,
  frozen: false,
  black: false,
  join: "cut",
  seam: null,
  ...over,
});

/** A finished story's coherency report: score 82 (Good), one weak scene, one Ken Burns fallback. */
export const storyCoherency = (over: Partial<StoryCoherency> = {}): StoryCoherency => ({
  v: 1,
  score: 82,
  identity: 0.71,
  weak: 2,
  scenes: [
    coherencyScene(),
    coherencyScene({ status: "weak", tries: 2, face: 0.41, join: "dissolve", seam: 6.4 }),
    coherencyScene({ status: "fallback", tries: 3, face: null, join: "cut", seam: 12.1 }),
  ],
  ...over,
});

/** A finished story: three scenes in two sequences (the third one's image deleted since) with a voiceover. */
export const storyVideo = (over: Partial<Video> = {}) =>
  sampleVideo({
    kind: "story",
    prompt: "Ada wakes early, walks to the park and watches the sun come up over the lake.",
    durationS: 14,
    motion: "auto",
    camera: "auto",
    aspect: "landscape",
    engine: "kenburns@2",
    story: {
      scenes: [
        { generationId: "9a9a9a9a-1111-4222-8333-444455556666", imageId: "8b8b8b8b-1111-4222-8333-444455556666", motion: "she opens her eyes and smiles", camera: "slow_push", thumbnailUrl: posterUrl, seq: 0, join: "cut", place: "a small bedroom, morning" },
        { generationId: "7a7a7a7a-1111-4222-8333-444455556666", imageId: "6b6b6b6b-1111-4222-8333-444455556666", motion: "walking through the park gates", camera: "pan_right", thumbnailUrl: posterUrl, seq: 1, join: "dissolve", place: "a city park" },
        { generationId: null, imageId: null, motion: "the sun rises over the lake", camera: "crane_up", thumbnailUrl: null, seq: 1, join: "cut", place: "a city park" },
      ],
      voice: "en_us_female",
      voiceLabel: "Female",
      audioDurationMs: 11_200,
      ttsEngine: "kokoro@1",
      coherency: storyCoherency(),
    },
    ...over,
  });

/** A story video made from a written story (kind "script"): two characters and the narrator, cut at line 214. */
export const scriptVideo = (over: Partial<Video> = {}) =>
  sampleVideo({
    kind: "script",
    characterId: null,
    characterName: undefined,
    source: { kind: "generation_image", generationId: "5c5c5c5c-1111-4222-8333-444455556666", imageId: null, photoId: null, thumbnailUrl: posterUrl },
    prompt: "@ a small café, morning\nAnna (a woman in her 30s, red coat) waits at a table by the window.\nANNA: You're late again.\nBEN: The train stopped twice. I'm sorry.",
    durationS: 720,
    motion: "auto",
    camera: "auto",
    aspect: "landscape",
    engine: "ltx@1",
    script: {
      cast: [
        { name: "Anna", description: "a woman in her 30s, red coat", gender: "female", voice: "en_us_female", voiceLabel: "Female", characterId: null, thumbnailUrl: posterUrl },
        { name: "Ben", description: "", gender: "neutral", voice: "en_us_male", voiceLabel: "Male", characterId: "c0ffee00-1111-4222-8333-444455556666", thumbnailUrl: null },
      ],
      narrator: { voice: "en_narrator", voiceLabel: "Narrator" },
      places: ["a small café, morning"],
      scenes: 144,
      setups: 36,
      cut: { line: 214, lines: 380 },
      pictures: { done: 36, total: 36 },
      voices: { done: 144, total: 144 },
      scenesDone: { done: 144, total: 144 },
      lipsync: { synced: 120, plain: 4, none: 20 },
      score: 78,
      weak: 6,
    },
    ...over,
  });
