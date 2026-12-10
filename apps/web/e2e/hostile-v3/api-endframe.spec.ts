/**
 * Hostile V3 API: ownership of BOTH frames, every invalid camera / intensity / end-frame combination, the
 * serializer under tampered rows, deleted end sources, idempotency and caps with the new settings, and the
 * capabilities endpoint. No worker (jobs are parked). Precondition: no live V2 worker (capabilities DEFAULT).
 */
import { expect, test } from "@playwright/test";
import { addReferencePhoto } from "../support/seed";
import {
  ALL_CAMERAS,
  cancel,
  cleanupUsers,
  createOk,
  createVideo,
  getVideo,
  hdb,
  newUser,
  postVideo,
  secondCharacter,
  seedImage,
  seedPhotoStatus,
  seedVideo,
  tamperSettings,
  videoRow,
  type HUser,
} from "./hv3";

test.describe.configure({ mode: "default" }); // one failure must not skip the rest
test.afterAll(cleanupUsers);

let a: HUser;
let b: HUser;
let aImg: { generationId: string; imageId: string };
let bImg: { generationId: string; imageId: string };

const MOTION: Record<string, string> = {
  auto: "auto", zoom_in: "zoom_in", zoom_out: "zoom_out", pan_left: "pan_left", pan_right: "pan_right", static: "auto",
  slow_push: "zoom_in", dolly_in: "zoom_in", dolly_out: "zoom_out", crash_zoom: "zoom_in", whip_pan: "pan_right",
  tilt_up: "auto", tilt_down: "auto", crane_up: "zoom_out", crane_down: "zoom_in", orbit_left: "pan_left",
  orbit_right: "pan_right", handheld: "auto",
};

test.beforeAll(async ({ playwright, baseURL }) => {
  test.setTimeout(240_000);
  a = await newUser(playwright, baseURL!, "a");
  b = await newUser(playwright, baseURL!, "b");
  aImg = await seedImage(a);
  bImg = await seedImage(b);
  const caps = await a.ctx.get("/api/v1/videos/capabilities");
  expect(caps.status()).toBe(200);
  const c = await caps.json();
  expect(c.endFrame && c.cameras.length === 18, `A narrowing (V2?) video worker is live: update or stop it. ${JSON.stringify(c)}`).toBe(true);
});

async function expect422(res: import("@playwright/test").APIResponse, pathStartsWith: string, label: string) {
  const text = await res.text();
  expect(res.status(), `${label}: ${text}`).toBe(422);
  const j = JSON.parse(text);
  expect(j.code, label).toBe("VALIDATION_FAILED");
  const paths = (j.errors ?? []).map((e: { path: string }) => e.path);
  expect(paths.some((p: string) => p.startsWith(pathStartsWith)), `${label}: paths ${JSON.stringify(paths)}`).toBe(true);
}

const noRowsFor = async (u: HUser) => (await hdb()`select count(*)::int as n from videos where user_id = ${u.userId}`)[0].n as number;

// ------------------------------------------------------------------------------------------- ownership, both frames
test("end frame of another user (image or photo) is 404, identical to a random id, and never reveals its character", async () => {
  const before = await noRowsFor(a);
  const answers: string[] = [];
  for (const [label, endFrame] of [
    ["b image", { kind: "generation_image", imageId: bImg.imageId }],
    ["b photo", { kind: "character_photo", photoId: b.photoId }],
    ["random image", { kind: "generation_image", imageId: crypto.randomUUID() }],
    ["random photo", { kind: "character_photo", photoId: crypto.randomUUID() }],
  ] as const) {
    const res = await postVideo(a, { endFrame });
    const j = await res.json();
    expect(res.status(), `${label}: ${JSON.stringify(j)}`).toBe(404);
    expect(JSON.stringify(j)).not.toContain(b.charId);
    answers.push(`${j.code}|${j.title}|${j.detail}`.replace(/image|photo/gi, "X"));
  }
  expect(new Set(answers).size, answers.join("\n")).toBe(1);
  // another user's START with my end: 404 on the start, nothing about the end
  const r = await postVideo(a, { source: { kind: "generation_image", imageId: bImg.imageId }, endFrame: { kind: "generation_image", imageId: aImg.imageId } });
  expect(r.status()).toBe(404);
  expect(await noRowsFor(a)).toBe(before);
});

