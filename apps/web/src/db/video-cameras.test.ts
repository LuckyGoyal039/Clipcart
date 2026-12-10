import { describe, expect, it } from "vitest";
import { VIDEO_CAMERAS, VIDEO_CAMERA_MOTION, VIDEO_INTENSITY, VIDEO_MOTIONS } from "./schema";

describe("video camera presets (V3)", () => {
  it("start with the five legacy motions in the same order", () => {
    expect(VIDEO_CAMERAS.slice(0, 5)).toEqual([...VIDEO_MOTIONS]);
    expect(VIDEO_CAMERAS).toHaveLength(18);
    expect(new Set(VIDEO_CAMERAS).size).toBe(18);
  });

  it("map every camera to a legacy motion (the 0007 CHECK value)", () => {
    expect(Object.keys(VIDEO_CAMERA_MOTION).sort()).toEqual([...VIDEO_CAMERAS].sort());
    for (const c of VIDEO_CAMERAS) expect(VIDEO_MOTIONS).toContain(VIDEO_CAMERA_MOTION[c]);
    for (const m of VIDEO_MOTIONS) expect(VIDEO_CAMERA_MOTION[m]).toBe(m);
  });

  it("intensity is 0..100 with 50 as the V2 strength", () => {
    expect(VIDEO_INTENSITY).toEqual({ min: 0, max: 100, default: 50 });
  });
});
