/**
 * Face match API: upload tickets, start (202, replay 200), read, the guards (1 at a time, 20 per UTC day), ownership
 * and validation. No worker runs here: a compare stays `waiting` until a test plays the worker over SQL.
 * NOTE: a run that crosses 00:00 UTC can flake the daily-cap test.
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FIXTURE } from "../support/flow";
import { expectProblem } from "../support/options-api";
import { userIdByEmail } from "../support/seed";

type Ticket = { key: string; uploadUrl: string; method: string; headers: Record<string, string>; expiresAt: string };
type Tickets = { compareId: string; a: Ticket; b: Ticket };

const webp = fs.readFileSync(FIXTURE);
const emails: string[] = [];
const contexts: APIRequestContext[] = [];
let db: postgres.Sql;

test.beforeAll(() => {
  loadEnvFile();
  db = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2, onnotice: () => {} });
});

test.afterAll(async () => {
  for (const c of contexts) await c.dispose().catch(() => {});
  if (emails.length) await deleteTestUsers([...emails]);
  await db?.end();
});

async function retry429(fn: () => Promise<APIResponse>): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    const ra = Number(res.headers()["retry-after"] ?? 5);
    await new Promise((r) => setTimeout(r, Math.min(15, Math.max(1, ra)) * 1000 + 250));
  }
  throw new Error("sign-up still rate limited");
}

async function newUser(playwright: PlaywrightWorkerArgs["playwright"], baseURL: string, tag: string) {
  const email = testEmail(`fm-${tag}-`);
  emails.push(email);
  const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  contexts.push(ctx);
  const res = await retry429(() => ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Face Tester" } }));
  expect(res.status(), await res.text()).toBe(200);
  return { ctx, userId: await userIdByEmail(email) };
}

const fileSpec = { contentType: "image/webp", sizeBytes: webp.length };

async function tickets(ctx: APIRequestContext): Promise<Tickets> {
  const res = await ctx.post("/api/v1/face-compares/uploads", { data: { a: fileSpec, b: fileSpec } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as Tickets;
}

async function put(ctx: APIRequestContext, t: Ticket) {
  const res = await ctx.fetch(t.uploadUrl, { method: "PUT", data: webp, headers: t.headers });
  expect(res.ok(), `PUT ${res.status()}`).toBeTruthy();
}

const start = (ctx: APIRequestContext, t: Tickets, consent: unknown = true) =>
  ctx.post("/api/v1/face-compares", { data: { keyA: t.a.key, keyB: t.b.key, consent } });

/** Tickets, both PUTs and the start; returns the 202 body. */
async function compare(ctx: APIRequestContext) {
  const t = await tickets(ctx);
  await put(ctx, t.a);
  await put(ctx, t.b);
  const res = await start(ctx, t);
  expect(res.status(), await res.text()).toBe(202);
  return { t, body: await res.json() };
}

/** Plays the worker: the job and its row done in one go, as FaceCompareRepo.finish does. */
async function finish(id: string, score: number | null, faceA = true, faceB = true) {
  await db.begin(async (tx) => {
    await tx`update jobs set status = 'done', finished_at = now(), result = ${tx.json({ score, faceA, faceB })} where id = ${id}`;
    await tx`update face_compares set status = 'done', score = ${score}, face_a = ${faceA}, face_b = ${faceB}, finished_at = now()
             where id = ${id}`;
  });
}

async function seedRows(userId: string, status: string, n: number) {
  for (let i = 0; i < n; i++) {
    await db`insert into face_compares (id, user_id, status, finished_at) values (${randomUUID()}, ${userId}, ${status}, now())`;
  }
}

