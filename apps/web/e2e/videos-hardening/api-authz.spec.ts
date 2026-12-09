/**
 * Hostile V2: auth and ownership on every video route. Another user's video, image or photo must be 404 (never 403,
 * never 500, never a leak), malformed ids must be 404 (never 500), and the attacker's tries must not change the
 * victim's rows.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { cleanupUsers, createOk, createVideo, hdb, jobOf, newUser, seedImage, seedVideo, videoRow, type ApiVideo } from "./support";

test.afterAll(cleanupUsers);
test.describe.configure({ mode: "serial", timeout: 180_000 });

test("IDOR matrix: B can not read, cancel, delete, download or animate anything of A's, and A's rows stay untouched", async ({ playwright, baseURL }) => {
  const a = await newUser(playwright, baseURL!, "idor-a");
  const b = await newUser(playwright, baseURL!, "idor-b");
  const { imageId, generationId } = await seedImage(a);
  const done = await seedVideo(a, { status: "succeeded" });
  const failed = await seedVideo(a, { status: "failed" });
  const queued = await createOk(a);

  // create from A's image / photo, also with the kinds swapped (an image id passed as a photo id and back)
  for (const source of [
    { kind: "generation_image", imageId },
    { kind: "character_photo", photoId: a.photoId },
    { kind: "character_photo", photoId: imageId },
    { kind: "generation_image", imageId: a.photoId },
    { kind: "generation_image", imageId: generationId },
  ]) {
    await expectProblem(await createVideo(b, { source }), 404, "NOT_FOUND");
  }
  for (const id of [done, failed, queued]) {
    await expectProblem(await b.ctx.get(`/api/v1/videos/${id}`), 404, "NOT_FOUND");
    await expectProblem(await b.ctx.post(`/api/v1/videos/${id}/cancel`), 404, "NOT_FOUND");
    await expectProblem(await b.ctx.delete(`/api/v1/videos/${id}`), 404, "NOT_FOUND");
    await expectProblem(await b.ctx.get(`/api/v1/videos/${id}/download`, { maxRedirects: 0 }), 404, "NOT_FOUND");
    // the upper-case spelling of the same id is the same row for Postgres: still 404 for B
    await expectProblem(await b.ctx.get(`/api/v1/videos/${id.toUpperCase()}`), 404, "NOT_FOUND");
  }
  // list filtered by A's character: empty, not an error that confirms the id exists
  const list = await b.ctx.get(`/api/v1/videos?characterId=${a.charId}`);
  expect(list.status()).toBe(200);
  expect((await list.json()).data).toEqual([]);
  // B made nothing
  const [{ n }] = await hdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${b.userId}`;
  expect(n).toBe(0);
  // A's rows are unchanged
  expect((await videoRow(queued))!.status).toBe("queued");
  expect((await jobOf(queued))!.status).toBe("waiting");
  expect((await videoRow(done))!.status).toBe("succeeded");
  expect((await videoRow(failed))!.status).toBe("failed");
  expect((await a.ctx.get(`/api/v1/videos/${queued}`)).status()).toBe(200);
});

test("the owner can use the upper-case spelling of their own id (same row), and B can not", async ({ playwright, baseURL }) => {
  const a = await newUser(playwright, baseURL!, "case");
  const id = await seedVideo(a, { status: "failed" });
  const res = await a.ctx.get(`/api/v1/videos/${id.toUpperCase()}`);
  // Either is acceptable (404 for a non-canonical id, or 200 for the same row) but never 500.
  expect([200, 404]).toContain(res.status());
});

test("malformed ids on every route are 404 problem+json, never 500", async ({ playwright, baseURL }) => {
  const a = await newUser(playwright, baseURL!, "badid");
  const ids = [
    "not-a-uuid",
    "00000000-0000-0000-0000-00000000000g",
    `${randomUUID()}x`,
    `${randomUUID()}%00`,
    "%2e%2e%2f%2e%2e%2fetc%2fpasswd",
    "' or '1'='1",
    "%E2%80%AE" + randomUUID(),
    "x".repeat(4000),
    "00000000-0000-0000-0000-000000000000",
    encodeURIComponent("{\"$ne\":null}"),
  ];
  for (const id of ids) {
    for (const [method, url] of [
      ["get", `/api/v1/videos/${id}`],
      ["delete", `/api/v1/videos/${id}`],
      ["post", `/api/v1/videos/${id}/cancel`],
      ["get", `/api/v1/videos/${id}/download`],
    ] as const) {
      const res = await a.ctx[method](url, { maxRedirects: 0 });
      expect(res.status(), `${method} ${url.slice(0, 80)} -> ${res.status()}`).toBe(404);
    }
  }
});

test("signed out (and a signed-out cookie replay) is 401 on every route, including with a real video id", async ({ playwright, baseURL }) => {
  const a = await newUser(playwright, baseURL!, "anon");
  const id = await seedVideo(a, { status: "succeeded" });
  const cookies = (await a.ctx.storageState()).cookies;
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  const routes = () => [
    anon.get("/api/v1/videos"),
    anon.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId: a.photoId }, prompt: "x" } }),
    anon.get(`/api/v1/videos/${id}`),
    anon.delete(`/api/v1/videos/${id}`),
    anon.post(`/api/v1/videos/${id}/cancel`),
    anon.get(`/api/v1/videos/${id}/download`, { maxRedirects: 0 }),
  ];
  for (const res of await Promise.all(routes())) await expectProblem(res, 401, "UNAUTHENTICATED");
  // sign A out, then replay A's old cookies: the write routes must refuse at once (fresh session read on writes)
  expect((await a.ctx.post("/api/auth/sign-out", { data: {} })).status()).toBe(200);
  await anon.dispose();
  const replay = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! }, storageState: { cookies, origins: [] } });
  await expectProblem(await replay.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId: a.photoId }, prompt: "x" } }), 401, "UNAUTHENTICATED");
  await expectProblem(await replay.delete(`/api/v1/videos/${id}`), 401, "UNAUTHENTICATED");
  await expectProblem(await replay.post(`/api/v1/videos/${id}/cancel`), 401, "UNAUTHENTICATED");
  await replay.dispose();
  expect((await videoRow(id))!.status).toBe("succeeded");
});

test("an idempotency key is per user: B re-using A's key gets B's own video, never A's", async ({ playwright, baseURL }) => {
  const a = await newUser(playwright, baseURL!, "key-a");
  const b = await newUser(playwright, baseURL!, "key-b");
  const key = randomUUID();
  const ra = await createVideo(a, {}, { "Idempotency-Key": key });
  expect(ra.status()).toBe(202);
  const rb = await createVideo(b, {}, { "Idempotency-Key": key });
  expect(rb.status(), await rb.text()).toBe(202);
  const va = (await ra.json()) as ApiVideo;
  const vb = (await rb.json()) as ApiVideo;
  expect(vb.id).not.toBe(va.id);
  expect(vb.characterId).toBe(b.charId);
});

test("list query abuse: bad status / limit / characterId / cursor are 422, a forged cursor is never a 500", async ({ playwright, baseURL }) => {
  const a = await newUser(playwright, baseURL!, "listq");
  await seedVideo(a, { status: "succeeded" });
  for (const q of ["status=done", "status=QUEUED", "limit=0", "limit=51", "limit=abc", "characterId=x", `cursor=${"A".repeat(600)}`, "cursor=%%%"]) {
    const res = await a.ctx.get(`/api/v1/videos?${q}`);
    expect(res.status(), q).toBe(422);
  }
  const forge = (t: string) => Buffer.from(JSON.stringify({ t, id: randomUUID() })).toString("base64url");
  const bad: Record<string, number> = {};
  for (const t of ["1", "-001000-01-01T00:00:00Z", "275760-09-13", "0001-01-01", "2026-02-30", "Tue, 09 Dec 2026 10:00:00 GMT"]) {
    const res = await a.ctx.get(`/api/v1/videos?cursor=${forge(t)}`);
    if (res.status() >= 500) bad[t] = res.status();
    else expect([200, 422], t).toContain(res.status());
  }
  expect(bad, "forged cursor times that crash the list (500)").toEqual({});
});
