/** (Adopted from hostile QA round 1.)
 * CSRF / origin checks on /api/v1 writes, security headers, error bodies, forged cursors and the public
 * leaderboard routes (cache, no private data, the cursor 422 rule).
 */
import { expect, test } from "@playwright/test";
import { BASE, CONSENT, EVIL, cleanupAll, db, expectNoInternals, expectProblem, newCharacter, seedOwned, signUp, type U } from "./qa1";

let a: U;

test.beforeAll(async ({ playwright }) => {
  a = await signUp(playwright, "web");
});

test.afterAll(async () => {
  await a?.ctx.dispose();
  await cleanupAll();
});

const charCount = async () => (await db()<{ n: number }[]>`select count(*)::int as n from characters where user_id = ${a.userId}`)[0].n;

test("a write from another origin is 403 INVALID_ORIGIN and changes nothing", async () => {
  const charId = await newCharacter(a, "Victim");
  const before = await charCount();
  const foreign: Record<string, string>[] = [
    { Origin: EVIL },
    { Origin: "null" },
    { Origin: BASE.replace(/:(\d+)$/, (_m, p) => `:${Number(p) + 1}`) }, // same site, other port
    { Origin: BASE, "Sec-Fetch-Site": "cross-site" },
  ];
  for (const headers of foreign) {
    const tag = JSON.stringify(headers);
    await expectProblem(await a.ctx.post("/api/v1/characters", { data: { name: `csrf ${tag}`, consent: CONSENT }, headers }), 403, "INVALID_ORIGIN");
    await expectProblem(await a.ctx.delete(`/api/v1/characters/${charId}`, { headers }), 403, "INVALID_ORIGIN");
    await expectProblem(await a.ctx.delete("/api/v1/account", { data: { confirmEmail: a.email, password: "password123" }, headers }), 403, "INVALID_ORIGIN");
  }
  expect(await charCount()).toBe(before);
  // Reads are not affected, and the app's own origin still writes.
  expect((await a.ctx.get("/api/v1/characters", { headers: { Origin: EVIL } })).status()).toBe(200);
  expect((await a.ctx.post("/api/v1/characters", { data: { name: "Same origin", consent: CONSENT } })).status()).toBe(201);
});

test("a non-browser client (no Origin header) still works with its session", async ({ playwright }) => {
  const state = await a.ctx.storageState();
  const bare = await playwright.request.newContext({ baseURL: BASE, storageState: state });
  const res = await bare.post("/api/v1/characters", { data: { name: "No origin", consent: CONSENT } });
  expect(res.status(), await res.text()).toBe(201);
  await bare.dispose();
});

test("security headers on pages and API responses", async ({ request }) => {
  for (const path of ["/sign-in", "/leaderboard", "/api/health", "/api/v1/me"]) {
    const res = await request.get(path, { maxRedirects: 0 });
    const h = res.headers();
    expect(h["x-frame-options"], path).toBe("DENY");
    expect(h["content-security-policy"], path).toContain("frame-ancestors 'none'");
    expect(h["content-security-policy"], path).toContain("object-src 'none'");
    expect(h["x-content-type-options"], path).toBe("nosniff");
    expect(h["referrer-policy"], path).toBe("strict-origin-when-cross-origin");
    expect(h["x-powered-by"], path).toBeUndefined();
  }
});

test("private responses are never cacheable by shared caches", async () => {
  const o = await seedOwned(a);
  for (const path of ["/api/v1/me", "/api/v1/characters", `/api/v1/characters/${o.charId}`, `/api/v1/characters/${o.charId}/photos`, "/api/v1/generations", `/api/v1/generations/${o.doneGen}`]) {
    const cc = (await a.ctx.get(path)).headers()["cache-control"] ?? "";
    expect(cc, path).toContain("no-store");
  }
  const ws = (await a.ctx.get("/api/v1/worker-status")).headers()["cache-control"] ?? "";
  expect(ws).toContain("private");
});