test("create: tickets under the user's fm folder, 202 waiting, one job with the same id, GET and a 200 replay", async ({ playwright, baseURL }) => {
  const { ctx, userId } = await newUser(playwright, baseURL!, "create");
  const t = await tickets(ctx);
  expect(t.compareId).toMatch(/^[0-9a-f-]{36}$/);
  expect(t.a.key).toBe(`u/${userId}/fm/${t.compareId}/a.webp`);
  expect(t.b.key).toBe(`u/${userId}/fm/${t.compareId}/b.webp`);
  expect(t.a.method).toBe("PUT");
  expect(t.a.headers["Content-Type"]).toBe("image/webp");
  await put(ctx, t.a);
  await put(ctx, t.b);

  const res = await start(ctx, t);
  expect(res.status(), await res.text()).toBe(202);
  expect(res.headers()["location"]).toBe(`/api/v1/face-compares/${t.compareId}`);
  const body = await res.json();
  expect(body).toMatchObject({ id: t.compareId, status: "waiting", score: null, faceA: null, faceB: null, error: null, finishedAt: null });
  expect(Date.parse(body.createdAt)).not.toBeNaN();

  const jobs = await db<{ id: string; type: string; status: string; payload: Record<string, string> }[]>`
    select id, type, status, payload from jobs where type = 'face_compare' and payload->>'userId' = ${userId}`;
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ id: t.compareId, status: "waiting" });
  expect(jobs[0].payload).toEqual({ faceCompareId: t.compareId, userId, keyA: t.a.key, keyB: t.b.key });

  const got = await ctx.get(`/api/v1/face-compares/${t.compareId}`);
  expect(got.status()).toBe(200);
  expect(await got.json()).toEqual(body);

  const replay = await start(ctx, t);
  expect(replay.status(), await replay.text()).toBe(200);
  expect((await replay.json()).id).toBe(t.compareId);
  const [{ n }] = await db<{ n: number }[]>`select count(*)::int as n from jobs where type = 'face_compare' and payload->>'userId' = ${userId}`;
  expect(n).toBe(1);
});

test("one at a time: a waiting compare blocks the next (429 USER_QUEUE_LIMIT, Retry-After 10); done frees it", async ({ playwright, baseURL }) => {
  const { ctx } = await newUser(playwright, baseURL!, "queue");
  const { body } = await compare(ctx);
  const blocked = await ctx.post("/api/v1/face-compares/uploads", { data: { a: fileSpec, b: fileSpec } });
  await expectProblem(blocked, 429, "USER_QUEUE_LIMIT");
  expect(blocked.headers()["retry-after"]).toBe("10");

  await finish(body.id, 0.62);
  const got = await (await ctx.get(`/api/v1/face-compares/${body.id}`)).json();
  expect(got).toMatchObject({ id: body.id, status: "done", score: expect.closeTo(0.62, 5), faceA: true, faceB: true, error: null });
  expect(got.finishedAt).not.toBeNull();
  await tickets(ctx); // free again
});

test("no face: done with a null score and the face flags", async ({ playwright, baseURL }) => {
  const { ctx } = await newUser(playwright, baseURL!, "noface");
  const { body } = await compare(ctx);
  await finish(body.id, null, true, false);
  const got = await (await ctx.get(`/api/v1/face-compares/${body.id}`)).json();
  expect(got).toMatchObject({ status: "done", score: null, faceA: true, faceB: false });
});

test("a job failed by the worker or a gate reads as failed with its code, and frees the slot", async ({ playwright, baseURL }) => {
  const { ctx } = await newUser(playwright, baseURL!, "failed");
  const { body } = await compare(ctx);
  await db`update jobs set status = 'failed', finished_at = now(),
           result = ${db.json({ error: { code: "SERVICE_PAUSED", message: "Paused", retryable: true } })} where id = ${body.id}`;
  const got = await (await ctx.get(`/api/v1/face-compares/${body.id}`)).json();
  expect(got).toMatchObject({ status: "failed", score: null, error: "SERVICE_PAUSED" });
  await tickets(ctx);
});

