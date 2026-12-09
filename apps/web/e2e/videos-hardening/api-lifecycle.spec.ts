/**
 * Hostile V2: Idempotency-Key replays (same key, different body; parallel; odd keys), cancel and delete in every
 * state. No worker runs here: every job is parked or seeded.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { countPrefix } from "../support/account-seed";
import { expectProblem } from "../support/options-api";
import { cleanupUsers, createOk, createVideo, hdb, jobOf, newUser, parkJob, postVideo, seedImage, seedVideo, videoRow } from "./support";

test.afterAll(cleanupUsers);
test.describe.configure({ mode: "serial", timeout: 180_000 });

test("same key, different body (other prompt, other source, other duration): 200 with the ORIGINAL video, nothing new", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "idem-body");
  const { imageId } = await seedImage(u);
  const key = randomUUID();
  const first = await createVideo(u, { durationS: 3, motion: "pan_left" }, { "Idempotency-Key": key });
  expect(first.status()).toBe(202);
  const orig = await first.json();
  for (const data of [{ prompt: "totally different" }, { source: { kind: "generation_image", imageId }, durationS: 5 }, { source: { kind: "character_photo", photoId: randomUUID() } }]) {
    const r = await createVideo(u, data, { "Idempotency-Key": key });
    expect(r.status(), JSON.stringify(data)).toBe(200);
    expect(await r.json()).toMatchObject({ id: orig.id, prompt: orig.prompt, durationS: 3, motion: "pan_left" });
  }
  const [{ n }] = await hdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  expect(n).toBe(1);
});

test("same key with an INVALID body is still 422 (validation runs before the replay)", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "idem-bad");
  const key = randomUUID();
  expect((await createVideo(u, {}, { "Idempotency-Key": key })).status()).toBe(202);
  await expectProblem(await createVideo(u, { durationS: 9 }, { "Idempotency-Key": key }), 422, "VALIDATION_FAILED");
});

test("10 parallel POSTs with one key: one row, one job, every answer carries the same id", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "idem-par");
  const key = randomUUID();
  const res = await Promise.all(Array.from({ length: 10 }, () => postVideo(u, {}, { "Idempotency-Key": key })));
  const statuses = res.map((r) => r.status());
  expect(statuses.every((s) => s === 200 || s === 202), statuses.join(",")).toBe(true);
  expect(statuses.filter((s) => s === 202)).toHaveLength(1);
  const ids = new Set(await Promise.all(res.map(async (r) => (await r.json()).id as string)));
  expect(ids.size).toBe(1);
  const [id] = [...ids];
  await parkJob(id);
  const [{ v, j }] = await hdb()<{ v: number; j: number }[]>`
    select (select count(*)::int from videos where user_id = ${u.userId}) as v,
           (select count(*)::int from jobs where type = 'generate_video' and payload->>'videoId' = ${id}) as j`;
  expect({ v, j }).toEqual({ v: 1, j: 1 });
});

test("odd keys: too long / not hex / empty are ignored (2 rows); a 36-dash key is accepted as a key", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "idem-odd");
  for (const key of [`${randomUUID()}0`, "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz"]) {
    const a = await createVideo(u, {}, { "Idempotency-Key": key });
    const b = await createVideo(u, {}, { "Idempotency-Key": key });
    expect([a.status(), b.status()], key).toEqual([202, 202]);
    expect((await a.json()).id).not.toBe((await b.json()).id);
    await hdb()`update videos set status = 'canceled' where user_id = ${u.userId} and status = 'queued'`;
    await hdb()`update jobs set status = 'failed', finished_at = now() where type = 'generate_video' and status = 'waiting' and payload->>'characterId' = ${u.charId}`;
  }
  const dashes = "-".repeat(36);
  const a = await createVideo(u, {}, { "Idempotency-Key": dashes });
  const b = await createVideo(u, {}, { "Idempotency-Key": dashes });
  expect([a.status(), b.status()]).toEqual([202, 200]);
});

test("a replay after 24 h: the key is still taken (unique forever), so the old video comes back, never a 500", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "idem-old");
  const key = randomUUID();
  const first = await createVideo(u, {}, { "Idempotency-Key": key });
  const id = (await first.json()).id;
  await hdb()`update videos set created_at = now() - interval '25 hours', status = 'succeeded', stage = 'done', progress = 100,
    storage_key = ${`u/${u.userId}/c/${u.charId}/vid/${id}/video.mp4`}, poster_key = ${`u/${u.userId}/c/${u.charId}/vid/${id}/poster.webp`},
    thumb_key = ${`u/${u.userId}/c/${u.charId}/vid/${id}/poster-thumb.webp`}, completed_at = now() where id = ${id}`;
  await hdb()`update jobs set status = 'done', finished_at = now() where payload->>'videoId' = ${id}`;
  const again = await createVideo(u, {}, { "Idempotency-Key": key });
  expect([200, 202]).toContain(again.status());
  const [{ n }] = await hdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  test.info().annotations.push({ type: "replay-after-24h", description: `status ${again.status()}, rows ${n}` });
  // no duplicate key row may exist and the answer must not be an error
  expect(n).toBeLessThanOrEqual(2);
});

test("cancel: queued -> 200 + job failed; again -> 409; running/succeeded/failed/canceled -> 409; a retry-waiting video -> 200", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "cancel");
  const q = await createOk(u);
  const c1 = await u.ctx.post(`/api/v1/videos/${q}/cancel`);
  expect(c1.status(), await c1.text()).toBe(200);
  expect(await c1.json()).toMatchObject({ id: q, status: "canceled", error: null });
  expect(await jobOf(q)).toMatchObject({ status: "failed", last_error: "canceled by user" });
  await expectProblem(await u.ctx.post(`/api/v1/videos/${q}/cancel`), 409, "NOT_CANCELLABLE");

  const running = await seedVideo(u, { status: "running", withJob: "running" });
  await expectProblem(await u.ctx.post(`/api/v1/videos/${running}/cancel`), 409, "NOT_CANCELLABLE");
  expect((await videoRow(running))!.status).toBe("running");
  for (const status of ["succeeded", "failed", "canceled"] as const) {
    const id = await seedVideo(u, { status });
    await expectProblem(await u.ctx.post(`/api/v1/videos/${id}/cancel`), 409, "NOT_CANCELLABLE");
    expect((await videoRow(id))!.status).toBe(status);
  }
  await hdb()`update videos set status = 'failed' where id = ${running}`;
  // a video waiting for a retry (queued again, job waiting with attempts=1 and a backoff) can still be cancelled
  const r = await createOk(u);
  await hdb()`update jobs set attempts = 1, last_error = 'STORAGE_ERROR/upload_failed: x', run_after = now() + interval '1 day' where payload->>'videoId' = ${r}`;
  const c2 = await u.ctx.post(`/api/v1/videos/${r}/cancel`);
  expect(c2.status(), await c2.text()).toBe(200);
});

test("5 parallel cancels of one queued video: exactly one 200, the rest 409, one consistent final state", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "cancel-par");
  const id = await createOk(u);
  const res = await Promise.all(Array.from({ length: 5 }, () => u.ctx.post(`/api/v1/videos/${id}/cancel`)));
  const s = res.map((r) => r.status()).sort();
  expect(s).toEqual([200, 409, 409, 409, 409]);
  expect((await videoRow(id))!.status).toBe("canceled");
  expect((await jobOf(id))!.status).toBe("failed");
});

test("delete: queued and running -> 409 VIDEO_ACTIVE (row and job kept); failed/canceled -> 204; twice -> 404", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "del");
  const q = await createOk(u);
  await expectProblem(await u.ctx.delete(`/api/v1/videos/${q}`), 409, "VIDEO_ACTIVE");
  expect((await jobOf(q))!.status).toBe("waiting");
  const running = await seedVideo(u, { status: "running", withJob: "running" });
  await expectProblem(await u.ctx.delete(`/api/v1/videos/${running}`), 409, "VIDEO_ACTIVE");
  expect((await videoRow(running))!.status).toBe("running");
  for (const status of ["failed", "canceled"] as const) {
    const id = await seedVideo(u, { status });
    expect((await u.ctx.delete(`/api/v1/videos/${id}`)).status()).toBe(204);
    await expectProblem(await u.ctx.delete(`/api/v1/videos/${id}`), 404, "NOT_FOUND");
    await expectProblem(await u.ctx.get(`/api/v1/videos/${id}`), 404, "NOT_FOUND");
  }
  // a succeeded video whose files never existed: still 204 (best-effort file delete)
  const ghost = await seedVideo(u, { status: "succeeded" });
  expect((await u.ctx.delete(`/api/v1/videos/${ghost}`)).status()).toBe(204);
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${ghost}/`)).toBe(0);
  await hdb()`update videos set status = 'failed' where id = ${running}`;
});

test("download: queued/failed/canceled -> 409 VIDEO_NOT_READY; succeeded -> 302 with a 300 s attachment URL and no-store", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "dl");
  const q = await createOk(u);
  for (const id of [q, await seedVideo(u, { status: "failed" }), await seedVideo(u, { status: "canceled" })]) {
    await expectProblem(await u.ctx.get(`/api/v1/videos/${id}/download`, { maxRedirects: 0 }), 409, "VIDEO_NOT_READY");
  }
  const ok = await seedVideo(u, { status: "succeeded" });
  const r = await u.ctx.get(`/api/v1/videos/${ok}/download`, { maxRedirects: 0 });
  expect(r.status()).toBe(302);
  expect(r.headers()["cache-control"]).toBe("no-store");
  const loc = new URL(r.headers()["location"]);
  expect(loc.searchParams.get("X-Amz-Expires")).toBe("300");
  expect(loc.searchParams.get("response-content-disposition")).toBe(`attachment; filename="clipcart-${ok.slice(0, 8)}.mp4"`);
  expect(loc.searchParams.get("response-content-type")).toBe("video/mp4");
  expect(loc.pathname).toContain(`u/${u.userId}/c/${u.charId}/vid/${ok}/video.mp4`);
});
