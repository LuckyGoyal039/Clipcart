/**
 * Video API (V2): create from an image or a photo, ownership (404 never 403), auth, idempotency, cancel, delete,
 * download and the list. Every created job is parked (support/videos.ts), so no live worker runs it.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import {
  PROMPT,
  type ApiVideo,
  cleanupVidUsers,
  createVideo,
  jobOf,
  newVidUser,
  seedImage,
  seedPhoto,
  seedVideo,
  vdb,
} from "../support/videos";
import { countPrefix } from "../support/account-seed";

test.afterAll(cleanupVidUsers);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("create from your own generation image: 202, Location, the full shape and the job", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "img");
  const { generationId, imageId } = await seedImage(u);
  const res = await createVideo(u, { source: { kind: "generation_image", imageId }, durationS: 3, motion: "zoom_out", aspect: "square", seed: 7 });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiVideo;
  expect(res.headers()["location"]).toBe(`/api/v1/videos/${v.id}`);
  expect(v.id).toMatch(UUID);
  expect(v).toMatchObject({
    status: "queued",
    stage: "queued",
    progress: 0,
    characterId: u.charId,
    prompt: PROMPT,
    durationS: 3,
    motion: "zoom_out",
    aspect: "square",
    seed: 7,
    video: null,
    engine: null,
    error: null,
    source: { kind: "generation_image", generationId, imageId, photoId: null },
  });
  expect(typeof v.source.thumbnailUrl).toBe("string");
  expect(Number.isInteger(v.queuePosition) && v.queuePosition! >= 1).toBe(true);
  const [job] = await vdb()<{ type: string; status: string; payload: Record<string, string> }[]>`
    select type, status, payload from jobs where payload->>'videoId' = ${v.id}`;
  expect(job).toEqual({ type: "generate_video", status: "waiting", payload: { videoId: v.id, characterId: u.charId } });
  const [row] = await vdb()<{ source_storage_key: string }[]>`select source_storage_key from videos where id = ${v.id}`;
  expect(row.source_storage_key).toBe(`u/${u.userId}/c/${u.charId}/gen/${generationId}/0.webp`);
});

test("create from an accepted photo: 202 with defaults; a pending_upload or rejected photo is 409 SOURCE_NOT_READY", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "photo");
  const res = await createVideo(u);
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiVideo;
  expect(v).toMatchObject({ durationS: 4, motion: "auto", aspect: "source", source: { kind: "character_photo", photoId: u.photoId, imageId: null, generationId: null } });
  expect(Number.isSafeInteger(v.seed) && v.seed >= 0 && v.seed < 2 ** 52).toBe(true);
  for (const status of ["pending_upload", "rejected", "uploaded", "analyzing"]) {
    const pid = await seedPhoto(u, status);
    const body = await expectProblem(await createVideo(u, { source: { kind: "character_photo", photoId: pid } }), 409, "SOURCE_NOT_READY");
    expect(body.detail).toBe("Only photos that passed the face check can be animated.");
  }
});

test("another user's image, photo or video is 404 on create, GET, DELETE, cancel and download", async ({ playwright, baseURL }) => {
  const owner = await newVidUser(playwright, baseURL!, "own");
  const other = await newVidUser(playwright, baseURL!, "oth");
  const { imageId } = await seedImage(owner);
  await expectProblem(await createVideo(other, { source: { kind: "generation_image", imageId } }), 404, "NOT_FOUND");
  await expectProblem(await createVideo(other, { source: { kind: "character_photo", photoId: owner.photoId } }), 404, "NOT_FOUND");
  await expectProblem(await createVideo(other, { source: { kind: "generation_image", imageId: randomUUID() } }), 404, "NOT_FOUND");
  const vid = await seedVideo(owner, { status: "succeeded" });
  const queued = (await (await createVideo(owner)).json()).id as string;
  for (const id of [vid, queued]) {
    await expectProblem(await other.ctx.get(`/api/v1/videos/${id}`), 404, "NOT_FOUND");
    await expectProblem(await other.ctx.delete(`/api/v1/videos/${id}`), 404, "NOT_FOUND");
    await expectProblem(await other.ctx.post(`/api/v1/videos/${id}/cancel`), 404, "NOT_FOUND");
    await expectProblem(await other.ctx.get(`/api/v1/videos/${id}/download`, { maxRedirects: 0 }), 404, "NOT_FOUND");
  }
  const list = (await (await other.ctx.get("/api/v1/videos")).json()) as { data: ApiVideo[] };
  expect(list.data).toEqual([]);
  // a malformed id is 404 too (not 422/500)
  await expectProblem(await owner.ctx.get("/api/v1/videos/not-a-uuid"), 404, "NOT_FOUND");
  // the owner still sees both
  expect((await owner.ctx.get(`/api/v1/videos/${vid}`)).status()).toBe(200);
});

test("signed out: 401 everywhere", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  const id = randomUUID();
  const calls = [
    anon.get("/api/v1/videos"),
    anon.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId: id }, prompt: "x" } }),
    anon.get(`/api/v1/videos/${id}`),
    anon.delete(`/api/v1/videos/${id}`),
    anon.post(`/api/v1/videos/${id}/cancel`),
    anon.get(`/api/v1/videos/${id}/download`, { maxRedirects: 0 }),
  ];
  for (const res of await Promise.all(calls)) await expectProblem(res, 401, "UNAUTHENTICATED");
  await anon.dispose();
});

test("validation: 422 VALIDATION_FAILED with per-field errors", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "val");
  const bad: [Record<string, unknown>, string][] = [
    [{ durationS: 6 }, "durationS"],
    [{ durationS: "5" }, "durationS"],
    [{ motion: "spin" }, "motion"],
    [{ aspect: "cinema" }, "aspect"],
    [{ prompt: "" }, "prompt"],
    [{ prompt: "a".repeat(501) }, "prompt"],
    [{ prompt: "   " }, "prompt"],
    [{ source: { kind: "generation_image", imageId: randomUUID(), photoId: randomUUID() } }, "source"],
    [{ fps: 60 }, ""],
  ];
  for (const [data, path] of bad) {
    const res = await createVideo(u, data);
    const body = await expectProblem(res, 422, "VALIDATION_FAILED");
    expect(body.errors.map((e: { path: string }) => e.path), JSON.stringify(data)).toContain(path);
  }
  const res = await u.ctx.post("/api/v1/videos", { data: "not json", headers: { "Content-Type": "application/json" } });
  await expectProblem(res, 422, "VALIDATION_FAILED");
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  expect(n).toBe(0);
});

test("idempotency: a replay is 200 with the same video; 5 parallel requests make one row and one job; a malformed key is ignored", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "idem");
  const key = randomUUID().toUpperCase();
  const first = await createVideo(u, {}, { "Idempotency-Key": key });
  expect(first.status()).toBe(202);
  const id = (await first.json()).id;
  const again = await createVideo(u, { prompt: "a different body" }, { "Idempotency-Key": key.toLowerCase() });
  expect(again.status()).toBe(200);
  expect((await again.json()).id).toBe(id);

  const k2 = randomUUID();
  const ress = await Promise.all(Array.from({ length: 5 }, () => u.ctx.post("/api/v1/videos", {
    data: { source: { kind: "character_photo", photoId: u.photoId }, prompt: PROMPT },
    headers: { "Idempotency-Key": k2 },
  })));
  const statuses = ress.map((r) => r.status()).sort();
  // 1 x 202 and 4 x 200, or a 429 when the cap (2 active) was already reached by the first video: never 2 rows
  const ids = new Set(await Promise.all(ress.filter((r) => r.ok()).map(async (r) => (await r.json()).id)));
  expect(ids.size).toBe(1);
  expect(statuses.filter((s) => s === 202).length).toBe(1);
  const vid2 = [...ids][0] as string;
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from jobs where payload->>'videoId' = ${vid2}`;
  expect(n).toBe(1);
  await vdb()`update jobs set run_after = now() + interval '1 day' where payload->>'videoId' = ${vid2} and status = 'waiting'`;

  // malformed keys are ignored: no replay, a new row (cancel the earlier ones first to stay under the cap)
  for (const v of [id, vid2]) expect((await u.ctx.post(`/api/v1/videos/${v}/cancel`)).status()).toBe(200);
  const m1 = await createVideo(u, {}, { "Idempotency-Key": "not-a-uuid" });
  const m2 = await createVideo(u, {}, { "Idempotency-Key": "not-a-uuid" });
  expect([m1.status(), m2.status()]).toEqual([202, 202]);
  expect((await m1.json()).id).not.toBe((await m2.json()).id);
  const [{ k }] = await vdb()<{ k: number }[]>`select count(*)::int as k from videos where user_id = ${u.userId} and idempotency_key is null`;
  expect(k).toBe(2);
});

test("cancel: queued -> 200 canceled and the job failed 'canceled by user'; again -> 409; running -> 409", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "cancel");
  const id = (await (await createVideo(u)).json()).id as string;
  const res = await u.ctx.post(`/api/v1/videos/${id}/cancel`);
  expect(res.status(), await res.text()).toBe(200);
  expect((await res.json()).status).toBe("canceled");
  expect(await jobOf(id)).toMatchObject({ status: "failed", last_error: "canceled by user" });
  await expectProblem(await u.ctx.post(`/api/v1/videos/${id}/cancel`), 409, "NOT_CANCELLABLE");
  const running = await seedVideo(u, { status: "running" });
  await expectProblem(await u.ctx.post(`/api/v1/videos/${running}/cancel`), 409, "NOT_CANCELLABLE");
  // a queued row whose job a worker holds (no waiting job) cannot be cancelled either
  const orphanQueued = await seedVideo(u, { status: "queued" });
  await expectProblem(await u.ctx.post(`/api/v1/videos/${orphanQueued}/cancel`), 409, "NOT_CANCELLABLE");
});

test("delete: active -> 409 VIDEO_ACTIVE; finished -> 204 and nothing left under the video prefix", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "del");
  const queued = (await (await createVideo(u)).json()).id as string;
  await expectProblem(await u.ctx.delete(`/api/v1/videos/${queued}`), 409, "VIDEO_ACTIVE");
  const running = await seedVideo(u, { status: "running" });
  await expectProblem(await u.ctx.delete(`/api/v1/videos/${running}`), 409, "VIDEO_ACTIVE");
  const done = await seedVideo(u, { status: "succeeded" });
  const { putObject } = await import("../support/account-seed");
  const prefix = `u/${u.userId}/c/${u.charId}/vid/${done}/`;
  await putObject(prefix + "video.mp4");
  await putObject(prefix + "poster.webp");
  expect(await countPrefix(prefix)).toBe(2);
  const res = await u.ctx.delete(`/api/v1/videos/${done}`);
  expect(res.status()).toBe(204);
  expect(await countPrefix(prefix)).toBe(0);
  expect((await u.ctx.get(`/api/v1/videos/${done}`)).status()).toBe(404);
  for (const status of ["failed", "canceled"] as const) {
    const id = await seedVideo(u, { status });
    expect((await u.ctx.delete(`/api/v1/videos/${id}`)).status()).toBe(204);
  }
});

test("download: succeeded -> 302 to an attachment URL, not cached; queued -> 409 VIDEO_NOT_READY", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "dl");
  const done = await seedVideo(u, { status: "succeeded" });
  const res = await u.ctx.get(`/api/v1/videos/${done}/download`, { maxRedirects: 0 });
  expect(res.status()).toBe(302);
  expect(res.headers()["cache-control"]).toBe("no-store");
  const loc = new URL(res.headers()["location"]);
  expect(loc.searchParams.get("response-content-disposition")).toBe(`attachment; filename="clipcart-${done.slice(0, 8)}.mp4"`);
  expect(loc.searchParams.get("response-content-type")).toBe("video/mp4");
  expect(Number(loc.searchParams.get("X-Amz-Expires"))).toBe(300);
  expect(loc.pathname).toContain(`/u/${u.userId}/c/${u.charId}/vid/${done}/video.mp4`);
  const queued = (await (await createVideo(u)).json()).id as string;
  await expectProblem(await u.ctx.get(`/api/v1/videos/${queued}/download`, { maxRedirects: 0 }), 409, "VIDEO_NOT_READY");
  const failed = await seedVideo(u, { status: "failed" });
  await expectProblem(await u.ctx.get(`/api/v1/videos/${failed}/download`, { maxRedirects: 0 }), 409, "VIDEO_NOT_READY");
});

test("list: newest first, status and character filters, cursor pages, failed error shape", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "list");
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push(await seedVideo(u, { status: i % 2 ? "failed" : "succeeded", createdAt: new Date(Date.now() - (5 - i) * 60_000) }));
  const page1 = await u.ctx.get("/api/v1/videos?limit=2");
  expect(page1.status()).toBe(200);
  const p1 = (await page1.json()) as { data: ApiVideo[]; nextCursor: string | null };
  expect(p1.data.map((v) => v.id)).toEqual([ids[4], ids[3]]);
  expect(p1.nextCursor).toBeTruthy();
  const p2 = (await (await u.ctx.get(`/api/v1/videos?limit=2&cursor=${p1.nextCursor}`)).json()) as { data: ApiVideo[]; nextCursor: string | null };
  expect(p2.data.map((v) => v.id)).toEqual([ids[2], ids[1]]);
  const p3 = (await (await u.ctx.get(`/api/v1/videos?limit=2&cursor=${p2.nextCursor}`)).json()) as { data: ApiVideo[]; nextCursor: string | null };
  expect(p3.data.map((v) => v.id)).toEqual([ids[0]]);
  expect(p3.nextCursor).toBeNull();

  const failed = (await (await u.ctx.get("/api/v1/videos?status=failed")).json()) as { data: ApiVideo[] };
  expect(failed.data.map((v) => v.id)).toEqual([ids[3], ids[1]]);
  expect(failed.data[0].error).toEqual({ code: "INTERNAL", message: "Seeded failure.", retryable: false });
  const done = (await (await u.ctx.get("/api/v1/videos?status=succeeded")).json()) as { data: ApiVideo[] };
  expect(done.data).toHaveLength(3);
  expect(done.data[0].video).toMatchObject({ width: 768, height: 768, fps: 24, durationMs: 3000, contentType: "video/mp4" });
  expect(done.data[0].queuePosition).toBeNull();
  const byChar = (await (await u.ctx.get(`/api/v1/videos?characterId=${u.charId}`)).json()) as { data: ApiVideo[] };
  expect(byChar.data).toHaveLength(5);
  const none = (await (await u.ctx.get(`/api/v1/videos?characterId=${randomUUID()}`)).json()) as { data: ApiVideo[] };
  expect(none.data).toEqual([]);
  await expectProblem(await u.ctx.get("/api/v1/videos?status=done"), 422, "VALIDATION_FAILED");
  await expectProblem(await u.ctx.get("/api/v1/videos?cursor=garbage"), 422, "VALIDATION_FAILED");
});

test("cancel of a video waiting for a retry removes the files an earlier attempt left", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "cancelfiles");
  const id = (await (await createVideo(u)).json()).id as string;
  // the first attempt failed after uploading the mp4: the job waits for its retry, the video is queued again
  await vdb()`update jobs set attempts = 1, last_error = 'STORAGE_ERROR/upload_failed: x' where payload->>'videoId' = ${id}`;
  const { putObject } = await import("../support/account-seed");
  const prefix = `u/${u.userId}/c/${u.charId}/vid/${id}/`;
  await putObject(prefix + "video.mp4");
  expect(await countPrefix(prefix)).toBe(1);
  const res = await u.ctx.post(`/api/v1/videos/${id}/cancel`);
  expect(res.status(), await res.text()).toBe(200);
  expect(await countPrefix(prefix)).toBe(0);
});
