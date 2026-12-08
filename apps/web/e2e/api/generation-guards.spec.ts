/**
 * (Adopted from the hostile test round.) Hostile tester 1 - cost guards, /me, idempotency, concurrency and ownership for generation options.
 * Plan refs: FINAL-PLAN section 0 rule 7, section 1 (guards.ts, generations route, me route),
 * section 6 (order: queue limits -> daily cap -> budget). Contract: openapi LimitReached, Me,
 * IdempotencyKey, NotFound, Generation.error.
 * NOTE: a run that crosses 00:00 UTC can flake the daily-cap tests.
 */
import { expect, test } from "@playwright/test";
import { seedGeneration, utcDayStart } from "../support/seed";
import {
  activeImages,
  cancel,
  cleanupUsers,
  db,
  expectProblem,
  gen,
  me,
  newUser,
  secondsUntilUtcMidnight,
  seedRows,
  usage,
} from "../support/options-api";

test.afterAll(cleanupUsers);

// ---------------------------------------------------------------- queue limit (3 generations AND 8 images)

test("active images: 7 queued -> numImages 2 is 429 USER_QUEUE_LIMIT naming 8 images; numImages 1 fits exactly", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "q7");
  await seedRows(u, [{ numImages: 4, status: "queued" }, { numImages: 3, status: "queued" }]);
  const res = await gen(u, { numImages: 2 });
  const body = await expectProblem(res, 429, "USER_QUEUE_LIMIT");
  expect(body.detail).toContain("8 images");
  expect(Number.isInteger(Number(res.headers()["retry-after"]))).toBe(true);
  const ok = await gen(u, { numImages: 1 });
  expect(ok.status(), await ok.text()).toBe(202);
  await cancel(u, (await ok.json()).id);
});

test("running generations count toward the 8 active images", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "qrun");
  await seedRows(u, [{ numImages: 4, status: "running" }, { numImages: 4, status: "queued" }]);
  const body = await expectProblem(await gen(u, { numImages: 1 }), 429, "USER_QUEUE_LIMIT");
  expect(body.detail).toContain("8 images");
});

test("finished generations do not count toward the active limit", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "qdone");
  await seedRows(u, [
    { numImages: 4, status: "succeeded" },
    { numImages: 4, status: "failed" },
    { numImages: 4, status: "canceled" },
    { numImages: 4, status: "succeeded" },
  ]);
  const ok = await gen(u, { numImages: 4 });
  expect(ok.status(), await ok.text()).toBe(202);
  await cancel(u, (await ok.json()).id);
});

test("3 active one-image generations block a 4th even though only 3 images are active", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "q3");
  await seedRows(u, [1, 1, 1].map((n) => ({ numImages: n, status: "queued" })));
  const body = await expectProblem(await gen(u, { numImages: 1 }), 429, "USER_QUEUE_LIMIT");
  expect(body.detail).toContain("3 generations");
});

test("two real 4-image POSTs fill the queue; a third POST is 429 (image limit)", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "q44");
  const a = await gen(u, { numImages: 4 });
  const b = await gen(u, { numImages: 4, faceMethod: "prompt_only" });
  expect(a.status()).toBe(202);
  expect(b.status()).toBe(202);
  try {
    const c = await gen(u, { numImages: 1 });
    const body = await expectProblem(c, 429, "USER_QUEUE_LIMIT");
    expect(body.detail).toContain("8 images");
  } finally {
    await cancel(u, (await a.json()).id);
    await cancel(u, (await b.json()).id);
  }
  // After cancelling, the queue is free again.
  const d = await gen(u, { numImages: 4 });
  expect(d.status()).toBe(202);
  await cancel(u, (await d.json()).id);
});

// ---------------------------------------------------------------- daily image cap

