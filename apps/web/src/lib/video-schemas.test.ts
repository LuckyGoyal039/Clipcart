import { describe, expect, it } from "vitest";
import { keys } from "@/server/storage";
import { CAMERA_HINT, CAMERA_LABEL, intensityWord } from "./video-types";
import {
  DEFAULT_VIDEO,
  VIDEO_ASPECTS,
  VIDEO_CAMERAS,
  VIDEO_CAMERA_MOTION,
  VIDEO_MOTIONS,
  createVideoSchema,
  listVideosQuerySchema,
  readVideoSettings,
} from "./video-schemas";

const IMG = "11111111-2222-4333-8444-555555555555";
const ok = { source: { kind: "generation_image", imageId: IMG }, prompt: "slow push in" };

const parse = (v: unknown) => createVideoSchema.safeParse(v);
const paths = (v: unknown) => {
  const r = parse(v);
  return r.success ? [] : [...new Set(r.error.issues.map((i) => i.path.join(".")))];
};

describe("createVideoSchema", () => {
  it("fills the defaults (4 s, camera auto at 50, source, no end frame)", () => {
    const r = parse(ok);
    expect(r.success).toBe(true);
    expect(r.data).toEqual({ ...ok, durationS: 4, camera: "auto", intensity: 50, aspect: "source", endFrame: null });
    expect(DEFAULT_VIDEO).toEqual({ durationS: 4, motion: "auto", camera: "auto", intensity: 50, aspect: "source" });
  });

  it("accepts a photo source and every enum value", () => {
    for (const motion of VIDEO_MOTIONS)
      for (const aspect of VIDEO_ASPECTS)
        expect(parse({ source: { kind: "character_photo", photoId: IMG }, prompt: "x", motion, aspect, durationS: 5 }).success).toBe(true);
  });

  it.each([2, 6, 3.5, "5", null])("rejects durationS %s", (durationS) => {
    expect(paths({ ...ok, durationS })).toEqual(["durationS"]);
  });

  it.each([["motion", "spin"], ["aspect", "cinema"], ["motion", "ZOOM_IN"]])("rejects %s=%s", (k, v) => {
    expect(paths({ ...ok, [k]: v })).toEqual([k]);
  });

  it.each([
    ["empty", ""],
    ["501 characters", "a".repeat(501)],
    ["whitespace only", "   \n\t "],
    ["a control character", "hi\u0007there"],
    ["a lone surrogate", "bad \ud800 text"],
  ])("rejects a prompt that is %s", (_name, prompt) => {
    expect(paths({ ...ok, prompt })).toEqual(["prompt"]);
  });

  it("counts the 500 limit in code points", () => {
    expect(parse({ ...ok, prompt: "😀".repeat(500) }).success).toBe(true);
    expect(parse({ ...ok, prompt: "😀".repeat(501) }).success).toBe(false);
  });

  it("rejects a source with both ids, a wrong kind, or a bad uuid", () => {
    expect(parse({ ...ok, source: { kind: "generation_image", imageId: IMG, photoId: IMG } }).success).toBe(false);
    expect(parse({ ...ok, source: { kind: "character_photo", imageId: IMG } }).success).toBe(false);
    expect(parse({ ...ok, source: { kind: "video", imageId: IMG } }).success).toBe(false);
    expect(parse({ ...ok, source: { kind: "generation_image", imageId: "nope" } }).success).toBe(false);
    expect(parse({ prompt: "x" }).success).toBe(false);
  });

  it("rejects unknown keys and bad seeds", () => {
    expect(paths({ ...ok, fps: 60 })).toEqual([""]);
    expect(paths({ ...ok, seed: -1 })).toEqual(["seed"]);
    expect(paths({ ...ok, seed: 1.5 })).toEqual(["seed"]);
    expect(parse({ ...ok, seed: null }).success).toBe(true);
  });
});

const PHOTO = "22222222-2222-4333-8444-555555555555";

