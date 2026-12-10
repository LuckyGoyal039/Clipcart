import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_VIDEO_CAPABILITIES,
  LEGACY_VIDEO_CAPABILITIES,
  heartbeatVideoEngineSchema,
  resolveVideoCapabilities,
  unsupportedSettings,
  type CapabilityRow,
} from "./video-capabilities";
import { VIDEO_ASPECTS, VIDEO_CAMERAS, VIDEO_MOTIONS } from "./video-schemas";

const FULL = {
  engine: "kenburns@2",
  cameras: [...VIDEO_CAMERAS],
  intensity: true,
  endFrame: true,
  durations: [3, 4, 5],
  aspects: [...VIDEO_ASPECTS],
};
const row = (over: Partial<CapabilityRow> = {}): CapabilityRow => ({
  workerId: "laptop:1",
  kind: "local",
  state: "idle",
  jobTypes: ["generate", "generate_video"],
  info: { videoEngine: FULL },
  ageS: 5,
  ...over,
});

describe("resolveVideoCapabilities", () => {
  it("no live video worker -> the default (full placeholder) set", () => {
    expect(resolveVideoCapabilities([])).toEqual(DEFAULT_VIDEO_CAPABILITIES);
    expect(DEFAULT_VIDEO_CAPABILITIES).toMatchObject({ source: "default", engine: null, intensity: true, endFrame: true, durations: [3, 4, 5] });
    expect(DEFAULT_VIDEO_CAPABILITIES.cameras).toEqual([...VIDEO_CAMERAS]);
  });

  it("one V3 worker -> its capabilities", () => {
    expect(resolveVideoCapabilities([row()])).toEqual({ ...FULL, source: "worker" });
    const narrow = { ...FULL, cameras: ["auto", "zoom_in", "orbit_left"], endFrame: false, durations: [3], aspects: ["square"] };
    expect(resolveVideoCapabilities([row({ info: { videoEngine: narrow } })])).toEqual({ ...narrow, source: "worker" });
  });

  it("a V2 worker (no videoEngine) -> legacy: the five motions, no intensity, no end frame", () => {
    expect(resolveVideoCapabilities([row({ info: {} })])).toEqual({ engine: "legacy", source: "worker", ...LEGACY_VIDEO_CAPABILITIES });
    expect(resolveVideoCapabilities([row({ info: null })]).cameras).toEqual([...VIDEO_MOTIONS]);
  });

  it("a V3 and a V2 worker -> the intersection", () => {
    const caps = resolveVideoCapabilities([row(), row({ workerId: "old:1", info: { offload: "group" } })]);
    expect(caps).toMatchObject({ cameras: [...VIDEO_MOTIONS], intensity: false, endFrame: false, engine: "kenburns@2 + legacy" });
  });

  it("two V3 engines -> only what both support, in VIDEO_CAMERAS order", () => {
    const a = { ...FULL, cameras: ["handheld", "static", "dolly_in", "auto"], aspects: ["square", "source"] };
    const b = { ...FULL, engine: "ltx@1", cameras: ["dolly_in", "auto", "handheld"], endFrame: false, durations: [4, 5] };
    expect(resolveVideoCapabilities([row({ info: { videoEngine: a } }), row({ workerId: "x:2", info: { videoEngine: b } })])).toEqual({
      engine: "kenburns@2 + ltx@1",
      source: "worker",
      cameras: ["auto", "dolly_in", "handheld"],
      intensity: true,
      endFrame: false,
      durations: [4, 5],
      aspects: ["source", "square"],
    });
  });

  it.each([
    ["stale", { ageS: 120 }],
    ["stopped", { state: "stopped" }],
    ["a test worker", { workerId: "test:hb:1" }],
    ["a bench row", { kind: "bench" }],
    ["a modal row", { kind: "modal" }],
    ["an image-only worker", { jobTypes: ["generate"] }],
  ])("ignores %s", (_n, over) => {
    expect(resolveVideoCapabilities([row({ ...over, info: {} })])).toEqual(DEFAULT_VIDEO_CAPABILITIES);
  });

  it.each([
    ["cameras as a string", { ...FULL, cameras: "auto,zoom_in" }],
    ["a missing field", { engine: "x", cameras: ["auto"] }],
    ["a 10k camera list", { ...FULL, cameras: Array.from({ length: 10_000 }, () => "auto") }],
    ["a huge engine name", { ...FULL, engine: "x".repeat(10_000) }],
    ["intensity as a string", { ...FULL, intensity: "yes" }],
  ])("malformed videoEngine (%s) -> legacy, never throws", (_n, ve) => {
    expect(resolveVideoCapabilities([row({ info: { videoEngine: ve } })])).toMatchObject(LEGACY_VIDEO_CAPABILITIES);
  });

  it("drops unknown camera and aspect names, and auto is always offered", () => {
    const ve = { ...FULL, cameras: ["spin", "dolly_in", "__proto__"], aspects: ["cinema", "square"] };
    const caps = resolveVideoCapabilities([row({ info: { videoEngine: ve } })]);
    expect(caps.cameras).toEqual(["auto", "dolly_in"]);
    expect(caps.aspects).toEqual(["square"]);
  });

  it("never returns host or worker ids", () => {
    const caps = resolveVideoCapabilities([row({ info: { videoEngine: FULL, host: "LAPTOP-123", token: "x" } })]);
    expect(Object.keys(caps).sort()).toEqual(["aspects", "cameras", "durations", "endFrame", "engine", "intensity", "source"]);
    expect(JSON.stringify(caps)).not.toMatch(/laptop|LAPTOP|token/);
  });

  it("the heartbeat schema keys are the worker's to_json keys plus engine", () => {
    expect(Object.keys(heartbeatVideoEngineSchema.shape).sort()).toEqual(["aspects", "cameras", "durations", "endFrame", "engine", "intensity"]);
  });
});

describe("unsupportedSettings", () => {
  const body = { camera: "dolly_in" as const, endFrame: { kind: "character_photo" }, durationS: 5, aspect: "portrait" as const };

  it("reports each unsupported field once; intensity is never reported", () => {
    expect(unsupportedSettings(body, DEFAULT_VIDEO_CAPABILITIES)).toEqual([]);
    expect(unsupportedSettings(body, { cameras: ["auto"], endFrame: false, durations: [3], aspects: ["square"] }).map((e) => e.path)).toEqual([
      "camera",
      "endFrame",
      "durationS",
      "aspect",
    ]);
    expect(unsupportedSettings({ ...body, endFrame: null }, { ...LEGACY_VIDEO_CAPABILITIES, cameras: [...VIDEO_CAMERAS] })).toEqual([]);
    expect(unsupportedSettings(body, LEGACY_VIDEO_CAPABILITIES)[0]).toEqual({ path: "camera", message: "Not supported by the current video engine" });
  });
});

describe("POST /api/v1/videos source checks", () => {
  const route = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "api", "v1", "videos", "route.ts"), "utf8");

  it("checks the capabilities before the sources, and resolves the end frame with the end role", () => {
    const caps = route.indexOf("unsupportedSettings(body, await getVideoCapabilities())");
    const start = route.indexOf("resolveSource(user.id, body.source)");
    const end = route.indexOf('resolveSource(user.id, body.endFrame, "end")');
    expect(caps).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(caps);
    expect(end).toBeGreaterThan(start);
    expect(route).toContain("end.characterId !== source.characterId");
    expect(route).toContain("motion: VIDEO_CAMERA_MOTION[body.camera]");
  });
});