test("end frame of another character of the same user is 422 endFrame (image and photo), both directions", async () => {
  const other = await secondCharacter(a);
  const otherImg = await seedImage(a, { charId: other.charId });
  await expect422(await postVideo(a, { endFrame: { kind: "generation_image", imageId: otherImg.imageId } }), "endFrame", "other char image");
  await expect422(await postVideo(a, { endFrame: { kind: "character_photo", photoId: other.photoId } }), "endFrame", "other char photo");
  await expect422(await postVideo(a, { source: { kind: "character_photo", photoId: other.photoId }, endFrame: { kind: "character_photo", photoId: a.photoId } }), "endFrame", "reverse");
  // start = generated image, end = a photo of the same character: allowed
  const id = await createOk(a, { source: { kind: "generation_image", imageId: aImg.imageId }, endFrame: { kind: "character_photo", photoId: a.photoId } });
  await cancel(a, id);
});

test("deleted end sources: a deleted generation or photo is 404 at create", async () => {
  const g = await seedImage(a, { prompt: "to delete" });
  expect((await a.ctx.delete(`/api/v1/generations/${g.generationId}`)).status()).toBeLessThan(300);
  expect((await postVideo(a, { endFrame: { kind: "generation_image", imageId: g.imageId } })).status()).toBe(404);
  const p = await seedPhotoStatus(a, "accepted");
  expect((await a.ctx.delete(`/api/v1/characters/${a.charId}/photos/${p}`)).status()).toBeLessThan(300);
  expect((await postVideo(a, { endFrame: { kind: "character_photo", photoId: p } })).status()).toBe(404);
});

test("end photo not accepted (every non-accepted status) is 409 SOURCE_NOT_READY with the end-frame message", async () => {
  for (const s of ["pending_upload", "uploaded", "analyzing", "rejected"]) {
    const p = await seedPhotoStatus(a, s);
    const res = await postVideo(a, { endFrame: { kind: "character_photo", photoId: p } });
    const j = await res.json();
    expect(res.status(), `${s}: ${JSON.stringify(j)}`).toBe(409);
    expect(j.code).toBe("SOURCE_NOT_READY");
    expect(String(j.detail)).toMatch(/end frame/i);
  }
});

test("the end frame equal to the start is 422 - including an upper-case copy of the same id", async () => {
  await expect422(await postVideo(a, { endFrame: { kind: "character_photo", photoId: a.photoId } }), "endFrame", "same photo");
  await expect422(
    await postVideo(a, { source: { kind: "generation_image", imageId: aImg.imageId }, endFrame: { kind: "generation_image", imageId: aImg.imageId } }),
    "endFrame",
    "same image",
  );
  const before = await noRowsFor(a);
  const res = await createVideo(a, { endFrame: { kind: "character_photo", photoId: a.photoId.toUpperCase() } });
  if (res.status() === 202) await cancel(a, (await res.json()).id);
  expect(res.status(), `UPPER-case start id as the end frame: ${await res.text()}`).toBe(422);
  expect(await noRowsFor(a)).toBe(before);
});

// --------------------------------------------------------------------------------------- invalid combinations
test("every invalid camera / motion value is 422 on its own path", async () => {
  const cams: unknown[] = ["spin", "", null, "ZOOM_IN", " zoom_in", "zoom_in ", "zoom_in\n", "auto\u0000", 1, true, ["auto"], {}, "__proto__", "constructor", "toString", "dolly-in", "dolly in"];
  for (const camera of cams) await expect422(await postVideo(a, { camera }), "camera", `camera ${JSON.stringify(camera)}`);
  for (const motion of ["dolly_in", "static", "handheld", null, "", "ZOOM_IN"]) await expect422(await postVideo(a, { motion }), "motion", `motion ${JSON.stringify(motion)}`);
  await expect422(await postVideo(a, { camera: "zoom_in", motion: "zoom_in" }), "motion", "camera + motion (same)");
  await expect422(await postVideo(a, { camera: "dolly_in", motion: "auto" }), "motion", "camera + motion");
});

