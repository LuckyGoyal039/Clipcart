/**
 * Live API (http://localhost:3001, cache off): GET /api/v1/benchmarks/runs and /runs/{runId}.
 * References: FINAL-PLAN §6 (API, gate, 404s), R9, §1.4, §3.5, §7 (api spec: no paths or private codes,
 * unpublished hidden); openapi /benchmarks paths, BenchmarkRun, BenchmarkCi95, Money.
 */
import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { FORBIDDEN, ODD_CI, state, XSS, type Any } from "./h1-seed";
import { THUMB_URL } from "../../../src/lib/leaderboard/public-run";

const CACHE = "public, s-maxage=21600, stale-while-revalidate=86400";
const MONEY = /^\d+\.\d+$/;

async function listAll(request: APIRequestContext) {
  const all: Any[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i++) {
    const res: APIResponse = await request.get(`/api/v1/benchmarks/runs?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    expect(res.status()).toBe(200);
    const body: { data: Any[]; nextCursor: string | null } = await res.json();
    all.push(...body.data);
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  return all;
}

async function run(request: APIRequestContext, id: string) {
  const res = await request.get(`/api/v1/benchmarks/runs/${id}`);
  return { res, status: res.status(), text: await res.text() };
}

const ciLeaves = (v: unknown): unknown[] => {
  const out: unknown[] = [];
  const walk = (x: unknown, key = "") => {
    if (/ci95$/i.test(key)) {
      if (x !== null) out.push(x);
      return;
    }
    if (Array.isArray(x)) x.forEach((y) => walk(y));
    else if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) walk(y, k);
  };
  walk(v);
  return out;
};

test("the hostile-but-publishable run is served, without any private code, storage link, traversal, DB-only column or unknown key", async ({ request }) => {
  const s = state();
  const { status, text, res } = await run(request, s.ids.good);
  expect(status).toBe(200);
  expect(res.headers()["cache-control"]).toBe(CACHE);
  for (const m of FORBIDDEN) expect(text, m).not.toContain(m);
  for (const k of ["privateSubjects", "storageKeys", "storageKey", "signedUrl", "localReportPath", "perSubject", "rawScores", "privateSubjectCodes", "localDir", "subjectCodes\":[\"S1", "overrides", "notes"]) expect(text, k).not.toContain(k);
});

test("served samples: only public subjects, only /bench/<slug>/*.webp, only methods of the run", async ({ request }) => {
  const s = state();
  const body = JSON.parse((await run(request, s.ids.good)).text);
  const codes = new Set(body.config.subjectCodes);
  const methods = new Set(body.leaderboard.map((m: Any) => m.faceMethod));
  expect(body.samples.length).toBe(24); // the 24 fixture samples (the HTML-labelled one has an unknown category)
  for (const x of body.samples) {
    expect(codes.has(x.subjectCode), x.subjectCode).toBe(true);
    expect(x.thumbUrl).toMatch(THUMB_URL);
    expect(x.thumbUrl).not.toMatch(/^https?:|^\/\/|\.\.|\?|#/);
    expect(x.faceMethod === "reference" || methods.has(x.faceMethod)).toBe(true);
  }
});

test("the row's id and name are served, never the ones a summary claims", async ({ request }) => {
  const s = state();
  const body = JSON.parse((await run(request, s.ids.spoof)).text);
  expect(body.id).toBe(s.ids.spoof);
  expect(body.name).toBe(s.names.spoof);
  expect(JSON.stringify(body)).not.toContain("spoofed-name-LBH1");
  expect(JSON.stringify(body)).not.toContain("00000000beef");
});

test("XSS strings in public fields come back as inert JSON (application/json, not HTML)", async ({ request }) => {
  const s = state();
  const { res, text } = await run(request, s.ids.good);
  expect(res.headers()["content-type"]).toContain("application/json");
  const body = JSON.parse(text);
  expect(body.gpuType).toBe(XSS.gpuType); // a value, served as data
});

for (const k of ["unpub", "smoke", "dirty", "running", "localvar", "novariant", "modemismatch", "htmlmethod", "infinity"]) {
  test(`run '${k}' is 404 problem+json with no-store and leaks nothing`, async ({ request }) => {
    const s = state();
    const { res, status, text } = await run(request, s.ids[k]);
    expect(status).toBe(404);
    expect(res.headers()["content-type"]).toContain("application/problem+json");
    expect(res.headers()["cache-control"]).toBe("no-store");
    for (const m of FORBIDDEN) expect(text, m).not.toContain(m);
    expect(text).not.toContain(s.names[k]);
  });
}

test("a non-public run is also 404 by upper-case id and with a trailing slash / encoded tricks", async ({ request }) => {
  const s = state();
  for (const id of [s.ids.unpub.toUpperCase(), `${s.ids.unpub}%20`, `${s.ids.unpub}%00`, `${s.ids.localvar}/`, `%7B${s.ids.unpub}%7D`]) {
    const res = await request.get(`/api/v1/benchmarks/runs/${id}`, { maxRedirects: 5 });
    expect([404, 308].includes(res.status()) ? 404 : res.status(), id).toBe(404);
    const t = await res.text();
    expect(t).not.toContain("LBH1-UNPUB");
    expect(t).not.toContain("LBH1-LOCALVAR");
  }
});

test("the list holds every publishable run of ours and none of the refused ones, as summaries only", async ({ request }) => {
  const s = state();
  const all = await listAll(request);
  const ids = new Set(all.map((r) => r.id));
  for (const k of ["good", "twosubj", "spoof", "longstr", "nofinish"]) expect(ids.has(s.ids[k]), k).toBe(true);
  expect(ids.has(s.ids.bignum), "bignum (out-of-range numbers) is refused").toBe(false);
  for (const k of ["unpub", "smoke", "dirty", "running", "localvar", "novariant", "modemismatch", "htmlmethod", "infinity"]) expect(ids.has(s.ids[k]), k).toBe(false);
  const ours = all.filter((r) => String(r.name).startsWith(`e2e-lbh1-${s.ts}-`));
  const text = JSON.stringify(ours);
  for (const m of FORBIDDEN) expect(text, m).not.toContain(m);
  for (const r of ours) {
    expect(r).not.toHaveProperty("samples");
    expect(r).not.toHaveProperty("config");
    expect(r).not.toHaveProperty("threshold");
    expect(r).not.toHaveProperty("headline");
  }
});

test("list newest first (finishedAt desc) also across our seeded dates", async ({ request }) => {
  const all = await listAll(request);
  const t = all.map((r) => Date.parse(r.finishedAt ?? "1970-01-01"));
  expect([...t].sort((a, b) => b - a)).toEqual(t);
});

test("two subjects: every subject-based interval is null in the API, ciWarning too_few_subjects", async ({ request }) => {
  const s = state();
  const body = JSON.parse((await run(request, s.ids.twosubj)).text);
  expect(body.ciWarning).toBe("too_few_subjects");
  expect(ciLeaves({ ...body, threshold: null })).toEqual([]);
  expect(JSON.stringify({ ...body, threshold: null })).not.toContain(String(ODD_CI[0]));
  const list = (await listAll(request)).find((r) => r.id === s.ids.twosubj);
  expect(list.ciWarning).toBe("too_few_subjects");
});

test("a 2-subject consented pool carries no intervals (openapi BenchmarkCi95: null with fewer than 3 subjects)", async ({ request }) => {
  const s = state();
  const body = JSON.parse((await run(request, s.ids.poolsmall)).text);
  const pool = body.pools.find((p: Any) => p.pool === "consented");
  expect(pool.subjectCount).toBe(2);
  expect(ciLeaves(pool)).toEqual([]);
});

test("a pool outside the public enum (synthetic|consented) is never served", async ({ request }) => {
  const s = state();
  const { status, text } = await run(request, s.ids.poollocal);
  if (status === 200) {
    for (const p of JSON.parse(text).pools) expect(["synthetic", "consented"]).toContain(p.pool);
  } else expect(status).toBe(404);
});

test("a number beyond double range in the stored summary is a 404, not a 500 (plan §6: malformed summary -> 404)", async ({ request }) => {
  const s = state();
  expect((await run(request, s.ids.infinity)).status).toBe(404);
});

test("out-of-range numbers (a pass rate of 1e308, negative rates) refuse the run: 404, never NaN or Infinity", async ({ request }) => {
  const s = state();
  const { status, text } = await run(request, s.ids.bignum);
  expect(status).toBe(404);
  expect(text).not.toMatch(/NaN|Infinity/);
});

test("money fields follow the openapi Money pattern even when the stored summary is hostile", async ({ request }) => {
  const s = state();
  const { status, text } = await run(request, s.ids.money);
  if (status === 200) {
    const body = JSON.parse(text);
    expect.soft(body.totalCostUsd).toMatch(MONEY);
    for (const r of body.leaderboard) expect.soft(r.costPerImageUsd, r.faceMethod).toMatch(MONEY);
    const item = (await listAll(request)).find((r) => r.id === s.ids.money);
    expect.soft(item?.totalCostUsd).toMatch(MONEY);
  } else expect(status).toBe(404);
});

test("only GET is served: write methods on the public API are refused", async ({ request }) => {
  const s = state();
  for (const m of ["post", "put", "delete", "patch"] as const) {
    const res = await request[m](`/api/v1/benchmarks/runs/${s.ids.good}`, { data: { published: false }, headers: { Origin: process.env.E2E_BASE_URL ?? "http://localhost:3001" } });
    expect([404, 405], m).toContain(res.status());
  }
  // and the run is unchanged
  expect((await run(request, s.ids.good)).status).toBe(200);
});

test("query tricks on the list never reveal unpublished rows (limit, cursor, extra params)", async ({ request }) => {
  const s = state();
  for (const q of ["?published=false", "?status=running", "?mode=smoke", "?include=all", "?limit=100&published=0", `?cursor=${encodeURIComponent("' or 1=1 --")}`]) {
    const res = await request.get(`/api/v1/benchmarks/runs${q}`);
    expect([200, 422], q).toContain(res.status());
    const t = await res.text();
    for (const k of ["unpub", "smoke", "dirty", "running", "localvar"]) expect(t, `${q} ${k}`).not.toContain(s.ids[k]);
  }
});
