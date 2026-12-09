import { describe, expect, it } from "vitest";
import { keys } from "@/server/storage";
import { DEFAULT_VIDEO, VIDEO_ASPECTS, VIDEO_MOTIONS, createVideoSchema, listVideosQuerySchema } from "./video-schemas";

const IMG = "11111111-2222-4333-8444-555555555555";
const ok = { source: { kind: "generation_image", imageId: IMG }, prompt: "slow push in" };

const parse = (v: unknown) => createVideoSchema.safeParse(v);
const paths = (v: unknown) => {
  const r = parse(v);
  return r.success ? [] : [...new Set(r.error.issues.map((i) => i.path.join(".")))];
};

describe("createVideoSchema", () => {
  it("fills the defaults (4 s, auto, source)", () => {
    const r = parse(ok);
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ durationS: 4, motion: "auto", aspect: "source" });
    expect(DEFAULT_VIDEO).toEqual({ durationS: 4, motion: "auto", aspect: "source" });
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

describe("listVideosQuerySchema", () => {
  it("parses filters and rejects unknown statuses", () => {
    expect(listVideosQuerySchema.parse({ limit: "5", status: "queued" })).toMatchObject({ limit: 5, status: "queued" });
    expect(listVideosQuerySchema.safeParse({ status: "done" }).success).toBe(false);
    expect(listVideosQuerySchema.safeParse({ characterId: "x" }).success).toBe(false);
  });
});

describe("video storage keys", () => {
  it("match the worker's layout (python/local_gpu policy.video_key)", () => {
    expect(keys.videoPrefix("u1", "c1", "v1")).toBe("u/u1/c/c1/vid/v1/");
    expect(keys.videoPrefix("u1", "c1", "v1").startsWith(keys.characterPrefix("u1", "c1"))).toBe(true);
  });
});
