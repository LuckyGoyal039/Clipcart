/**
 * Generation options over the API: faceMethod + numImages, the seed span, the image-level queue
 * limit and the daily image cap (plus /me usage). Real jobs are only POST-then-cancel; every other
 * state is seeded straight into the DB with no job row (support/seed.ts), so no worker is involved.
 */
import { expect, test, type APIRequestContext, type PlaywrightWorkerArgs } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { addReferencePhoto, seedUsage, userIdByEmail, utcDayStart } from "../support/seed";

type User = { email: string; ctx: APIRequestContext; userId: string; charId: string };
const users: User[] = [];

async function newUser(tag: string, playwright: PlaywrightWorkerArgs["playwright"], baseURL: string): Promise<User> {
  const email = testEmail(`opt-${tag}-`);
  const ctx: APIRequestContext = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Options Tester" } });
  expect(res.status()).toBe(200);
  const c = await ctx.post("/api/v1/characters", { data: { name: `Opt ${tag}`, consent: { accepted: true, version: "2026-12-v1" } } });
  expect(c.status()).toBe(201);
  const charId = (await c.json()).id as string;
  const userId = await userIdByEmail(email);
  await addReferencePhoto(userId, charId);
  const u = { email, ctx, userId, charId };
  users.push(u);
  return u;
}

const prompt = "a portrait in a park";
const quick = { steps: 1, width: 768, height: 768 };

async function cancel(u: User, id: string) {
  const res = await u.ctx.post(`/api/v1/generations/${id}/cancel`);
  expect([200, 409]).toContain(res.status());
}

async function expect422(u: User, data: Record<string, unknown>, path: string) {
  const res = await u.ctx.post("/api/v1/generations", { data: { characterId: u.charId, prompt, settings: quick, ...data } });
  expect(res.status(), JSON.stringify(data)).toBe(422);
  const body = await res.json();
  expect(body.code).toBe("VALIDATION_FAILED");
  expect(body.errors.map((e: { path: string }) => e.path), JSON.stringify(data)).toContain(path);
  return body;
}

let main: User;

test.beforeAll(async ({ playwright, baseURL }) => {
  main = await newUser("main", playwright, baseURL!);
});

test.afterAll(async () => {
  for (const u of users) await u.ctx.dispose();
  await deleteTestUsers(users.map((u) => u.email));
});

test("prompt_only with 2 images is accepted and echoed", async () => {
  const res = await main.ctx.post("/api/v1/generations", {
    data: { characterId: main.charId, prompt, faceMethod: "prompt_only", numImages: 2, settings: quick },
  });
  expect(res.status()).toBe(202);
  const g = await res.json();
  expect(g.faceMethod).toBe("prompt_only");
  expect(g.numImages).toBe(2);
  expect(Number.isSafeInteger(g.seed)).toBe(true);
  expect(g.seed).toBeLessThanOrEqual(2 ** 52);
  await cancel(main, g.id);
});

test("unavailable methods and bad image counts are 422 at their path", async () => {
  const lora = await expect422(main, { faceMethod: "lora" }, "faceMethod");
  expect(lora.errors.find((e: { path: string }) => e.path === "faceMethod").message).toMatch(/instantid and prompt_only/);
  await expect422(main, { faceMethod: "lora_instantid" }, "faceMethod");
  for (const n of [0, 5, 1.5, "2", true, null]) await expect422(main, { numImages: n }, "numImages");
});

test("seed span: seed + numImages - 1 must stay within the max", async () => {
  const body = await expect422(main, { seed: 9007199254740991, numImages: 2 }, "seed");
  expect(body.errors).toHaveLength(1);
  expect(body.errors[0].message).toBe("Must be at most 9007199254740990 when numImages is 2");
  await expect422(main, { seed: 9007199254740989, numImages: 4 }, "seed"); // 9007199254740988 + 3 is the max

  const ok = await main.ctx.post("/api/v1/generations", {
    data: { characterId: main.charId, prompt, seed: 9007199254740990, numImages: 2, settings: quick },
  });
  expect(ok.status()).toBe(202);
  const g = await ok.json();
  expect(g.seed).toBe(9007199254740990);
  await cancel(main, g.id);
});