test("forged list cursors are 422, never a 500", async ({ playwright }) => {
  const cur = (t: string) => Buffer.from(JSON.stringify({ t, id: "00000000-0000-4000-8000-000000000000" })).toString("base64url");
  for (const t of ["0000-01-01T00:00:00Z", "+275760-09-13T00:00:00Z", "-000001-01-01T00:00:00.000Z", "1 Jan 2020", "1969-12-31T23:59:59.999Z", "2026-02-31T00:00:00.000Z"]) {
    for (const path of ["/api/v1/generations", "/api/v1/characters"]) {
      const res = await a.ctx.get(`${path}?cursor=${cur(t)}`);
      const body = await expectProblem(res, 422, "VALIDATION_FAILED");
      expect(body.errors).toEqual([{ path: "cursor", message: "Invalid cursor" }]);
    }
  }
  // A real cursor still pages (its own user: a holds 5 characters by now, the per-user limit).
  const p = await signUp(playwright, "web-page");
  for (let i = 0; i < 2; i++) await newCharacter(p, `Page ${i}`);
  const first = await (await p.ctx.get("/api/v1/characters?limit=1")).json();
  expect(first.nextCursor).toEqual(expect.any(String));
  const next = await p.ctx.get(`/api/v1/characters?limit=1&cursor=${first.nextCursor}`);
  expect(next.status()).toBe(200);
  expect((await next.json()).data[0].id).not.toBe(first.data[0].id);
  await p.ctx.dispose();
});

test("error bodies are problem+json with a request id and no internals", async ({ playwright }) => {
  const anon = await playwright.request.newContext({ baseURL: BASE });
  const cases = [
    await a.ctx.post("/api/v1/characters", { data: "{bad", headers: { "Content-Type": "application/json" } }),
    await a.ctx.post("/api/v1/characters", { data: "null", headers: { "Content-Type": "application/json" } }),
    await a.ctx.post("/api/v1/generations", { data: { characterId: "x".repeat(10_000), prompt: 5 } }),
    await a.ctx.get("/api/v1/generations?limit=99999&status=nope"),
    await a.ctx.get("/api/v1/characters/'%20or%201=1--"),
    await a.ctx.get("/api/v1/generations/00000000-0000-4000-8000-000000000000"),
    await anon.get("/api/v1/me"),
    await anon.get("/api/v1/benchmarks/runs?cursor=garbage"),
    await anon.get("/api/v1/benchmarks/runs/not-a-uuid"),
  ];
  for (const res of cases) {
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
    expect(res.headers()["content-type"]).toContain("application/problem+json");
    const text = await res.text();
    expect(JSON.parse(text).requestId).toEqual(expect.any(String));
    expectNoInternals(text);
  }
  // Better Auth's own errors are short JSON too.
  const ba = await anon.post("/api/auth/sign-in/email", { data: "{bad", headers: { "Content-Type": "application/json", Origin: BASE } });
  expect(ba.status()).toBe(400);
  expectNoInternals(await ba.text());
  await anon.dispose();
});

test("public leaderboard: no login needed, CDN-cacheable 200s, no private fields, 422/404 never cached", async ({ playwright }) => {
  const anon = await playwright.request.newContext({ baseURL: BASE });
  const list = await anon.get("/api/v1/benchmarks/runs");
  expect(list.status()).toBe(200);
  expect(list.headers()["cache-control"]).toMatch(/^public, s-maxage=\d+/);
  expect(list.headers()["set-cookie"]).toBeUndefined();
  const text = await list.text();
  for (const bad of ["@test.clipcart.local", '"u/', "X-Amz-", "git_dirty", "gitDirty", "storage_key", "storageKey", "userId"]) {
    expect(text, bad).not.toContain(bad);
  }
  // A signed-in caller gets the same public, cacheable answer and no cookie (nothing user-specific to cache).
  const signed = await a.ctx.get("/api/v1/benchmarks/runs");
  expect(signed.headers()["set-cookie"]).toBeUndefined();
  expect(signed.headers()["cache-control"]).toBe(list.headers()["cache-control"]);
  const bad = await anon.get("/api/v1/benchmarks/runs?cursor=garbage");
  expect(bad.status()).toBe(422);
  expect(bad.headers()["cache-control"]).toBe("no-store");
  const missing = await anon.get("/api/v1/benchmarks/runs/00000000-0000-4000-8000-000000000000");
  expect(missing.status()).toBe(404);
  expect(missing.headers()["cache-control"]).toBe("no-store");
  for (const method of ["POST", "DELETE", "PUT"]) {
    expect((await anon.fetch("/api/v1/benchmarks/runs", { method })).status(), method).toBe(405);
  }
  await anon.dispose();
});
