import { expect, test, type APIResponse } from "@playwright/test";
import { SECRET_MARKERS, seeded } from "../support/bench-seed";

const CACHE = "public, s-maxage=21600, stale-while-revalidate=86400";

test("the list holds only published public runs, newest first, CDN-cacheable", async ({ request }) => {
  const s = seeded();
  const all: { id: string; name: string; finishedAt: string }[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const res: APIResponse = await request.get(`/api/v1/benchmarks/runs?limit=1${cursor ? `&cursor=${cursor}` : ""}`);
    expect(res.status()).toBe(200);
    expect(res.headers()["cache-control"]).toBe(CACHE);
    const body: { data: typeof all; nextCursor: string | null } = await res.json();
    all.push(...body.data);
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  const ours = all.filter((r) => r.name.startsWith("e2e-lb-"));
  expect(ours.map((r) => r.id)).toEqual([s.published, s.publishedOlder]);
  const first = ours[0] as Record<string, unknown>;
  expect(Object.keys(first).sort()).toEqual(
    ["baseModels", "ciWarning", "costBasis", "draftSettings", "finishedAt", "gitCommit", "gpuType", "id", "imageCount", "mode", "name", "promptSetVersion", "subjectCount", "subjectMode", "subjectSet", "totalCostUsd"].sort(),
  );
  expect(first).toMatchObject({ mode: "quick", subjectCount: 4, imageCount: 128, totalCostUsd: "0.0000", promptSetVersion: "v1", ciWarning: "few_subjects" });
  const dates = all.map((r) => Date.parse(r.finishedAt));
  expect([...dates].sort((a, b) => b - a)).toEqual(dates);
  const text = JSON.stringify(all);
  for (const m of SECRET_MARKERS) expect(text).not.toContain(m);
});

test("one run: the public contract, sanitised samples, cache headers", async ({ request }) => {
  const s = seeded();
  const res = await request.get(`/api/v1/benchmarks/runs/${s.published}`);
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toBe(CACHE);
  const run = await res.json();
  expect(run).toMatchObject({ id: s.published, name: s.names.published, variant: "public", mode: "quick" });
  expect(run.leaderboard).toHaveLength(2);
  expect(run.leaderboard[0]).toHaveProperty("identityPassRateCi95");
  expect(run.leaderboard[0]).not.toHaveProperty("identity_pass_rate");
  expect(run.threshold.arcface).toBe(0.31);
  expect(run.samples).toHaveLength(24);
  for (const x of run.samples) {
    expect(["S01", "S02", "S03", "S04"]).toContain(x.subjectCode);
    expect(x.thumbUrl).toMatch(/^\/bench\/e2e-lb-fixture\//);
  }
  const text = JSON.stringify(run);
  for (const m of SECRET_MARKERS) expect(text).not.toContain(m);
});

test("unpublished, smoke, non-public and unknown runs are 404, a bad id never reaches the database", async ({ request }) => {
  const s = seeded();
  for (const id of [s.unpublished, s.smoke, s.localVariant, "00000000-0000-4000-8000-0000000000ff", "not-a-uuid", "1;drop table eval_runs"]) {
    const res = await request.get(`/api/v1/benchmarks/runs/${encodeURIComponent(id)}`);
    expect(res.status(), id).toBe(404);
    expect(res.headers()["content-type"]).toContain("application/problem+json");
    expect(res.headers()["cache-control"]).toBe("no-store");
  }
  const bad = await request.get("/api/v1/benchmarks/runs?cursor=%%%");
  expect(bad.status()).toBe(422);
  expect((await request.get("/api/v1/benchmarks/runs?limit=500")).status()).toBe(422);
});