test("daily cap: 46 used + 4 requested = 50 is allowed (boundary)", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "d46");
  await seedRows(u, usage(46));
  expect((await me(u)).usageToday.images).toBe(46);
  const ok = await gen(u, { numImages: 4 });
  expect(ok.status(), await ok.text()).toBe(202);
  const g = await ok.json();
  expect((await me(u)).usageToday.images).toBe(50);
  await cancel(u, g.id);
  expect((await me(u)).usageToday.images).toBe(46);
});

test("daily cap: 47 used + 4 requested is 429 USER_DAILY_LIMIT with exact detail and Retry-After to UTC midnight", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "d47");
  await seedRows(u, usage(47));
  const res = await gen(u, { numImages: 4, faceMethod: "prompt_only" });
  const body = await expectProblem(res, 429, "USER_DAILY_LIMIT");
  expect(body.detail).toBe("You have used 47 of 50 images today. This needs 4. Resets at 00:00 UTC.");
  const ra = Number(res.headers()["retry-after"]);
  expect(Number.isInteger(ra)).toBe(true);
  expect(Math.abs(ra - secondsUntilUtcMidnight())).toBeLessThanOrEqual(30);
  // 3 still fits exactly.
  const ok = await gen(u, { numImages: 3 });
  expect(ok.status()).toBe(202);
  await cancel(u, (await ok.json()).id);
});

test("daily cap: 50 used blocks even numImages 1", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "d50");
  await seedRows(u, usage(50));
  expect((await me(u)).usageToday.images).toBe(50);
  const body = await expectProblem(await gen(u, { numImages: 1 }), 429, "USER_DAILY_LIMIT");
  expect(body.detail).toContain("You have used 50 of 50 images today. This needs 1.");
});

test("daily cap counts queued and running images, not only succeeded", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "dqr");
  await seedRows(u, [...usage(44), { numImages: 2, status: "queued" }, { numImages: 2, status: "running" }]);
  expect((await me(u)).usageToday.images).toBe(48);
  const body = await expectProblem(await gen(u, { numImages: 3 }), 429, "USER_DAILY_LIMIT");
  expect(body.detail).toContain("You have used 48 of 50 images today. This needs 3.");
});

test("daily cap ignores failed/canceled today and anything before 00:00 UTC; counts a row exactly at 00:00", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "dday");
  const dayStart = await utcDayStart();
  await seedRows(u, [
    ...usage(48).map((r) => ({ ...r, createdAt: new Date(dayStart.getTime() - 1000) })),
    { numImages: 4, status: "failed" },
    { numImages: 4, status: "canceled" },
    { numImages: 3, status: "succeeded", createdAt: dayStart },
  ]);
  expect((await me(u)).usageToday.images).toBe(3);
  const ok = await gen(u, { numImages: 4 });
  expect(ok.status(), await ok.text()).toBe(202);
  await cancel(u, (await ok.json()).id);
});

test("both limits hit: the queue limit is reported first (plan section 6 order)", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "both");
  await seedRows(u, [...usage(47), ...[1, 1, 1].map((n) => ({ numImages: n, status: "queued" }))]);
  expect((await me(u)).usageToday.images).toBe(50);
  await expectProblem(await gen(u, { numImages: 1 }), 429, "USER_QUEUE_LIMIT");
});

test("a partial succeeded generation counts its full numImages toward the cap (plan risk table)", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "dpart");
  await seedRows(u, usage(44));
  await seedGeneration(u.userId, u.charId, {
    status: "succeeded",
    numImages: 4,
    images: [{ position: 0, arcface: 0.62 }],
    errorCode: "GPU_OUT_OF_MEMORY",
    errorMessage: "Made 1 of 4 images. The GPU ran out of memory.",
  });
  expect((await me(u)).usageToday.images).toBe(48);
  await expectProblem(await gen(u, { numImages: 3 }), 429, "USER_DAILY_LIMIT");
});

// ---------------------------------------------------------------- /me