test("every invalid intensity is 422; the bounds 0 and 100 are stored exactly", async () => {
  const bad: unknown[] = [-1, 101, 50.5, "50", true, false, null, [], {}, 1e3, -0.5, 9007199254740993, "", 1e-7];
  for (const intensity of bad) await expect422(await postVideo(a, { intensity }), "intensity", `intensity ${JSON.stringify(intensity)}`);
  for (const intensity of [0, 100]) {
    const id = await createOk(a, { camera: "crash_zoom", intensity });
    expect((await videoRow(id)).settings).toEqual({ v: 1, camera: "crash_zoom", intensity });
    await cancel(a, id);
  }
});

test("every malformed endFrame is 422 on endFrame; null and absent mean no end frame", async () => {
  const bad: unknown[] = [
    [], "x", 5, true, false, 0, {}, { kind: "generation_image" }, { kind: "character_photo" },
    { kind: "generation_image", photoId: a.photoId }, { kind: "character_photo", imageId: aImg.imageId },
    { kind: "generation_image", imageId: aImg.imageId, generationId: aImg.generationId },
    { kind: "generation_image", imageId: aImg.imageId, storageKey: `u/${b.userId}/x.webp` },
    { kind: "video", imageId: aImg.imageId }, { kind: "GENERATION_IMAGE", imageId: aImg.imageId },
    { kind: "generation_image", imageId: "not-a-uuid" }, { kind: "generation_image", imageId: ` ${aImg.imageId}` },
    { kind: "generation_image", imageId: `${aImg.imageId}\n` }, [{ kind: "generation_image", imageId: aImg.imageId }],
  ];
  for (const endFrame of bad) await expect422(await postVideo(a, { endFrame }), "endFrame", `endFrame ${JSON.stringify(endFrame)}`);
  for (const data of [{ endFrame: null }, {}]) {
    const id = await createOk(a, data);
    expect((await videoRow(id)).settings).toEqual({ v: 1, camera: "auto", intensity: 50 });
    expect((await getVideo(a, id)).endFrame).toBeNull();
    await cancel(a, id);
  }
});

test("mass assignment: settings, end, v, storage keys and engine fields in the body are 422", async () => {
  for (const extra of [
    { settings: { v: 1, camera: "dolly_in", end: { kind: "generation_image", imageId: bImg.imageId } } },
    { end: { kind: "generation_image", imageId: bImg.imageId } },
    { v: 2 }, { engine: "ltx@1" }, { endStorageKey: `u/${b.userId}/x` }, { capabilities: { endFrame: true } },
  ]) {
    const res = await postVideo(a, extra);
    expect(res.status(), JSON.stringify(extra)).toBe(422);
  }
});

test("all 18 cameras: 202, stored camera, and the legacy motion column follows the mapping", async () => {
  for (const camera of ALL_CAMERAS) {
    const id = await createOk(a, { camera, intensity: 35 });
    const row = await videoRow(id);
    expect(row.motion, camera).toBe(MOTION[camera]);
    expect(row.settings, camera).toEqual({ v: 1, camera, intensity: 35 });
    const v = await getVideo(a, id);
    expect([v.camera, v.intensity, v.motion]).toEqual([camera, 35, MOTION[camera]]);
    await cancel(a, id);
  }
});

test("static with intensity 100 and an end frame photo: accepted, stored as sent", async () => {
  const g = await seedImage(a);
  const id = await createOk(a, { camera: "static", intensity: 100, endFrame: { kind: "generation_image", imageId: g.imageId } });
  expect((await videoRow(id)).settings).toEqual({ v: 1, camera: "static", intensity: 100, end: { kind: "generation_image", imageId: g.imageId, generationId: g.generationId } });
  await cancel(a, id);
});

