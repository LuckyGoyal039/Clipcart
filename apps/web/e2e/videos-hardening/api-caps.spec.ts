/**
 * Hostile V2: the caps (2 active per user, 10 per UTC day) under races, at the UTC day boundary, with failed,
 * canceled and expired videos, and with idempotent replays. No budget gate for videos (owner decision).
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { cleanupUsers, createOk, createVideo, hdb, newUser, parkJob, postVideo, seedVideo } from "./support";

test.afterAll(cleanupUsers);
test.describe.configure({ mode: "serial", timeout: 180_000 });

const utcMidnight = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

async function count(userId: string) {
  const [r] = await hdb()<{ v: number; j: number }[]>`
    select (select count(*)::int from videos where user_id = ${userId}) as v,
           (select count(*)::int from jobs j join characters c on c.id::text = j.payload->>'characterId'
             where j.type = 'generate_video' and c.user_id = ${userId}) as j`;
  return r;
}

test("6 parallel POSTs without a key race the active cap: exactly 2 videos and 2 jobs", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "race");
  const res = await Promise.all(Array.from({ length: 6 }, () => postVideo(u)));
  const statuses = res.map((r) => r.status()).sort();
  for (const r of res) if (r.status() === 202) await parkJob((await r.json()).id);
  expect(statuses).toEqual([202, 202, 429, 429, 429, 429]);
  for (const r of res.filter((x) => x.status() === 429)) {
    const b = await r.json();
    expect(b.code).toBe("USER_QUEUE_LIMIT");
    expect(r.headers()["retry-after"]).toBe("60");
  }
  expect(await count(u.userId)).toEqual({ v: 2, j: 2 });
});

test("9 today + 4 parallel POSTs race the daily cap: exactly one more is made", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "dayrace");
  for (let i = 0; i < 9; i++) await seedVideo(u, { status: "succeeded" });
  const res = await Promise.all(Array.from({ length: 4 }, () => postVideo(u)));
  for (const r of res) if (r.status() === 202) await parkJob((await r.json()).id);
  const ok = res.filter((r) => r.status() === 202).length;
  expect(ok).toBe(1);
  const codes = await Promise.all(res.filter((r) => r.status() === 429).map(async (r) => (await r.json()).code));
  expect(codes.every((c) => c === "USER_DAILY_LIMIT")).toBe(true);
  expect((await count(u.userId)).v).toBe(10);
});

test("UTC day boundary: 10 made at 23:59:59.999 yesterday do not count; 10 made at 00:00:00.000 today do", async ({ playwright, baseURL }) => {
  const mid = utcMidnight();
  const before = await newUser(playwright, baseURL!, "edge-y");
  for (let i = 0; i < 10; i++) await seedVideo(before, { status: "succeeded", createdAt: new Date(mid.getTime() - 1) });
  const ok = await createVideo(before);
  expect(ok.status(), await ok.text()).toBe(202);

  const after = await newUser(playwright, baseURL!, "edge-t");
  for (let i = 0; i < 10; i++) await seedVideo(after, { status: "succeeded", createdAt: mid });
  const res = await createVideo(after);
  const body = await expectProblem(res, 429, "USER_DAILY_LIMIT");
  expect(body.detail).toBe("You have made 10 of 10 videos today. Resets at 00:00 UTC.");
  const ra = Number(res.headers()["retry-after"]);
  const left = (mid.getTime() + 86_400_000 - Date.now()) / 1000;
  expect(ra).toBeGreaterThanOrEqual(1);
  expect(Math.abs(ra - left)).toBeLessThan(120);
});

test("a video queued yesterday and still queued holds an active slot but not a daily slot", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "yq");
  const y = new Date(utcMidnight().getTime() - 3600_000);
  await seedVideo(u, { status: "queued", createdAt: y });
  await seedVideo(u, { status: "running", createdAt: y });
  await expectProblem(await createVideo(u), 429, "USER_QUEUE_LIMIT");
});

test("failed and canceled videos (20 of them today) count toward neither cap", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "fc");
  for (let i = 0; i < 10; i++) await seedVideo(u, { status: "failed" });
  for (let i = 0; i < 10; i++) await seedVideo(u, { status: "canceled" });
  const a = await createOk(u);
  const b = await createOk(u);
  // cancel both through the API, then the active cap is free again
  for (const id of [a, b]) expect((await u.ctx.post(`/api/v1/videos/${id}/cancel`)).status()).toBe(200);
  expect((await createVideo(u)).status()).toBe(202);
});

test("lazy expiry frees a full queue: 2 videos whose jobs waited 31 min fail TIMEOUT on the next POST and do not count", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "expire");
  // two queued videos made 40 min ago with waiting jobs due 31 min ago (no worker for e2e-hv2 users is running)
  const old = new Date(Date.now() - 40 * 60_000);
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const id = await seedVideo(u, { status: "queued", createdAt: old, withJob: "waiting" });
    await hdb()`update jobs set run_after = now() - interval '31 minutes' where payload->>'videoId' = ${id}`;
    ids.push(id);
  }
  // 8 succeeded today: with the 2 expired ones not counted, there is room for 2 more today
  for (let i = 0; i < 8; i++) await seedVideo(u, { status: "succeeded" });
  const res = await createVideo(u);
  expect(res.status(), await res.text()).toBe(202);
  for (const id of ids) {
    const [v] = await hdb()<{ status: string; error_code: string }[]>`select status, error_code from videos where id = ${id}`;
    expect(v).toEqual({ status: "failed", error_code: "TIMEOUT" });
  }
  const g = await u.ctx.get(`/api/v1/videos/${ids[0]}`);
  expect((await g.json()).error).toMatchObject({ code: "TIMEOUT", retryable: true });
  expect((await createVideo(u)).status()).toBe(202); // 10th today
  await expectProblem(await createVideo(u), 429, "USER_QUEUE_LIMIT");
});

test("a replay at either cap is 200 with the original video, even when the original is canceled", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "replaycap");
  const key = randomUUID();
  const first = await createVideo(u, {}, { "Idempotency-Key": key });
  expect(first.status()).toBe(202);
  const id = (await first.json()).id;
  await createOk(u);
  const r1 = await createVideo(u, {}, { "Idempotency-Key": key });
  expect(r1.status()).toBe(200);
  expect((await r1.json()).id).toBe(id);
  expect((await u.ctx.post(`/api/v1/videos/${id}/cancel`)).status()).toBe(200);
  const r2 = await createVideo(u, {}, { "Idempotency-Key": key });
  expect(r2.status()).toBe(200);
  expect((await r2.json())).toMatchObject({ id, status: "canceled" });
});