test("/me: any test user has imagesPerDay 50 (no tiers), queuedJobs 3, and images is a sum of numImages", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "me");
  let m = await me(u);
  expect(m).not.toHaveProperty("tier");
  expect(m.limits.imagesPerDay).toBe(50);
  expect(m.limits.queuedJobs).toBe(3);
  expect(m.usageToday.images).toBe(0);
  const r = await gen(u, { numImages: 3, faceMethod: "prompt_only" });
  expect(r.status()).toBe(202);
  const g = await r.json();
  m = await me(u);
  expect(m.usageToday.images).toBe(3);
  await cancel(u, g.id);
  expect((await me(u)).usageToday.images).toBe(0);
});

test("/me unauthenticated is 401 problem+json", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL });
  await expectProblem(await anon.get("/api/v1/me"), 401, "UNAUTHENTICATED");
  await expectProblem(
    await anon.post("/api/v1/generations", { data: { characterId: "00000000-0000-4000-8000-000000000000", prompt: "x", numImages: 4 } }),
    401,
    "UNAUTHENTICATED",
  );
  await anon.dispose();
});

// ---------------------------------------------------------------- idempotency

test("Idempotency-Key replay returns the first generation (200) even with different options", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "idem");
  const key = crypto.randomUUID();
  const a = await gen(u, { numImages: 3, faceMethod: "prompt_only" }, { "Idempotency-Key": key });
  expect(a.status()).toBe(202);
  const ga = await a.json();
  try {
    const b = await gen(u, { numImages: 1, faceMethod: "instantid" }, { "Idempotency-Key": key });
    expect(b.status()).toBe(200);
    const gb = await b.json();
    expect(gb.id).toBe(ga.id);
    expect(gb.numImages).toBe(3);
    expect(gb.faceMethod).toBe("prompt_only");
    const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from generations where user_id = ${u.userId}`;
    expect(n).toBe(1);
  } finally {
    await cancel(u, ga.id);
  }
});

test("Idempotency-Key replay is not blocked by the queue limit it helped fill", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "idemq");
  const key = crypto.randomUUID();
  const a = await gen(u, { numImages: 4 }, { "Idempotency-Key": key });
  const b = await gen(u, { numImages: 4 });
  expect(a.status()).toBe(202);
  expect(b.status()).toBe(202);
  try {
    const replay = await gen(u, { numImages: 4 }, { "Idempotency-Key": key });
    expect(replay.status()).toBe(200);
    expect((await replay.json()).id).toBe((await a.json()).id);
  } finally {
    await cancel(u, (await a.json()).id);
    await cancel(u, (await b.json()).id);
  }
});

test("Idempotency keys are per user: the same key from another user makes its own generation", async ({ playwright, baseURL }) => {
  const u1 = await newUser(playwright, baseURL!, "idemA");
  const u2 = await newUser(playwright, baseURL!, "idemB");
  const key = crypto.randomUUID();
  const a = await gen(u1, { numImages: 2 }, { "Idempotency-Key": key });
  const b = await gen(u2, { numImages: 2 }, { "Idempotency-Key": key });
  expect(a.status()).toBe(202);
  expect(b.status()).toBe(202);
  const ga = await a.json();
  const gb = await b.json();
  expect(ga.id).not.toBe(gb.id);
  await cancel(u1, ga.id);
  await cancel(u2, gb.id);
});

test("parallel double-click with the same Idempotency-Key creates exactly one generation", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "idempar");
  const key = crypto.randomUUID();
  const rs = await Promise.all(Array.from({ length: 4 }, () => gen(u, { numImages: 2, faceMethod: "prompt_only" }, { "Idempotency-Key": key })));
  const statuses: (number | string)[] = [];
  for (const r of rs) statuses.push(r.status() >= 500 ? `${r.status()}:${(await r.json()).code}` : r.status());
  const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from generations where user_id = ${u.userId}`;
  const ids = new Set<string>();
  for (const r of rs) if (r.status() < 300) ids.add((await r.json()).id);
  for (const id of ids) await cancel(u, id);
  expect(n).toBe(1);
  // Contract: the same key "returns the first result" - no 5xx for a double click.
  for (const s of statuses) expect([200, 202] as (number | string)[], `statuses ${statuses.join(",")}`).toContain(s);
  expect(ids.size).toBe(1);
});

