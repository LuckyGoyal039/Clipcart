/**
 * HTTP methods, auth independence and cache headers for the public bench API.
 * Contract: openapi defines only `get` on both paths, with `security: []` (public, no login); FINAL-PLAN §6 "Both use
 * route() (no login) ... Cache-Control: public, s-maxage=21600, stale-while-revalidate=86400"; R7 (CDN caching);
 * openapi Conventions: every response carries X-Request-Id. A signed-in caller gets the same public, cacheable
 * response (a CDN-cached public body must not vary by user, and must not set cookies).
 */
import { expect, test, request as pwRequest } from "@playwright/test";
import { deleteTestUsers } from "../../support/cleanup";
import { CACHE, LIST, closeDb, db, deleteMine, seedRun } from "./h2-support";
import { RUN_ID } from "../../support/run-id";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3001";
let pub = "";
let unpub = "";
const email = `e2e-h2-${RUN_ID}-${Date.now()}@test.clipcart.local`;


test.beforeAll(async () => {
  pub = (await seedRun({ tag: "m-pub" })).id;
  unpub = (await seedRun({ tag: "m-unpub", published: false })).id;
});

test.afterAll(async () => {
  await deleteMine();
  await deleteTestUsers([email]).catch(() => 0);
  await closeDb();
});

test("HEAD on the list: 200, same CDN Cache-Control, no body", async ({ request }) => {
  const res = await request.head(`${LIST}?limit=5`);
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toBe(CACHE);
  expect((await res.body()).length).toBe(0);
});

test("HEAD on a published run is 200 cacheable; on an unpublished one 404 no-store", async ({ request }) => {
  const a = await request.head(`${LIST}/${pub}`);
  expect(a.status()).toBe(200);
  expect(a.headers()["cache-control"]).toBe(CACHE);
  const b = await request.head(`${LIST}/${unpub}`);
  expect(b.status()).toBe(404);
  expect(b.headers()["cache-control"]).toBe("no-store");
});

for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
  test(`${method} on the list and on a run is 405 (read-only API), never 2xx/5xx, and changes nothing`, async ({ request }) => {
    const l = await request.fetch(LIST, { method, data: { name: "x", published: true } });
    expect(l.status()).toBe(405);
    const d = await request.fetch(`${LIST}/${unpub}`, { method, data: { published: true } });
    expect(d.status()).toBe(405);
    const d2 = await request.fetch(`${LIST}/${pub}`, { method, data: {} });
    expect(d2.status()).toBe(405);
    expect(d2.headers()["cache-control"] ?? "").not.toContain("public");
    // nothing changed in the database
    const [row] = await db()<{ published: boolean }[]>`select published from eval_runs where id = ${unpub}`;
    expect(row.published).toBe(false);
    expect((await request.get(`${LIST}/${pub}`)).status()).toBe(200);
  });
}

test("OPTIONS never 5xx", async ({ request }) => {
  const res = await request.fetch(LIST, { method: "OPTIONS" });
  expect(res.status()).toBeLessThan(500);
});

test("no cookie at all: 200, no Set-Cookie, no redirect to sign-in", async () => {
  const ctx = await pwRequest.newContext({ baseURL: BASE });
  try {
    for (const p of [`${LIST}`, `${LIST}/${pub}`]) {
      const res = await ctx.get(p, { maxRedirects: 0 });
      expect(res.status(), p).toBe(200);
      expect(res.headers()["set-cookie"]).toBeUndefined();
      expect(res.headers()["cache-control"]).toBe(CACHE);
    }
  } finally {
    await ctx.dispose();
  }
});

test("a garbage session cookie changes nothing (still 200, same body, same headers)", async ({ request }) => {
  const plain = await request.get(`${LIST}/${pub}`);
  const ctx = await pwRequest.newContext({
    baseURL: BASE,
    extraHTTPHeaders: { Cookie: "better-auth.session_token=forged.value; __Secure-better-auth.session_token=forged.value" },
  });
  try {
    const res = await ctx.get(`${LIST}/${pub}`);
    expect(res.status()).toBe(200);
    expect(res.headers()["cache-control"]).toBe(CACHE);
    expect(res.headers()["set-cookie"]).toBeUndefined();
    expect(await res.json()).toEqual(await plain.json());
    const l = await ctx.get(`${LIST}?limit=50`);
    expect(l.status()).toBe(200);
    expect(l.headers()["cache-control"]).toBe(CACHE);
  } finally {
    await ctx.dispose();
  }
});

