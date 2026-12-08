/**
 * GET /api/v1/benchmarks/runs/{runId}.
 * Contract: openapi "Unknown, unpublished and non-public runs are 404 (a malformed id is 404 before any database
 * call)"; 404 is responses.NotFound (problem+json, NOT_FOUND); success is BenchmarkRun with the CDN header
 * `Cache-Control: public, s-maxage=21600, stale-while-revalidate=86400` ("CDN-cached like the list").
 * FINAL-PLAN §6: "A malformed summary is logged and returns 404"; §7: camelCase keys, no paths or private codes.
 * Money (openapi components.schemas.Money): decimal string matching ^\d+\.\d+$.
 */
import { expect, test } from "@playwright/test";
import { CACHE, LIST, closeDb, deleteMine, expectProblem, seedRun, setPublished } from "./h2-support";

const R: Record<string, string> = {};


test.beforeAll(async () => {
  R.pub = (await seedRun({ tag: "pub" })).id;
  R.unpub = (await seedRun({ tag: "unpub", published: false })).id;
  R.smoke = (await seedRun({ tag: "smoke", published: false, mode: "smoke", editSummary: (s) => (s.headline = "SMOKE-H2") })).id;
  R.failed = (await seedRun({ tag: "failed", published: false, status: "failed" })).id;
  R.dirty = (await seedRun({ tag: "dirty", published: false, gitDirty: true })).id;
  R.local = (await seedRun({ tag: "local", editSummary: (s) => ((s as Record<string, unknown>).variant = "local") })).id;
  R.malformed = (await seedRun({ tag: "malformed", summary: { variant: "public", leaderboard: "nope" } })).id;
  R.arraySummary = (await seedRun({ tag: "arr", summary: [1, 2, 3] })).id;
  R.modeMix = (await seedRun({ tag: "modemix", editSummary: (s) => ((s as Record<string, unknown>).mode = "full") })).id;
  R.smokeSummary = (await seedRun({ tag: "smokesum", editSummary: (s) => ((s as Record<string, unknown>).mode = "smoke") })).id;
  R.forgedId = (await seedRun({
    tag: "forged",
    editSummary: (s) => {
      s.id = "11111111-2222-4333-8444-555555555555";
      s.name = "FORGED-NAME-H2";
    },
  })).id;
  R.badMoney = (await seedRun({ tag: "badmoney", editSummary: (s) => ((s as Record<string, unknown>).totalCostUsd = "free") })).id;
  R.negMoney = (await seedRun({ tag: "negmoney", editSummary: (s) => ((s as Record<string, unknown>).totalCostUsd = "-1.5") })).id;
  R.badRowMoney = (await seedRun({
    tag: "badrowmoney",
    editSummary: (s) => ((s.leaderboard[0] as Record<string, unknown>).costPerImageUsd = "n/a"),
  })).id;
  R.toggle = (await seedRun({ tag: "toggle", published: false })).id;
});

test.afterAll(async () => {
  await deleteMine();
  await closeDb();
});

test("published run: 200, exact CDN Cache-Control, JSON, X-Request-Id, id and variant", async ({ request }) => {
  const res = await request.get(`${LIST}/${R.pub}`);
  expect(res.status()).toBe(200);
  const h = res.headers();
  expect(h["cache-control"]).toBe(CACHE);
  expect(h["content-type"]).toMatch(/^application\/json/);
  expect(h["x-request-id"]).toMatch(/\S+/);
  expect(h["set-cookie"]).toBeUndefined();
  const run = await res.json();
  expect(run).toMatchObject({ id: R.pub, variant: "public", mode: "quick" });
  expect(run.totalCostUsd).toMatch(/^\d+\.\d+$/);
  expect(run.finishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
});

test("every key in the detail body is camelCase (openapi Conventions: JSON bodies use camelCase)", async ({ request }) => {
  const run = await (await request.get(`${LIST}/${R.pub}`)).json();
  const bad: string[] = [];
  const visit = (v: unknown, p: string) => {
    if (Array.isArray(v)) v.forEach((x, i) => visit(x, `${p}[${i}]`));
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        // floorFar / modelRevisions are maps keyed by method / model names, not field names
        if (!/^(floorFar|modelRevisions)$/.test(p.split(".").pop() ?? "") && /_/.test(k)) bad.push(`${p}.${k}`);
        visit(x, `${p}.${k}`);
      }
  };
  visit(run, "$");
  expect(bad).toEqual([]);
});

test("the body's id and name come from the database row, not from a forged summary", async ({ request }) => {
  const res = await request.get(`${LIST}/${R.forgedId}`);
  expect(res.status()).toBe(200);
  const run = await res.json();
  expect(run.id).toBe(R.forgedId);
  expect(run.name).not.toBe("FORGED-NAME-H2");
  expect(JSON.stringify(run)).not.toContain("11111111-2222-4333-8444-555555555555");
});

