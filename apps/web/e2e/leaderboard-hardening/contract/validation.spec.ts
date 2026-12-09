/**
 * GET /api/v1/benchmarks/runs query validation.
 * Contract: openapi components.parameters.Limit {integer, minimum 1, maximum 50, default 20}; Cursor is the opaque
 * nextCursor; bad query -> 422 VALIDATION_FAILED problem+json (openapi responses.ValidationFailed, Conventions
 * "Errors use RFC 9457"); errors are never cached (http.ts problem(): no-store; plan §6 / R7 only caches 200s).
 * FINAL-PLAN §6: list uses pagination.ts; a bad cursor is a client error, not a dependency outage (503 means
 * "a dependency is down", openapi responses.ServiceUnavailable).
 */
import { expect, test } from "@playwright/test";
import { CACHE, LIST, b64, cursorOf, expectProblem } from "./h2-support";

const UUID = "0b5e5e5e-1111-4222-8333-444455556666";

test.describe("limit bounds (openapi Limit: integer 1..50, default 20)", () => {
  for (const [label, v] of [
    ["zero", "0"],
    ["51 (one over max)", "51"],
    ["negative", "-1"],
    ["non-numeric", "abc"],
    ["fractional", "1.5"],
    ["huge", "99999999999999999999999"],
    ["Infinity", "Infinity"],
    ["NaN", "NaN"],
    ["500", "500"],
  ] as const) {
    test(`limit=${label} -> 422 VALIDATION_FAILED on path "limit", no-store`, async ({ request }) => {
      const res = await request.get(`${LIST}?limit=${encodeURIComponent(v)}`);
      const body = await expectProblem(res, 422, "VALIDATION_FAILED");
      expect(body.errors?.map((e) => e.path)).toContain("limit");
    });
  }

  test("limit=1 and limit=50 (the bounds) are accepted, page size respected", async ({ request }) => {
    for (const n of [1, 50]) {
      const res = await request.get(`${LIST}?limit=${n}`);
      expect(res.status()).toBe(200);
      expect(res.headers()["cache-control"]).toBe(CACHE);
      const body = await res.json();
      expect(body.data.length).toBeLessThanOrEqual(n);
      expect(Object.keys(body).sort()).toEqual(["data", "nextCursor"]);
    }
  });

  test("limit= (empty value) never 5xx", async ({ request }) => {
    const res = await request.get(`${LIST}?limit=`);
    expect(res.status()).toBeLessThan(500);
    expect([200, 422]).toContain(res.status());
  });

  test("an invalid limit is rejected even with a valid cursor alongside", async ({ request }) => {
    const c = cursorOf({ t: "2026-01-01T00:00:00.000Z", id: UUID });
    await expectProblem(await request.get(`${LIST}?limit=0&cursor=${c}`), 422, "VALIDATION_FAILED");
  });
});

test.describe("cursor tampering -> 422, never 500/503", () => {
  const cases: [string, string][] = [
    ["percent garbage", "%25%25%25"],
    ["plain text", "garbage"],
    ["base64 of non-JSON", b64("hello world")],
    ["base64 of JSON array", b64(JSON.stringify(["2026-01-01T00:00:00Z", UUID]))],
    ["base64 of JSON number", b64("12345")],
    ["base64 of null", b64("null")],
    ["object without id", cursorOf({ t: "2026-01-01T00:00:00.000Z" })],
    ["object with non-uuid id", cursorOf({ t: "2026-01-01T00:00:00.000Z", id: "abc" })],
    ["object with SQL in id", cursorOf({ t: "2026-01-01T00:00:00.000Z", id: "' or 1=1 --" })],
    ["object with unparseable t", cursorOf({ t: "not-a-date", id: UUID })],
    ["object with month 13", cursorOf({ t: "2026-13-45T00:00:00Z", id: UUID })],
    ["object with SQL in t", cursorOf({ t: "2026-01-01'; drop table eval_runs; --", id: UUID })],
    ["object with numeric t", cursorOf({ t: 1765000000000, id: UUID })],
    ["SQL-ish raw string", encodeURIComponent("' OR 1=1; --")],
    ["over 500 chars", "A".repeat(600)],
    ["base64 of a generations cursor shape", cursorOf({ createdAt: "2026-01-01T00:00:00Z", id: UUID })],
  ];
  for (const [label, c] of cases) {
    test(`cursor: ${label}`, async ({ request }) => {
      const res = await request.get(`${LIST}?cursor=${c}`);
      const body = await expectProblem(res, 422, "VALIDATION_FAILED");
      expect(body.errors?.map((e) => e.path)).toContain("cursor");
    });
  }

  // Date.parse() accepts these, Postgres does not: a forged cursor must still be a 422, not a "dependency down".
  for (const t of ["1", "0", "2026", "-271821-04-20T00:00:00.000Z"]) {
    test(`cursor with JS-parseable but non-ISO timestamp t=${JSON.stringify(t)} -> 422 (not 503)`, async ({ request }) => {
      const res = await request.get(`${LIST}?cursor=${cursorOf({ t, id: UUID })}`);
      await expectProblem(res, 422, "VALIDATION_FAILED");
    });
  }

  test("cursor= (empty) is treated as no cursor: same first page", async ({ request }) => {
    const a = await request.get(`${LIST}?limit=5&cursor=`);
    const b = await request.get(`${LIST}?limit=5`);
    expect(a.status()).toBe(200);
    expect((await a.json()).data.map((r: { id: string }) => r.id)).toEqual((await b.json()).data.map((r: { id: string }) => r.id));
  });

  // The cursor carries the exact sort time in microseconds (what the list itself writes).
  test("a well-formed cursor far in the past returns an empty last page with nextCursor null", async ({ request }) => {
    const res = await request.get(`${LIST}?cursor=${cursorOf({ t: "1971-01-01T00:00:00.000000Z", id: UUID })}`);
    expect(res.status()).toBe(200);
    expect(res.headers()["cache-control"]).toBe(CACHE);
    expect(await res.json()).toEqual({ data: [], nextCursor: null });
  });
});
