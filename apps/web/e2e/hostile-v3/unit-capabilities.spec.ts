/**
 * Hostile V3, pure functions (no server, no DB): the capability resolver under hostile heartbeat rows, the API's
 * unsupported-settings rule, the create schema's edge cases, and a source check that POST /videos runs the
 * capability check where the plan puts it. (No test may write worker_heartbeats rows, so this is where "an engine
 * that lacks a capability -> the API refuses it" is proven; the HTTP path itself is the same call.)
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  DEFAULT_VIDEO_CAPABILITIES,
  resolveVideoCapabilities,
  unsupportedSettings,
  type CapabilityRow,
} from "../../src/lib/video-capabilities";
import { createVideoSchema, readVideoSettings, VIDEO_CAMERAS, VIDEO_CAMERA_MOTION, VIDEO_MOTIONS } from "../../src/lib/video-schemas";

const V3 = { engine: "kenburns@2", cameras: [...VIDEO_CAMERAS], intensity: true, endFrame: true, durations: [3, 4, 5], aspects: ["source", "landscape", "portrait", "square"] };
const row = (o: Partial<CapabilityRow> = {}): CapabilityRow => ({
  workerId: "local:laptop:1",
  kind: "local",
  state: "idle",
  jobTypes: ["generate_video"],
  info: { videoEngine: V3 },
  ageS: 5,
  ...o,
});

test.describe("resolveVideoCapabilities under hostile heartbeats", () => {
  test("no rows, only ignorable rows -> DEFAULT", () => {
    expect(resolveVideoCapabilities([])).toEqual(DEFAULT_VIDEO_CAPABILITIES);
    const ignorable = [
      row({ ageS: 120 }),
      row({ ageS: 10_000 }),
      row({ ageS: Number.NaN }),
      row({ state: "stopped" }),
      row({ workerId: "test:hv3" }),
      row({ kind: "modal" }),
      row({ kind: "bench" }),
      row({ jobTypes: ["generate", "analyze_photos"] }),
      row({ jobTypes: [] }),
    ];
    for (const r of ignorable) expect(resolveVideoCapabilities([r]).source, JSON.stringify(r)).toBe("default");
  });

  test("a live V2 worker (no videoEngine) makes everything LEGACY, even beside a V3 worker", () => {
    const c = resolveVideoCapabilities([row(), row({ workerId: "local:old:2", info: { offload: "none" } })]);
    expect(c.cameras).toEqual([...VIDEO_MOTIONS]);
    expect(c.endFrame).toBe(false);
    expect(c.intensity).toBe(false);
    expect(c.source).toBe("worker");
  });

  const junk: [string, unknown][] = [
    ["info null", null],
    ["info a string", "videoEngine"],
    ["info an array", [V3]],
    ["videoEngine null", { videoEngine: null }],
    ["cameras a string", { videoEngine: { ...V3, cameras: "dolly_in" } }],
    ["cameras 65 items", { videoEngine: { ...V3, cameras: Array.from({ length: 65 }, () => "auto") } }],
    ["cameras 10k items", { videoEngine: { ...V3, cameras: Array.from({ length: 10_000 }, (_, i) => `c${i}`) } }],
    ["intensity a string", { videoEngine: { ...V3, intensity: "true" } }],
    ["endFrame 1", { videoEngine: { ...V3, endFrame: 1 } }],
    ["durations floats", { videoEngine: { ...V3, durations: [3.5] } }],
    ["durations 1e9", { videoEngine: { ...V3, durations: [1e9] } }],
    ["engine 10k chars", { videoEngine: { ...V3, engine: "x".repeat(10_000) } }],
    ["engine missing", { videoEngine: { ...V3, engine: undefined } }],
    ["aspects 9", { videoEngine: { ...V3, aspects: Array.from({ length: 9 }, () => "square") } }],
  ];
  for (const [name, info] of junk) {
    test(`malformed heartbeat (${name}) -> never throws, never wider than LEGACY`, () => {
      const c = resolveVideoCapabilities([row({ info })]);
      expect(c.endFrame).toBe(false);
      for (const cam of c.cameras) expect(VIDEO_MOTIONS as readonly string[]).toContain(cam);
      expect(JSON.stringify(c).length).toBeLessThan(2000);
    });
  }

  test("unknown camera / aspect names are filtered out, prototype keys never leak", () => {
    const c = resolveVideoCapabilities([
      row({ info: JSON.parse(`{"videoEngine":{"engine":"x@1","cameras":["auto","__proto__","constructor","dolly_in","DOLLY_IN"],"intensity":true,"endFrame":true,"durations":[3],"aspects":["square","toString"],"__proto__":{"polluted":true}}}`) }),
    ]);
    expect(c.cameras).toEqual(["auto", "dolly_in"]);
    expect(c.aspects).toEqual(["square"]);
    expect(c.durations).toEqual([3]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("the result never carries host or worker ids", () => {
    const c = resolveVideoCapabilities([row({ workerId: "local:SECRET-HOST:99", info: { videoEngine: V3, host: "SECRET-HOST", offload: "x" } })]);
    expect(JSON.stringify(c)).not.toContain("SECRET");
  });

  test("two V3 engines: the intersection, in VIDEO_CAMERAS order; auto always offered", () => {
    const a = row({ info: { videoEngine: { ...V3, cameras: ["handheld", "dolly_in", "auto", "static"], durations: [5, 3] } } });
    const b = row({ workerId: "local:b:1", info: { videoEngine: { ...V3, engine: "ltx@1", cameras: ["static", "dolly_in", "orbit_left"], endFrame: false, durations: [3, 4] } } });
    const c = resolveVideoCapabilities([a, b]);
    expect(c.cameras).toEqual(["auto", "static", "dolly_in"]);
    expect(c.endFrame).toBe(false);
    expect(c.durations).toEqual([3]);
    expect(c.engine).toContain("kenburns@2");
  });
});

test.describe("unsupportedSettings (the API's 422 rule)", () => {
  const body = { camera: "dolly_in" as const, endFrame: { kind: "character_photo", photoId: "x" }, durationS: 4, aspect: "portrait" as const };
  test("LEGACY caps refuse a V3 camera and an end frame; intensity is never a field", () => {
    const caps = resolveVideoCapabilities([row({ info: {} })]);
    const bad = unsupportedSettings(body, caps);
    expect(bad.map((b) => b.path).sort()).toEqual(["camera", "endFrame"]);
    expect(unsupportedSettings({ ...body, camera: "zoom_out", endFrame: null }, caps)).toEqual([]);
  });
  test("a narrowed engine refuses only its gaps", () => {
    const caps = resolveVideoCapabilities([row({ info: { videoEngine: { ...V3, durations: [3], aspects: ["square"] } } })]);
    expect(unsupportedSettings(body, caps).map((b) => b.path).sort()).toEqual(["aspect", "durationS"]);
  });
  test("full caps refuse nothing for every camera", () => {
    for (const c of VIDEO_CAMERAS) expect(unsupportedSettings({ ...body, camera: c }, DEFAULT_VIDEO_CAPABILITIES)).toEqual([]);
  });
});

test.describe("createVideoSchema edge cases", () => {
  const src = { kind: "generation_image", imageId: "0f8fad5b-d9cb-469f-a165-70867728950e" };
  const ok = (b: Record<string, unknown>) => createVideoSchema.safeParse({ source: src, prompt: "p", ...b });

  test("the end frame equal to the start is refused whatever the uuid's letter case", () => {
    expect(ok({ endFrame: { ...src } }).success).toBe(false);
    expect(ok({ endFrame: { kind: "generation_image", imageId: src.imageId.toUpperCase() } }).success, "an UPPER-case copy of the start id passed").toBe(false);
  });

  test("every camera maps to one of the five legacy motions", () => {
    for (const c of VIDEO_CAMERAS) expect(VIDEO_MOTIONS as readonly string[]).toContain(VIDEO_CAMERA_MOTION[c]);
  });

  test("motion-only V2 body: camera = motion, intensity 50, no end frame", () => {
    const r = ok({ motion: "pan_left" });
    expect(r.success).toBe(true);
    if (r.success) expect([r.data.camera, r.data.intensity, r.data.endFrame]).toEqual(["pan_left", 50, null]);
  });

  test("readVideoSettings never throws on junk", () => {
    const junk: unknown[] = [null, undefined, 5, "x", [], [1], { camera: {} }, { intensity: "1e3" }, { end: { kind: "generation_image", imageId: 5 } },
      JSON.parse('{"__proto__":{"camera":"dolly_in"}}'), { camera: "toString" }, { camera: "constructor" }];
    for (const s of junk) {
      const r = readVideoSettings(s, "zoom_out");
      expect(VIDEO_CAMERAS as readonly string[]).toContain(r.camera);
      expect(r.intensity).toBeGreaterThanOrEqual(0);
      expect(r.intensity).toBeLessThanOrEqual(100);
    }
  });
});

test("POST /videos checks capabilities after the replay and before any source lookup", () => {
  const src = fs.readFileSync(path.resolve(__dirname, "../../src/app/api/v1/videos/route.ts"), "utf8");
  // V4: the create steps shared with talking videos live in server/queue-video.ts: the first replay check runs there,
  // then the route's prepare() (capabilities, source, end frame).
  const queue = fs.readFileSync(path.resolve(__dirname, "../../src/server/queue-video.ts"), "utf8");
  const qReplay = queue.indexOf("if (prev) return replay(prev)");
  expect(qReplay).toBeGreaterThan(0);
  expect(queue.indexOf("await prepare()")).toBeGreaterThan(qReplay);
  expect(src).toContain("return queueVideo(");
  const iReplay = src.indexOf("prepare: async () =>");
  const iCaps = src.indexOf("unsupportedSettings(");
  const iSource = src.indexOf("resolveSource(user.id, body.source");
  const iEnd = src.indexOf('resolveSource(user.id, body.endFrame, "end")');
  expect(iReplay).toBeGreaterThan(0);
  expect(iCaps).toBeGreaterThan(iReplay);
  expect(iSource).toBeGreaterThan(iCaps);
  expect(iEnd).toBeGreaterThan(iSource);
});