// ------------------------------------------------------------------------------------- idempotency and caps
test("idempotency: a replay with another end frame, camera or even another user's image returns the original", async () => {
  const key = crypto.randomUUID();
  const g2 = await seedImage(a);
  const first = await createVideo(a, { camera: "dolly_in", intensity: 70, endFrame: { kind: "generation_image", imageId: aImg.imageId } }, { "Idempotency-Key": key });
  expect(first.status()).toBe(202);
  const id = (await first.json()).id;
  for (const body of [
    { camera: "whip_pan", intensity: 5, endFrame: { kind: "generation_image", imageId: g2.imageId } },
    { endFrame: { kind: "generation_image", imageId: bImg.imageId } },
    { endFrame: null },
  ]) {
    const r = await createVideo(a, body, { "Idempotency-Key": key });
    expect(r.status(), JSON.stringify(body)).toBe(200);
    const v = await r.json();
    expect(v.id).toBe(id);
    expect([v.camera, v.intensity, v.endFrame?.imageId]).toEqual(["dolly_in", 70, aImg.imageId]);
  }
  expect((await videoRow(id)).settings).toEqual({ v: 1, camera: "dolly_in", intensity: 70, end: { kind: "generation_image", imageId: aImg.imageId, generationId: aImg.generationId } });
  await cancel(a, id);
});

test("eight parallel posts with end frames and different keys: at most 2 rows (active cap), the rest 429", async () => {
  const before = await noRowsFor(a);
  const res = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      createVideo(a, { camera: ALL_CAMERAS[i], endFrame: { kind: "generation_image", imageId: aImg.imageId } }, { "Idempotency-Key": crypto.randomUUID() }),
    ),
  );
  const codes = res.map((r) => r.status()).sort();
  expect(codes.filter((c) => c === 202).length, codes.join(",")).toBe(2);
  expect(codes.filter((c) => c === 429).length).toBe(6);
  expect((await noRowsFor(a)) - before).toBe(2);
  for (const r of res) if (r.status() === 202) await cancel(a, (await r.json()).id);
});

test("daily cap: an end-frame video counts as one; the 11th of the day is 429 USER_DAILY_LIMIT", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "daily");
  const img = await seedImage(u);
  for (let i = 0; i < 9; i++) await seedVideo(u, { status: "succeeded", settings: { v: 1, camera: "handheld", intensity: 60 } });
  const tenth = await createVideo(u, { camera: "orbit_left", endFrame: { kind: "generation_image", imageId: img.imageId } });
  expect(tenth.status(), await tenth.text()).toBe(202);
  const eleventh = await postVideo(u, { camera: "orbit_left", endFrame: { kind: "generation_image", imageId: img.imageId } });
  expect(eleventh.status()).toBe(429);
  expect((await eleventh.json()).code).toBe("USER_DAILY_LIMIT");
});

// ------------------------------------------------------------------------------------------- the serializer
test("a tampered end pointing at another user's or character's image never shows it (ids and thumbnail null)", async () => {
  const other = await secondCharacter(a);
  const otherImg = await seedImage(a, { charId: other.charId });
  const cases: [string, unknown][] = [
    ["other user image", { v: 1, camera: "auto", intensity: 50, end: { kind: "generation_image", imageId: bImg.imageId, generationId: bImg.generationId } }],
    ["other user photo", { v: 1, camera: "auto", intensity: 50, end: { kind: "character_photo", photoId: b.photoId } }],
    ["other character image", { v: 1, camera: "auto", intensity: 50, end: { kind: "generation_image", imageId: otherImg.imageId } }],
    ["other character photo", { v: 1, camera: "auto", intensity: 50, end: { kind: "character_photo", photoId: other.photoId } }],
  ];
  for (const [label, settings] of cases) {
    const id = await seedVideo(a, { status: "failed", settings });
    const v = await getVideo(a, id);
    expect(v.endFrame, label).not.toBeNull();
    expect([v.endFrame!.imageId, v.endFrame!.photoId, v.endFrame!.generationId, v.endFrame!.thumbnailUrl], label).toEqual([null, null, null, null]);
    const list = await a.ctx.get(`/api/v1/videos?limit=50`);
    expect(list.status()).toBe(200);
    expect(await list.text()).not.toContain(b.userId);
  }
});