test("a real signed-in session changes nothing: same body, still public/cacheable, no Set-Cookie, unpublished still 404", async ({ request }) => {
  const anon = await request.get(`${LIST}/${pub}`);
  const ctx = await pwRequest.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
  try {
    const su = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "H2 Tester" } });
    expect(su.status()).toBe(200);
    expect((await ctx.storageState()).cookies.length).toBeGreaterThan(0);
    const me = await ctx.get("/api/v1/me");
    expect(me.status()).toBe(200); // the cookie really is a session
    const res = await ctx.get(`${LIST}/${pub}`);
    expect(res.status()).toBe(200);
    expect(res.headers()["cache-control"]).toBe(CACHE);
    expect(res.headers()["set-cookie"]).toBeUndefined();
    expect(await res.json()).toEqual(await anon.json());
    const hidden = await ctx.get(`${LIST}/${unpub}`);
    expect(hidden.status()).toBe(404);
    const list = await ctx.get(`${LIST}?limit=50`);
    expect(list.headers()["cache-control"]).toBe(CACHE);
    expect(JSON.stringify(await list.json())).not.toContain(unpub);
  } finally {
    await ctx.dispose();
  }
});

test("X-Request-Id: present on 200/404/422, and a caller-supplied id is echoed (capped at 64 chars)", async ({ request }) => {
  for (const p of [LIST, `${LIST}/${pub}`, `${LIST}/nope`, `${LIST}?limit=0`]) {
    const res = await request.get(p);
    expect(res.headers()["x-request-id"], p).toBeTruthy();
  }
  const mine = await request.get(LIST, { headers: { "X-Request-Id": "h2-" + "z".repeat(100) } });
  expect(mine.headers()["x-request-id"]).toBe(("h2-" + "z".repeat(100)).slice(0, 64));
});

test("Cache-Control is exactly the documented value on every 200 (list, list with cursor, run) and no-store on every error", async ({ request }) => {
  const p1 = await (await request.get(`${LIST}?limit=1`)).json();
  const urls200 = [LIST, `${LIST}?limit=50`, `${LIST}/${pub}`];
  if (p1.nextCursor) urls200.push(`${LIST}?limit=1&cursor=${encodeURIComponent(p1.nextCursor)}`);
  for (const u of urls200) {
    const r = await request.get(u);
    expect(r.status(), u).toBe(200);
    expect(r.headers()["cache-control"], u).toBe(CACHE);
  }
  for (const u of [`${LIST}?limit=0`, `${LIST}?cursor=zzz`, `${LIST}/${unpub}`, `${LIST}/x`]) {
    const r = await request.get(u);
    expect(r.status(), u).toBeGreaterThanOrEqual(400);
    expect(r.headers()["cache-control"], u).toBe("no-store");
  }
});

test("bot load: 60 concurrent mixed requests all answer correctly with the right cache header (no 5xx)", async ({ request }) => {
  const jobs = Array.from({ length: 60 }, (_, i) => {
    const kind = i % 4;
    const url = kind === 0 ? `${LIST}?limit=${(i % 50) + 1}` : kind === 1 ? `${LIST}/${pub}` : kind === 2 ? `${LIST}/${unpub}` : `${LIST}?limit=0`;
    return request.get(url).then(async (r) => ({ url, status: r.status(), cc: r.headers()["cache-control"] }));
  });
  const out = await Promise.all(jobs);
  const wrong = out.filter((o) => {
    if (o.url.endsWith(pub)) return o.status !== 200 || o.cc !== CACHE;
    if (o.url.endsWith(unpub)) return o.status !== 404 || o.cc !== "no-store";
    if (o.url.endsWith("limit=0")) return o.status !== 422 || o.cc !== "no-store";
    return o.status !== 200 || o.cc !== CACHE;
  });
  expect(wrong).toEqual([]);
});

test("Vary does not include Cookie or Authorization (the public body is the same for everyone)", async ({ request }) => {
  const res = await request.get(`${LIST}/${pub}`);
  const vary = (res.headers()["vary"] ?? "").toLowerCase();
  expect(vary).not.toContain("cookie");
  expect(vary).not.toContain("authorization");
});
