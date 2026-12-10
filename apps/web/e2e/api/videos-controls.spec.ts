/**
 * Video controls API (V3): camera, intensity and end frame on POST /videos, their read-back, the end frame's ownership,
 * readiness and same-character rules, idempotency and caps with an end frame, and GET /videos/capabilities.
 * Users are e2e-v3-*@test.clipcart.local (removed by exact email). Every created job is parked (support/videos.ts),
 * so no live worker runs it.
 *
 * Precondition: the assertions on V3 options need the capabilities to include them, i.e. no pre-V3 video worker online
 * (its heartbeat narrows the capabilities to the five motions). Stop the live worker or update it to V3 first.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expect422, expectProblem } from "../support/options-api";
import { addReferencePhoto } from "../support/seed";
import {
  type ApiVideo,
  type VidUser,
  addPhoto,
  cleanupVidUsers,
  createVideo,
  newVidUser,
  seedImage,
  seedPhoto,
  seedVideo,
  vdb,
} from "../support/videos";

test.afterAll(cleanupVidUsers);
test.describe.configure({ mode: "serial", timeout: 240_000 });

const V3 = { prefix: "e2e-v3" };
const user = (pw: Parameters<typeof newVidUser>[0], baseURL: string, tag: string) => newVidUser(pw, baseURL, tag, V3);

async function settingsOf(id: string) {
  const [row] = await vdb()<{ motion: string; settings: Record<string, unknown> }[]>`select motion, settings from videos where id = ${id}`;
  return row;
}

async function otherCharacter(u: VidUser, name: string): Promise<{ charId: string; photoId: string }> {
  let c = await u.ctx.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } });
  for (let i = 0; i < 10 && c.status() === 429; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    c = await u.ctx.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } });
  }
  expect(c.status(), await c.text()).toBe(201);
  const charId = (await c.json()).id as string;
  return { charId, photoId: await addReferencePhoto(u.userId, charId) };
}

test("capabilities: 401 signed out; 200 no-store with the full set when no V3-narrowing worker is online", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  await expectProblem(await anon.get("/api/v1/videos/capabilities"), 401, "UNAUTHENTICATED");
  await anon.dispose();

  const u = await user(playwright, baseURL!, "caps");
  const res = await u.ctx.get("/api/v1/videos/capabilities");
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toBe("no-store");
  const caps = await res.json();
  expect(Object.keys(caps).sort()).toEqual(["aspects", "cameras", "durations", "endFrame", "engine", "intensity", "source"]);
  expect(JSON.stringify(caps)).not.toMatch(/"host"|"workerId"|worker_id/);
  expect(caps.cameras).toContain("auto");
  expect(typeof caps.intensity === "boolean" && typeof caps.endFrame === "boolean").toBe(true);
  expect(["worker", "default"]).toContain(caps.source);
  // Fail fast with a clear reason instead of 20 confusing 422s.
  expect(caps.endFrame && caps.cameras.includes("dolly_in"), "A V2 video worker is running: update or stop it").toBe(true);
});

test("camera + intensity + end frame image: 202, the read-back shape, settings v1 and the mapped motion", async ({ playwright, baseURL }) => {
  const u = await user(playwright, baseURL!, "end");
  const start = await seedImage(u, "start");
  const end = await seedImage(u, "end");
  const res = await createVideo(u, {
    source: { kind: "generation_image", imageId: start.imageId },
    camera: "dolly_in",
    intensity: 70,
    endFrame: { kind: "generation_image", imageId: end.imageId },
    durationS: 3,
    aspect: "square",
  });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiVideo;
  expect(v).toMatchObject({ camera: "dolly_in", intensity: 70, motion: "zoom_in" });
  expect(v.endFrame).toMatchObject({ kind: "generation_image", generationId: end.generationId, imageId: end.imageId, photoId: null });
  expect(v.endFrame!.thumbnailUrl).toMatch(/^https?:\/\//);
  expect(await settingsOf(v.id)).toEqual({
    motion: "zoom_in",
    settings: { v: 1, camera: "dolly_in", intensity: 70, end: { kind: "generation_image", imageId: end.imageId, generationId: end.generationId } },
  });
  // GET and the list read the same
  const one = (await (await u.ctx.get(`/api/v1/videos/${v.id}`)).json()) as ApiVideo;
  expect(one).toMatchObject({ camera: "dolly_in", intensity: 70, endFrame: { imageId: end.imageId } });
  const list = (await (await u.ctx.get("/api/v1/videos")).json()).data as ApiVideo[];
  expect(list.find((x) => x.id === v.id)).toMatchObject({ camera: "dolly_in", endFrame: { imageId: end.imageId } });

  // deleting the end generation (no worker ran yet): the video stays, its end ids and thumbnail read null
  expect((await u.ctx.delete(`/api/v1/generations/${end.generationId}`)).status()).toBe(204);
  const after = (await (await u.ctx.get(`/api/v1/videos/${v.id}`)).json()) as ApiVideo;
  expect(after.status).toBe("queued");
  expect(after.endFrame).toEqual({ kind: "generation_image", generationId: null, imageId: null, photoId: null, thumbnailUrl: null });
});

test("an end frame photo (a second accepted photo): 202 with the photo kind", async ({ playwright, baseURL }) => {
  const u = await user(playwright, baseURL!, "endph");
  const second = await addPhoto(u);
  const res = await createVideo(u, { camera: "orbit_left", endFrame: { kind: "character_photo", photoId: second } });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiVideo;
  expect(v).toMatchObject({ camera: "orbit_left", intensity: 50, motion: "pan_left", endFrame: { kind: "character_photo", photoId: second, imageId: null } });
  expect(v.endFrame!.thumbnailUrl).toMatch(/^https?:\/\//);
  expect((await settingsOf(v.id)).settings).toEqual({ v: 1, camera: "orbit_left", intensity: 50, end: { kind: "character_photo", photoId: second } });
});

test("a V2 body (motion only) still works: camera = motion, intensity 50, settings v1", async ({ playwright, baseURL }) => {
  const u = await user(playwright, baseURL!, "v2body");
  const res = await createVideo(u, { motion: "pan_right" });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiVideo;
  expect(v).toMatchObject({ motion: "pan_right", camera: "pan_right", intensity: 50, endFrame: null });
  expect((await settingsOf(v.id)).settings).toEqual({ v: 1, camera: "pan_right", intensity: 50 });
  // and nothing at all: auto at 50
  const d = (await (await createVideo(u)).json()) as ApiVideo;
  expect(d).toMatchObject({ motion: "auto", camera: "auto", intensity: 50, endFrame: null });
});

test("schema 422s over HTTP, each with its errors[].path", async ({ playwright, baseURL }) => {
  const u = await user(playwright, baseURL!, "s422");
  const cases: [Record<string, unknown>, string][] = [
    [{ camera: "spin" }, "camera"],
    [{ camera: "" }, "camera"],
    [{ camera: null }, "camera"],
    [{ camera: "ZOOM_IN" }, "camera"],
    [{ camera: "zoom_in " }, "camera"],
    [{ camera: "dolly_in", motion: "zoom_in" }, "motion"],
    [{ intensity: -1 }, "intensity"],
    [{ intensity: 101 }, "intensity"],
    [{ intensity: 50.5 }, "intensity"],
    [{ intensity: "50" }, "intensity"],
    [{ intensity: true }, "intensity"],
    [{ intensity: null }, "intensity"],
    [{ endFrame: { kind: "generation_image", photoId: randomUUID() } }, "endFrame"],
    [{ endFrame: { kind: "character_photo", photoId: randomUUID(), extra: 1 } }, "endFrame"],
    [{ endFrame: [randomUUID()] }, "endFrame"],
    [{ endFrame: { kind: "character_photo", photoId: u.photoId } }, "endFrame"], // the start image itself
  ];
  for (const [data, path] of cases) {
    const body = await expect422(await createVideo(u, data), path);
    expect(body.errors.every((e) => e.path.startsWith(path)), JSON.stringify({ data, errors: body.errors })).toBe(true);
  }
  const same = await expect422(await createVideo(u, { endFrame: { kind: "character_photo", photoId: u.photoId } }), "endFrame");
  expect(same.errors[0].message).toBe("Pick a different image for the end frame.");
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  expect(n).toBe(0);
});

test("end frame ownership: another user's image or photo and a random id are 404; another character is 422", async ({ playwright, baseURL }) => {
  const owner = await user(playwright, baseURL!, "eown");
  const other = await user(playwright, baseURL!, "eoth");
  const { imageId } = await seedImage(owner);
  for (const endFrame of [
    { kind: "generation_image", imageId },
    { kind: "character_photo", photoId: owner.photoId },
    { kind: "generation_image", imageId: randomUUID() },
    { kind: "character_photo", photoId: randomUUID() },
  ]) {
    const body = await expectProblem(await createVideo(other, { endFrame }), 404, "NOT_FOUND");
    expect(body.detail).toMatch(/^End frame (image|photo) does not exist\.$/);
  }
  // same user, another character: 422 on endFrame (only after the ownership check passed)
  const second = await otherCharacter(owner, `V3 other ${Date.now()}`);
  for (const endFrame of [{ kind: "character_photo", photoId: second.photoId }, { kind: "generation_image", imageId: (await seedImage(owner, "x", { charId: second.charId })).imageId }]) {
    const body = await expect422(await createVideo(owner, { endFrame }), "endFrame");
    expect(body.errors).toEqual([{ path: "endFrame", message: "The end frame must show the same character." }]);
  }
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id in (${owner.userId}, ${other.userId})`;
  expect(n).toBe(0);
});

test("an end frame photo that is not accepted is 409 SOURCE_NOT_READY with the end frame message", async ({ playwright, baseURL }) => {
  const u = await user(playwright, baseURL!, "e409");
  for (const status of ["pending_upload", "rejected"]) {
    const pid = await seedPhoto(u, status);
    const body = await expectProblem(await createVideo(u, { endFrame: { kind: "character_photo", photoId: pid } }), 409, "SOURCE_NOT_READY");
    expect(body.detail).toBe("Only photos that passed the face check can be used as the end frame.");
  }
});

test("idempotency with an end frame: a replay with another end frame returns the original; 5 parallel posts make one row", async ({ playwright, baseURL }) => {
  const u = await user(playwright, baseURL!, "eidem");
  const a = await addPhoto(u);
  const b = await addPhoto(u);
  const key = randomUUID();
  const first = await createVideo(u, { camera: "crane_up", endFrame: { kind: "character_photo", photoId: a } }, { "Idempotency-Key": key });
  expect(first.status()).toBe(202);
  const id = (await first.json()).id as string;
  const replay = await createVideo(u, { camera: "static", endFrame: { kind: "character_photo", photoId: b } }, { "Idempotency-Key": key });
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toMatchObject({ id, camera: "crane_up", endFrame: { photoId: a } });

  const u2 = await user(playwright, baseURL!, "epar");
  const p = await addPhoto(u2);
  const key2 = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 5 }, () => createVideo(u2, { camera: "handheld", intensity: 90, endFrame: { kind: "character_photo", photoId: p } }, { "Idempotency-Key": key2 })),
  );
  const statuses = results.map((r) => r.status()).sort();
  expect(statuses.filter((s) => s === 202)).toHaveLength(1);
  expect(statuses.every((s) => s === 200 || s === 202)).toBe(true);
  const ids = new Set(await Promise.all(results.map(async (r) => (await r.json()).id)));
  expect(ids.size).toBe(1);
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u2.userId}`;
  expect(n).toBe(1);
});

test("caps: an end-frame video counts as one; the third active one is 429 USER_QUEUE_LIMIT", async ({ playwright, baseURL }) => {
  const u = await user(playwright, baseURL!, "ecap");
  const p = await addPhoto(u);
  const ef = { endFrame: { kind: "character_photo", photoId: p } };
  expect((await createVideo(u, ef)).status()).toBe(202);
  expect((await createVideo(u, ef)).status()).toBe(202);
  await expectProblem(await createVideo(u, ef), 429, "USER_QUEUE_LIMIT");
});

test("seeded rows: a V2 row reads camera = motion; junk settings read with fallbacks, never a 500", async ({ playwright, baseURL }) => {
  const u = await user(playwright, baseURL!, "eseed");
  const v2 = await seedVideo(u, { motion: "pan_left" });
  expect(await (await u.ctx.get(`/api/v1/videos/${v2}`)).json()).toMatchObject({ motion: "pan_left", camera: "pan_left", intensity: 50, endFrame: null });
  const junk = await seedVideo(u, { motion: "zoom_out", settings: { camera: "spin", intensity: "x", end: 5 } });
  const res = await u.ctx.get(`/api/v1/videos/${junk}`);
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({ camera: "zoom_out", intensity: 50, endFrame: null });
  // a tampered end id that is not this user's reads as a deleted end frame (no thumbnail of someone else's image)
  const other = await user(playwright, baseURL!, "eseed2");
  const { imageId, generationId } = await seedImage(other);
  const stolen = await seedVideo(u, { settings: { v: 1, camera: "auto", intensity: 50, end: { kind: "generation_image", imageId, generationId } } });
  expect((await (await u.ctx.get(`/api/v1/videos/${stolen}`)).json()).endFrame).toEqual({
    kind: "generation_image",
    generationId: null,
    imageId: null,
    photoId: null,
    thumbnailUrl: null,
  });
  expect((await u.ctx.get("/api/v1/videos")).status()).toBe(200);
});