test("20 per UTC day: done and waiting count, failed does not (429 USER_DAILY_LIMIT)", async ({ playwright, baseURL }) => {
  const { ctx, userId } = await newUser(playwright, baseURL!, "day");
  await seedRows(userId, "done", 19);
  await seedRows(userId, "failed", 3);
  const { body } = await compare(ctx); // the 20th
  await finish(body.id, 0.1);
  const res = await ctx.post("/api/v1/face-compares/uploads", { data: { a: fileSpec, b: fileSpec } });
  const problem = await expectProblem(res, 429, "USER_DAILY_LIMIT");
  expect(problem.detail).toBe("You have used 20 of 20 face compares today. Resets at 00:00 UTC.");
  expect(Number(res.headers()["retry-after"])).toBeGreaterThan(0);
});

test("ownership: another user's compare is 404, and another user's keys are 422", async ({ playwright, baseURL }) => {
  const a = await newUser(playwright, baseURL!, "own-a");
  const b = await newUser(playwright, baseURL!, "own-b");
  const { t, body } = await compare(a.ctx);
  await expectProblem(await b.ctx.get(`/api/v1/face-compares/${body.id}`), 404, "NOT_FOUND");
  const stolen = await expectProblem(await start(b.ctx, t), 422, "VALIDATION_FAILED");
  expect(stolen.errors.map((e: { path: string }) => e.path).sort()).toEqual(["keyA", "keyB"]);
  await expectProblem(await b.ctx.get(`/api/v1/face-compares/not-a-uuid`), 404, "NOT_FOUND");
  await expectProblem(await b.ctx.get(`/api/v1/face-compares/${randomUUID()}`), 404, "NOT_FOUND");
});

test("validation: consent, key layout, missing upload, file specs and sign-in", async ({ playwright, baseURL }) => {
  const { ctx } = await newUser(playwright, baseURL!, "valid");
  const t = await tickets(ctx);

  await expectProblem(await start(ctx, t, false), 422, "VALIDATION_FAILED");
  await expectProblem(await ctx.post("/api/v1/face-compares", { data: { keyA: t.a.key, keyB: t.b.key } }), 422, "VALIDATION_FAILED");
  // sides swapped
  await expectProblem(await ctx.post("/api/v1/face-compares", { data: { keyA: t.b.key, keyB: t.a.key, consent: true } }), 422, "VALIDATION_FAILED");
  // photo B of another compare
  const other = await tickets(ctx);
  const mixed = await expectProblem(
    await ctx.post("/api/v1/face-compares", { data: { keyA: t.a.key, keyB: other.b.key, consent: true } }),
    422,
    "VALIDATION_FAILED",
  );
  expect(mixed.errors[0].path).toBe("keyB");
  // nothing PUT yet
  const missing = await expectProblem(await start(ctx, t), 422, "UPLOAD_NOT_FOUND");
  expect(missing.errors.map((e: { path: string }) => e.path).sort()).toEqual(["keyA", "keyB"]);
  // only photo A PUT
  await put(ctx, t.a);
  const half = await expectProblem(await start(ctx, t), 422, "UPLOAD_NOT_FOUND");
  expect(half.errors.map((e: { path: string }) => e.path)).toEqual(["keyB"]);

  await expectProblem(
    await ctx.post("/api/v1/face-compares/uploads", { data: { a: { contentType: "image/gif", sizeBytes: 10 }, b: fileSpec } }),
    422,
    "VALIDATION_FAILED",
  );
  await expectProblem(
    await ctx.post("/api/v1/face-compares/uploads", { data: { a: fileSpec, b: { contentType: "image/png", sizeBytes: 50 * 1024 * 1024 } } }),
    422,
    "VALIDATION_FAILED",
  );
  const [{ n }] = await db<{ n: number }[]>`select count(*)::int as n from face_compares where id in (${t.compareId}, ${other.compareId})`;
  expect(n).toBe(0);

  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  contexts.push(anon);
  await expectProblem(await anon.post("/api/v1/face-compares/uploads", { data: { a: fileSpec, b: fileSpec } }), 401, "UNAUTHENTICATED");
  await expectProblem(await anon.get(`/api/v1/face-compares/${t.compareId}`), 401, "UNAUTHENTICATED");
});
