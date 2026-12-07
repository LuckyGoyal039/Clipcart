/**
 * WORKER_MODE=modal against a fake wake server (e2e/support/fake-wake.ts on loopback; never Modal).
 *
 * Every re-wake case uses a generation SEEDED by SQL whose job has run_after = now() + 1 h, so no worker can
 * claim it. Only the POST cases (1, 7, 8) create a claimable job through the API; they park it at once and
 * assert only the wake, then cancel (409 tolerated: a laptop worker may have claimed it in that window).
 * Negative cases assert the DB (last_wake_at is decided before the response), not an absence of calls.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FakeWake } from "../support/fake-wake";
import { closeDb, lastWakeAt, park, parkAndCancel, seedFinished, seedPhoto, seedQueued, userIdOf } from "../support/modal-db";
import { WAKE_PORT, WAKE_TOKEN } from "../support/modal-env";

// Two users: seeded queued generations count toward the per-user active limit (3), so the POST cases use
// their own user whose generations are canceled right away.
const postEmail = testEmail("modal-post-");
const seedEmail = testEmail("modal-seed-");
const fake = new FakeWake(WAKE_PORT);
let ctx: APIRequestContext; // POST user
let seedCtx: APIRequestContext; // owner of the SQL-seeded generations
let charId: string;
let userId: string; // seed user
let seedCharId: string;

async function newUser(playwright: { request: { newContext: (o: object) => Promise<APIRequestContext> } },
                       baseURL: string, email: string) {
  const c = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  const res = await c.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Modal Tester" } });
  expect(res.status()).toBe(200);
  const ch = await c.post("/api/v1/characters", { data: { name: "Modal Char", consent: { accepted: true, version: "2026-12-v1" } } });
  expect(ch.status()).toBe(201);
  const id = (await ch.json()).id as string;
  const uid = await userIdOf(email);
  await seedPhoto(uid, id);
  return { c, id, uid };
}

test.beforeAll(async ({ playwright, baseURL }) => {
  await fake.start();
  const p = await newUser(playwright, baseURL!, postEmail);
  ctx = p.c;
  charId = p.id;
  const s = await newUser(playwright, baseURL!, seedEmail);
  seedCtx = s.c;
  userId = s.uid;
  seedCharId = s.id;
});

test.afterAll(async () => {
  await ctx?.dispose();
  await seedCtx?.dispose();
  await deleteTestUsers([postEmail, seedEmail]);
  await closeDb();
  await fake.close();
});

test.beforeEach(() => {
  fake.mode = "ok";
});

async function createGeneration(headers: Record<string, string> = {}) {
  const started = Date.now();
  const res = await ctx.post("/api/v1/generations", { data: { characterId: charId, prompt: "e2e modal wake" }, headers });
  const ms = Date.now() - started;
  const body = await res.json();
  if (body?.id) await park(body.id); // unclaimable at once; the wake does not depend on the job
  return { res, body, ms };
}

async function get(id: string) {
  const started = Date.now();
  const res = await seedCtx.get(`/api/v1/generations/${id}`);
  return { res, ms: Date.now() - started };
}

async function stableCount(id: string, expected: number, windowMs = 2000) {
  await expect.poll(() => fake.for(id).length, { timeout: 15_000 }).toBe(expected);
  await new Promise((r) => setTimeout(r, windowMs));
  expect(fake.for(id).length).toBe(expected);
}

test("1. POST wakes the worker once with the bearer token", async () => {
  const { res, body } = await createGeneration();
  expect(res.status()).toBe(202);
  await expect.poll(() => fake.for(body.id).length, { timeout: 15_000 }).toBe(1);
  const rec = fake.for(body.id)[0];
  expect(rec.auth).toBe(`Bearer ${WAKE_TOKEN}`);
  expect(rec.body).toEqual({ generationId: body.id, reason: "created" });
  expect(rec.requestId).toMatch(/^req_/);
  expect(await lastWakeAt(body.id)).not.toBeNull();
  await parkAndCancel(ctx, body.id);
});

test("2. a queued generation younger than 60 s is not re-woken", async () => {
  const id = await seedQueued(userId, seedCharId, { createdAgoS: 10, lastWakeAgoS: null });
  const { res } = await get(id);
  expect(res.status()).toBe(200);
  expect(await lastWakeAt(id)).toBeNull();
});

test("3. a queued generation older than 60 s is re-woken once, then throttled", async () => {
  const id = await seedQueued(userId, seedCharId, { createdAgoS: 120, lastWakeAgoS: null });
  const { res } = await get(id);
  expect(res.status()).toBe(200);
  const first = await lastWakeAt(id);
  expect(first).not.toBeNull(); // decided before the response
  await expect.poll(() => fake.for(id).length, { timeout: 15_000 }).toBe(1);
  expect(fake.for(id)[0].body).toEqual({ generationId: id, reason: "rewake" });
  const again = await get(id);
  expect(again.res.status()).toBe(200);
  expect((await lastWakeAt(id))?.getTime()).toBe(first!.getTime());
});

test("4. three parallel polls re-wake exactly once", async () => {
  const id = await seedQueued(userId, seedCharId, { createdAgoS: 120, lastWakeAgoS: null });
  const results = await Promise.all([get(id), get(id), get(id)]);
  for (const r of results) expect(r.res.status()).toBe(200);
  expect(await lastWakeAt(id)).not.toBeNull();
  await stableCount(id, 1);
});

test("5. a generation woken more than 60 s ago is re-woken", async () => {
  const id = await seedQueued(userId, seedCharId, { createdAgoS: 300, lastWakeAgoS: 120 });
  const before = await lastWakeAt(id);
  const { res } = await get(id);
  expect(res.status()).toBe(200);
  const after = await lastWakeAt(id);
  expect(after!.getTime()).toBeGreaterThan(before!.getTime());
  await expect.poll(() => fake.for(id).length, { timeout: 15_000 }).toBe(1);
});

test("5b. a generation woken less than 60 s ago is not re-woken", async () => {
  const id = await seedQueued(userId, seedCharId, { createdAgoS: 300, lastWakeAgoS: 20 });
  const before = await lastWakeAt(id);
  await get(id);
  expect((await lastWakeAt(id))!.getTime()).toBe(before!.getTime());
});

test("6. finished generations are never re-woken", async () => {
  for (const status of ["succeeded", "failed", "canceled"] as const) {
    const id = await seedFinished(userId, seedCharId, status);
    const { res } = await get(id);
    expect(res.status(), status).toBe(200);
    expect(await lastWakeAt(id), status).toBeNull();
  }
});

// The API never waits for the wake: in hang mode the fake holds the request until the API's 8 s abort, so a
// response that arrived while the wake request was still hanging proves it. (Neon round trips from a laptop
// make absolute timings noisy, so the check is relative to the wake request, not a fixed number of seconds.)
const WAKE_ABORT_MS = 8000;

for (const mode of ["error", "hang", "closed"] as const) {
  test(`7. wake server ${mode}: POST and poll still answer without waiting for the wake`, async () => {
    if (mode === "closed") await fake.close();
    else fake.mode = mode;
    try {
      const { res, body } = await createGeneration();
      const postDone = Date.now();
      expect(res.status()).toBe(202);
      if (mode !== "closed") {
        await expect.poll(() => fake.for(body.id).length, { timeout: 15_000 }).toBe(1);
        if (mode === "hang") expect(postDone).toBeLessThan(fake.for(body.id)[0].at + WAKE_ABORT_MS - 2000);
      }
      await parkAndCancel(ctx, body.id);

      const id = await seedQueued(userId, seedCharId, { createdAgoS: 120, lastWakeAgoS: null });
      const g = await get(id);
      const getDone = Date.now();
      expect(g.res.status()).toBe(200);
      expect(await lastWakeAt(id)).not.toBeNull();
      if (mode !== "closed") {
        await expect.poll(() => fake.for(id).length, { timeout: 15_000 }).toBe(1);
        if (mode === "hang") expect(getDone).toBeLessThan(fake.for(id)[0].at + WAKE_ABORT_MS - 2000);
      }
    } finally {
      fake.mode = "ok";
      if (!fake.running) await fake.start();
    }
  });
}

test("8. an idempotent replay does not wake again", async () => {
  const key = randomUUID();
  const first = await createGeneration({ "Idempotency-Key": key });
  expect(first.res.status()).toBe(202);
  await expect.poll(() => fake.for(first.body.id).length, { timeout: 15_000 }).toBe(1);
  const replay = await createGeneration({ "Idempotency-Key": key });
  expect(replay.res.status()).toBe(200);
  expect(replay.body.id).toBe(first.body.id);
  await stableCount(first.body.id, 1);
  await parkAndCancel(ctx, first.body.id);
});