test("junk settings rows read with fallbacks, single and in the list - never a 500", async () => {
  const junk: unknown[] = [
    [], "x", 5, true, null, { camera: "spin", intensity: "x", end: 5 }, { camera: {}, intensity: 1e309 },
    { camera: "__proto__" }, { camera: "constructor", intensity: -1 }, { end: { kind: "generation_image", imageId: "nope" } },
    { end: { kind: "character_photo", photoId: a.photoId.toUpperCase() } }, { v: 99, camera: "handheld", intensity: 100 },
    JSON.parse('{"__proto__":{"camera":"dolly_in"},"intensity":50}'),
  ];
  for (const s of junk) {
    const id = await seedVideo(a, { status: "failed", motion: "pan_left" });
    await tamperSettings(id, s);
    const res = await a.ctx.get(`/api/v1/videos/${id}`);
    expect(res.status(), `settings ${JSON.stringify(s)}: ${await res.text()}`).toBe(200);
    const v = await res.json();
    expect(ALL_CAMERAS as readonly string[]).toContain(v.camera);
    expect(v.intensity).toBeGreaterThanOrEqual(0);
    expect(v.intensity).toBeLessThanOrEqual(100);
  }
  expect((await a.ctx.get("/api/v1/videos?limit=50")).status()).toBe(200);
});

test("deleting the end generation or end photo after create: the video still reads, ids and thumbnail null", async () => {
  const g = await seedImage(a, { prompt: "end gone" });
  const id1 = await createOk(a, { endFrame: { kind: "generation_image", imageId: g.imageId } });
  expect((await getVideo(a, id1)).endFrame?.thumbnailUrl).toBeTruthy();
  expect((await a.ctx.delete(`/api/v1/generations/${g.generationId}`)).status()).toBeLessThan(300);
  const v1 = await getVideo(a, id1);
  expect(v1.endFrame).toEqual({ kind: "generation_image", generationId: null, imageId: null, photoId: null, thumbnailUrl: null });
  await cancel(a, id1);

  const p = await addReferencePhoto(a.userId, a.charId);
  const id2 = await createOk(a, { endFrame: { kind: "character_photo", photoId: p } });
  expect((await a.ctx.delete(`/api/v1/characters/${a.charId}/photos/${p}`)).status()).toBeLessThan(300);
  const v2 = await getVideo(a, id2);
  expect(v2.endFrame).toEqual({ kind: "character_photo", generationId: null, imageId: null, photoId: null, thumbnailUrl: null });
  await cancel(a, id2);
});

// ------------------------------------------------------------------------------------------ capabilities
test("GET /videos/capabilities: 401 signed out, no-store, bounded shape, no host/worker data; not a video id", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  expect((await anon.get("/api/v1/videos/capabilities")).status()).toBe(401);
  await anon.dispose();
  const res = await a.ctx.get("/api/v1/videos/capabilities");
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"] ?? "").toContain("no-store");
  const c = await res.json();
  expect(Object.keys(c).sort()).toEqual(["aspects", "cameras", "durations", "endFrame", "engine", "intensity", "source"]);
  expect(c.cameras).toContain("auto");
  for (const cam of c.cameras) expect(ALL_CAMERAS as readonly string[]).toContain(cam);
  expect(JSON.stringify(c)).not.toMatch(/host|workerId|worker_id|local:/i);
  for (const m of ["POST", "PUT", "DELETE", "PATCH"] as const) {
    const r = await a.ctx.fetch("/api/v1/videos/capabilities", { method: m, data: {} });
    expect([404, 405], `${m}`).toContain(r.status());
  }
  // not swallowed by /videos/[videoId]: DELETE and cancel on "capabilities" are not video operations
  const cx = await a.ctx.post("/api/v1/videos/capabilities/cancel");
  expect([404, 405, 422]).toContain(cx.status());
});