test("daily image cap counts requested images and returns 429 with Retry-After", async ({ playwright, baseURL }) => {
  // NOTE: a run that crosses 00:00 UTC during this test can flake (the day changes under it).
  const u = await newUser("cap", playwright, baseURL!);
  const dayStart = await utcDayStart();
  await seedUsage(u.userId, u.charId, [
    ...Array.from({ length: 12 }, () => ({ numImages: 4, status: "succeeded" })),
    { numImages: 1, status: "succeeded" },
    { numImages: 4, status: "failed" },
    { numImages: 4, status: "canceled" },
    { numImages: 4, status: "succeeded", createdAt: new Date(dayStart.getTime() - 60_000) },
  ]);
  const me = await (await u.ctx.get("/api/v1/me")).json();
  expect(me.usageToday.images).toBe(49);
  expect(me.limits.imagesPerDay).toBe(50);

  const res = await u.ctx.post("/api/v1/generations", { data: { characterId: u.charId, prompt, numImages: 2, settings: quick } });
  expect(res.status()).toBe(429);
  expect(res.headers()["content-type"]).toContain("application/problem+json");
  const body = await res.json();
  expect(body.code).toBe("USER_DAILY_LIMIT");
  expect(body.detail).toContain("You have used 49 of 50 images today. This needs 2.");
  const retry = Number(res.headers()["retry-after"]);
  expect(Number.isInteger(retry)).toBe(true);
  expect(retry).toBeGreaterThanOrEqual(1);
  expect(retry).toBeLessThanOrEqual(86400);

  const one = await u.ctx.post("/api/v1/generations", { data: { characterId: u.charId, prompt, numImages: 1, settings: quick } });
  expect(one.status()).toBe(202);
  const g = await one.json();
  expect((await (await u.ctx.get("/api/v1/me")).json()).usageToday.images).toBe(50);
  await cancel(u, g.id);
});

test("queue limit: 3 active generations", async ({ playwright, baseURL }) => {
  const u = await newUser("q3", playwright, baseURL!);
  await seedUsage(u.userId, u.charId, Array.from({ length: 3 }, () => ({ numImages: 1, status: "queued" })));
  const res = await u.ctx.post("/api/v1/generations", { data: { characterId: u.charId, prompt, settings: quick } });
  expect(res.status()).toBe(429);
  const body = await res.json();
  expect(body.code).toBe("USER_QUEUE_LIMIT");
  expect(body.detail).toContain("3 generations");
});

test("queue limit: 8 active images", async ({ playwright, baseURL }) => {
  const u = await newUser("q8", playwright, baseURL!);
  await seedUsage(u.userId, u.charId, [{ numImages: 4, status: "queued" }, { numImages: 4, status: "queued" }]);
  const me = await (await u.ctx.get("/api/v1/me")).json();
  expect(me.usageToday.images).toBe(8); // far below the daily cap of 50
  const res = await u.ctx.post("/api/v1/generations", { data: { characterId: u.charId, prompt, numImages: 1, settings: quick } });
  expect(res.status()).toBe(429);
  const body = await res.json();
  expect(body.code).toBe("USER_QUEUE_LIMIT");
  expect(body.detail).toContain("8 images");
});

test("me counts images, not generations", async ({ playwright, baseURL }) => {
  const u = await newUser("me", playwright, baseURL!);
  await seedUsage(u.userId, u.charId, [
    { numImages: 3, status: "succeeded" },
    { numImages: 2, status: "running" },
    { numImages: 4, status: "failed" },
  ]);
  const me = await (await u.ctx.get("/api/v1/me")).json();
  expect(me.usageToday.images).toBe(5);
  expect(me.limits.imagesPerDay).toBe(50);
});