describe("createVideoSchema: V3 camera, intensity and end frame", () => {
  it("accepts every camera and maps a V2 motion-only body to the camera", () => {
    for (const camera of VIDEO_CAMERAS) expect(parse({ ...ok, camera }).data).toMatchObject({ camera });
    for (const motion of VIDEO_MOTIONS) {
      const r = parse({ ...ok, motion });
      expect(r.data).toMatchObject({ camera: motion, intensity: 50 });
      expect(r.data).not.toHaveProperty("motion");
    }
  });

  it.each([["spin"], [""], [null], ["ZOOM_IN"], ["zoom_in "], [1]])("rejects camera %j", (camera) => {
    expect(paths({ ...ok, camera })).toEqual(["camera"]);
  });

  it("rejects camera and motion together", () => {
    const r = parse({ ...ok, camera: "dolly_in", motion: "zoom_in" });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => [i.path.join("."), i.message])).toEqual([["motion", "Send camera or motion, not both."]]);
  });

  it.each([[-1], [101], [50.5], ["50"], [true], [null]])("rejects intensity %j", (intensity) => {
    expect(paths({ ...ok, intensity })).toEqual(["intensity"]);
  });

  it("accepts intensity 0 and 100", () => {
    expect(parse({ ...ok, intensity: 0 }).data).toMatchObject({ intensity: 0 });
    expect(parse({ ...ok, intensity: 100 }).data).toMatchObject({ intensity: 100 });
  });

  it("accepts an end frame image or photo, and null as none", () => {
    expect(parse({ ...ok, endFrame: { kind: "character_photo", photoId: PHOTO } }).data).toMatchObject({
      endFrame: { kind: "character_photo", photoId: PHOTO },
    });
    expect(parse({ ...ok, endFrame: { kind: "generation_image", imageId: PHOTO } }).success).toBe(true);
    expect(parse({ ...ok, endFrame: null }).data).toMatchObject({ endFrame: null });
  });

  it.each([
    ["a photoId on an image", { kind: "generation_image", photoId: PHOTO }],
    ["an extra key", { kind: "character_photo", photoId: PHOTO, x: 1 }],
    ["a bad uuid", { kind: "character_photo", photoId: "nope" }],
    ["an array", [PHOTO]],
  ])("rejects an end frame with %s", (_name, endFrame) => {
    expect(paths({ ...ok, endFrame })[0]).toMatch(/^endFrame/);
  });

  it("rejects an end frame that is the start image", () => {
    const r = parse({ ...ok, endFrame: { ...ok.source } });
    expect(r.error!.issues.map((i) => [i.path.join("."), i.message])).toEqual([["endFrame", "Pick a different image for the end frame."]]);
    // an upper-case copy of the same uuid is the same row
    expect(parse({ ...ok, endFrame: { kind: "generation_image", imageId: IMG.toUpperCase() } }).success).toBe(false);
    // the same id under the other kind is a different image
    expect(parse({ ...ok, endFrame: { kind: "character_photo", photoId: IMG } }).success).toBe(true);
  });

  it("every camera has a label, a hint and a legacy motion", () => {
    for (const c of VIDEO_CAMERAS) {
      expect(CAMERA_LABEL[c]).toMatch(/^[A-Z]/);
      expect(CAMERA_HINT[c].length).toBeGreaterThan(10);
      expect(VIDEO_MOTIONS).toContain(VIDEO_CAMERA_MOTION[c]);
    }
    expect(new Set(Object.values(CAMERA_LABEL)).size).toBe(VIDEO_CAMERAS.length);
  });

  it("names the intensity: 0-24 Subtle, 25-74 Medium, 75-100 Strong", () => {
    expect([0, 24, 25, 50, 70, 74, 75, 100].map(intensityWord)).toEqual(["Subtle", "Subtle", "Medium", "Medium", "Medium", "Medium", "Strong", "Strong"]);
  });
});

describe("readVideoSettings (tolerant read of videos.settings)", () => {
  it("reads a V2 row ({}) as camera = motion, 50, no end frame", () => {
    expect(readVideoSettings({}, "pan_left")).toEqual({ camera: "pan_left", intensity: 50, end: null });
    expect(readVideoSettings(null, "auto")).toEqual({ camera: "auto", intensity: 50, end: null });
  });

  it("reads a v1 row", () => {
    const end = { kind: "generation_image", imageId: IMG, generationId: PHOTO } as const;
    expect(readVideoSettings({ v: 1, camera: "dolly_in", intensity: 70, end, extra: true }, "zoom_in")).toEqual({ camera: "dolly_in", intensity: 70, end });
  });

  it("falls back field by field on junk, never throws", () => {
    expect(readVideoSettings({ camera: "spin", intensity: "x", end: 5 }, "zoom_out")).toEqual({ camera: "zoom_out", intensity: 50, end: null });
    expect(readVideoSettings([1, 2], "auto")).toEqual({ camera: "auto", intensity: 50, end: null });
    expect(readVideoSettings({ end: { kind: "character_photo", photoId: "x" }, intensity: 101 }, "auto")).toEqual({ camera: "auto", intensity: 50, end: null });
  });
});

describe("listVideosQuerySchema", () => {
  it("parses filters and rejects unknown statuses", () => {
    expect(listVideosQuerySchema.parse({ limit: "5", status: "queued" })).toMatchObject({ limit: 5, status: "queued" });
    expect(listVideosQuerySchema.safeParse({ status: "done" }).success).toBe(false);
    expect(listVideosQuerySchema.safeParse({ characterId: "x" }).success).toBe(false);
  });
});

describe("video storage keys", () => {
  it("match the worker's layout (ai_worker/local_gpu policy.video_key)", () => {
    expect(keys.videoPrefix("u1", "c1", "v1")).toBe("u/u1/c/c1/vid/v1/");
    expect(keys.videoPrefix("u1", "c1", "v1").startsWith(keys.characterPrefix("u1", "c1"))).toBe(true);
  });
});