// ---------------------------------------------------------------- concurrency (advisory lock)

test("5 parallel 4-image POSTs: exactly 2 are queued, the rest 429 USER_QUEUE_LIMIT, active images <= 8", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "par");
  const rs = await Promise.all(Array.from({ length: 5 }, (_, i) => gen(u, { numImages: 4, faceMethod: i % 2 ? "prompt_only" : "instantid" })));
  const ok = rs.filter((r) => r.status() === 202);
  const active = await activeImages(u.userId);
  for (const r of ok) await cancel(u, (await r.json()).id);
  expect(ok.length).toBe(2);
  for (const r of rs.filter((r) => r.status() !== 202)) {
    expect(r.status()).toBe(429);
    expect((await r.json()).code).toBe("USER_QUEUE_LIMIT");
  }
  expect(active.i).toBe(8);
});

test("parallel POSTs at the daily cap never push usage over 50", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "pardaily");
  await seedRows(u, usage(45));
  const rs = await Promise.all([gen(u, { numImages: 3 }), gen(u, { numImages: 3 }), gen(u, { numImages: 3 })]);
  const used = (await me(u)).usageToday.images;
  const ok = rs.filter((r) => r.status() === 202);
  for (const r of ok) await cancel(u, (await r.json()).id);
  expect(ok.length).toBe(1);
  expect(used).toBe(48);
  for (const r of rs.filter((r) => r.status() !== 202)) {
    expect(r.status()).toBe(429);
    expect((await r.json()).code).toBe("USER_DAILY_LIMIT");
  }
});

test("parallel 1-image POSTs: the 3-generation limit holds under a burst of 6", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "par3");
  const rs = await Promise.all(Array.from({ length: 6 }, () => gen(u, { numImages: 1 })));
  const ok = rs.filter((r) => r.status() === 202);
  const active = await activeImages(u.userId);
  for (const r of ok) await cancel(u, (await r.json()).id);
  const seen: string[] = [];
  for (const r of rs) seen.push(r.status() === 202 ? "202" : `${r.status()}:${(await r.json()).code}`);
  expect(ok.length, seen.join(",")).toBe(3);
  expect(active.g).toBe(3);
});

// ---------------------------------------------------------------- ownership (NotFound: never 403)