for (const [label, key] of [
  ["unpublished", "unpub"],
  ["smoke", "smoke"],
  ["failed (status)", "failed"],
  ["dirty tree", "dirty"],
  ["published but local variant (non-public)", "local"],
  ["published with malformed summary", "malformed"],
  ["published with a JSON-array summary", "arraySummary"],
  ["published, summary mode disagrees with the row", "modeMix"],
  ["published, summary claims smoke", "smokeSummary"],
] as const) {
  test(`${label} run -> 404 NOT_FOUND problem+json with no-store`, async ({ request }) => {
    const res = await request.get(`${LIST}/${R[key]}`);
    await expectProblem(res, 404, "NOT_FOUND");
    const list = JSON.stringify((await (await request.get(`${LIST}?limit=50`)).json()).data);
    expect(list).not.toContain(R[key]);
  });
}

for (const [label, id] of [
  ["unknown v4 uuid", "6f1c0e7a-9b1d-4c2e-8f3a-1b2c3d4e5f60"],
  ["nil uuid", "00000000-0000-0000-0000-000000000000"],
  ["not a uuid", "not-a-uuid"],
  ["uuid with suffix", "6f1c0e7a-9b1d-4c2e-8f3a-1b2c3d4e5f60.json"],
  ["uuid missing a char", "6f1c0e7a-9b1d-4c2e-8f3a-1b2c3d4e5f6"],
  ["SQL injection", "1' or '1'='1"],
  ["semicolon drop", "x; drop table eval_runs; --"],
  ["encoded traversal", "..%2F..%2Fapi%2Fhealth"],
  ["5000 chars", "a".repeat(5000)],
  ["unicode", "ü𝔲𝔲𝔦𝔡"],
] as const) {
  test(`runId ${label} -> 404 problem+json, no-store, never 5xx`, async ({ request }) => {
    const path = label === "encoded traversal" ? id : encodeURIComponent(id);
    const res = await request.get(`${LIST}/${path}`);
    await expectProblem(res, 404, "NOT_FOUND");
  });
}

test("uppercase form of a published run's uuid never 5xx; if served, it is the canonical lowercase run", async ({ request }) => {
  const res = await request.get(`${LIST}/${R.pub.toUpperCase()}`);
  expect(res.status()).toBeLessThan(500);
  if (res.status() === 200) expect((await res.json()).id).toBe(R.pub);
  else await expectProblem(res, 404, "NOT_FOUND");
});

test("a summary with a non-numeric totalCostUsd is refused or served as a decimal string, never 'NaN'", async ({ request }) => {
  const res = await request.get(`${LIST}/${R.badMoney}`);
  if (res.status() === 200) expect((await res.json()).totalCostUsd).toMatch(/^\d+\.\d+$/);
  else await expectProblem(res, 404, "NOT_FOUND");
  const list = (await (await request.get(`${LIST}?limit=50`)).json()).data as { id: string; totalCostUsd: string }[];
  for (const r of list.filter((x) => x.id === R.badMoney)) expect(r.totalCostUsd).toMatch(/^\d+\.\d+$/);
});

test("a summary with a negative totalCostUsd never yields a Money value outside ^\\d+\\.\\d+$", async ({ request }) => {
  const res = await request.get(`${LIST}/${R.negMoney}`);
  if (res.status() === 200) expect((await res.json()).totalCostUsd).toMatch(/^\d+\.\d+$/);
  else await expectProblem(res, 404, "NOT_FOUND");
});

test("a method row with a non-numeric costPerImageUsd is refused or served as Money/null, never 'NaN'", async ({ request }) => {
  const res = await request.get(`${LIST}/${R.badRowMoney}`);
  if (res.status() === 200) {
    const run = await res.json();
    for (const row of run.leaderboard) if (row.costPerImageUsd !== null) expect(row.costPerImageUsd).toMatch(/^\d+\.\d+$/);
  } else await expectProblem(res, 404, "NOT_FOUND");
});

test("server cache is off on this server: publish shows immediately, unpublish hides immediately (and 404 is no-store)", async ({ request }) => {
  await expectProblem(await request.get(`${LIST}/${R.toggle}`), 404, "NOT_FOUND");
  await setPublished(R.toggle, true);
  const on = await request.get(`${LIST}/${R.toggle}`);
  expect(on.status()).toBe(200);
  expect(on.headers()["cache-control"]).toBe(CACHE);
  await setPublished(R.toggle, false);
  await expectProblem(await request.get(`${LIST}/${R.toggle}`), 404, "NOT_FOUND");
  const list = JSON.stringify(await (await request.get(`${LIST}?limit=50`)).json());
  expect(list).not.toContain(R.toggle);
});

test("trailing slash and query noise on the detail route do not change the outcome", async ({ request }) => {
  const res = await request.get(`${LIST}/${R.pub}?limit=0&cursor=%%%`);
  expect(res.status()).toBe(200);
  expect((await res.json()).id).toBe(R.pub);
  const slash = await request.get(`${LIST}/${R.pub}/`, { maxRedirects: 5 });
  expect(slash.status()).toBeLessThan(500);
});