test("another user's character: POST with options is 404 NOT_FOUND", async ({ playwright, baseURL }) => {
  const owner = await newUser(playwright, baseURL!, "ownA");
  const other = await newUser(playwright, baseURL!, "ownB");
  const res = await other.ctx.post("/api/v1/generations", {
    data: { characterId: owner.charId, prompt: "x", faceMethod: "prompt_only", numImages: 4, settings: { steps: 1, width: 768, height: 768 } },
  });
  await expectProblem(res, 404, "NOT_FOUND");
  const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from generations where character_id = ${owner.charId}`;
  expect(n).toBe(0);
});

test("another user's multi-image generation: GET, cancel and DELETE are 404", async ({ playwright, baseURL }) => {
  const owner = await newUser(playwright, baseURL!, "ownC");
  const other = await newUser(playwright, baseURL!, "ownD");
  const done = await seedGeneration(owner.userId, owner.charId, {
    status: "succeeded",
    numImages: 2,
    faceMethod: "prompt_only",
    images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.31 }],
  });
  const q = await gen(owner, { numImages: 3 });
  expect(q.status()).toBe(202);
  const qg = await q.json();
  try {
    for (const id of [done.id, qg.id]) {
      await expectProblem(await other.ctx.get(`/api/v1/generations/${id}`), 404, "NOT_FOUND");
      await expectProblem(await other.ctx.post(`/api/v1/generations/${id}/cancel`), 404, "NOT_FOUND");
      await expectProblem(await other.ctx.delete(`/api/v1/generations/${id}`), 404, "NOT_FOUND");
    }
    const list = await (await other.ctx.get("/api/v1/generations?limit=50")).json();
    expect(list.data.map((g: { id: string }) => g.id)).not.toContain(done.id);
    // Still intact for the owner.
    expect((await owner.ctx.get(`/api/v1/generations/${done.id}`)).status()).toBe(200);
    expect((await (await owner.ctx.get(`/api/v1/generations/${qg.id}`)).json()).status).toBe("queued");
  } finally {
    await cancel(owner, qg.id);
  }
});

// ---------------------------------------------------------------- read shape of multi-image results

test("partial succeeded generation: error set, images ordered by position with seed + position", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "part");
  const s = await seedGeneration(u.userId, u.charId, {
    status: "succeeded",
    numImages: 4,
    seed: 5000,
    faceMethod: "prompt_only",
    // inserted out of order on purpose
    images: [{ position: 2, arcface: 0.48 }, { position: 0, arcface: 0.62 }, { position: 3, arcface: null, faceDetected: false }],
    errorCode: "INTERNAL",
    errorMessage: "Made 3 of 4 images. An unexpected error occurred.",
  });
  const res = await u.ctx.get(`/api/v1/generations/${s.id}`);
  expect(res.status()).toBe(200);
  const g = await res.json();
  expect(g.status).toBe("succeeded");
  expect(g.numImages).toBe(4);
  expect(g.faceMethod).toBe("prompt_only");
  expect(g.error).not.toBeNull();
  expect(g.error.code).toBe("INTERNAL");
  expect(g.error.message).toMatch(/^Made 3 of 4 images\./);
  expect(g.images.map((i: { position: number }) => i.position)).toEqual([0, 2, 3]);
  expect(g.images.map((i: { seed: number }) => i.seed)).toEqual([5000, 5002, 5003]);
  for (const im of g.images) {
    for (const k of ["id", "position", "seed", "url", "faceDetected"]) expect(im, k).toHaveProperty(k);
    expect(typeof im.thumbnailUrl).toBe("string");
    expect(im.thumbnailUrl).not.toBe(im.url);
  }
  expect(g.images[2].faceDetected).toBe(false);
  expect(g.images[2].scores.arcface).toBeNull();
  expect(g.images[2].scores.identityPass).toBeNull();
  expect(g.error.retryable).toBe(false); // finished: nothing will retry it
});

test("a partial with a retryable code (GPU_OUT_OF_MEMORY) still reports retryable false; a failed one true", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "partretry");
  const part = await seedGeneration(u.userId, u.charId, {
    status: "succeeded", numImages: 3, images: [{ position: 0, arcface: 0.62 }],
    errorCode: "GPU_OUT_OF_MEMORY", errorMessage: "Made 1 of 3 images. The GPU ran out of memory.",
  });
  const failed = await seedGeneration(u.userId, u.charId, {
    status: "failed", numImages: 1, errorCode: "GPU_OUT_OF_MEMORY", errorMessage: "The GPU ran out of memory.",
  });
  const gp = await (await u.ctx.get(`/api/v1/generations/${part.id}`)).json();
  expect(gp.error).toMatchObject({ code: "GPU_OUT_OF_MEMORY", retryable: false });
  const gf = await (await u.ctx.get(`/api/v1/generations/${failed.id}`)).json();
  expect(gf.error).toMatchObject({ code: "GPU_OUT_OF_MEMORY", retryable: true });
});

test("a complete multi-image success has error null", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "full");
  const s = await seedGeneration(u.userId, u.charId, {
    status: "succeeded",
    numImages: 2,
    images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.31 }],
  });
  const g = await (await u.ctx.get(`/api/v1/generations/${s.id}`)).json();
  expect(g.error).toBeNull();
  expect(g.images).toHaveLength(2);
});
