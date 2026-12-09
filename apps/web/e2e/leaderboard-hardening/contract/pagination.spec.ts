/**
 * Keyset pagination of GET /api/v1/benchmarks/runs.
 * Contract: openapi Conventions "Lists use cursor pagination ... -> { data, nextCursor }"; benchmarks list
 * "newest first"; FINAL-PLAN §6 "listPublishedRuns(cursor) (uses pagination.ts)", §7 "results are ordered by
 * finishedAt desc"; benchmarks.ts "Newest first, keyset-paginated on (finished_at, id)".
 * Walking every page must yield every published run exactly once (no duplicates, no gaps).
 * Other people's published runs may exist: assertions only look at our own rows (prefix e2e-lbh2-).
 */
import { expect, test } from "@playwright/test";
import { CACHE, LIST, closeDb, deleteMine, idFamily, makeSummary, seedRun, walk, type Item } from "./h2-support";

const shared = "2002-03-04T05:06:07.890Z"; // 25 runs share this exact (millisecond) finished_at
const sameTs: string[] = []; // expected order: id desc
const ordered: string[] = []; // distinct timestamps, newest first
let subMs: string[] = []; // three runs in one millisecond, differing in microseconds; expected order (full ts desc)
let refused: string[] = []; // published but refused by toPublicRun(), interleaved at the shared timestamp
let nullFinished = "";


test.beforeAll(async () => {
  for (let i = 0; i < 25; i++) sameTs.push((await seedRun({ tag: `same${i}`, finishedAt: shared })).id);
  sameTs.sort().reverse();
  // Distinct times, newest first.
  for (const [i, ago] of ["1 minute", "3 hours", "2 days", "40 days"].entries())
    ordered.push((await seedRun({ tag: `ord${i}`, finishedAt: `${new Date(Date.now() - parseAgo(ago)).toISOString()}` })).id);
  // Sub-millisecond: R1 newest (…4567.890600), R2 (…890500), R3 (…890400); ids increase R1<R2<R3, so the order of the
  // full timestamp disagrees with (ms, id desc). Any page boundary inside the group exposes the keyset mismatch.
  const fam = idFamily();
  const base = "2003-04-05 06:07:08.890";
  subMs = [
    (await seedRun({ id: fam(1), tag: "us1", finishedAt: `${base}600+00` })).id,
    (await seedRun({ id: fam(2), tag: "us2", finishedAt: `${base}500+00` })).id,
    (await seedRun({ id: fam(3), tag: "us3", finishedAt: `${base}400+00` })).id,
  ];
  // Published rows the public gate refuses (bad summary, local variant, summary/DB mode mismatch).
  refused = [
    (await seedRun({ tag: "bad", finishedAt: shared, summary: { hello: "world" } })).id,
    (await seedRun({ tag: "local", finishedAt: shared, editSummary: (s) => ((s as Record<string, unknown>).variant = "local") })).id,
    (await seedRun({ tag: "modemix", finishedAt: shared, editSummary: (s) => ((s as Record<string, unknown>).mode = "full") })).id,
    // unpublished and smoke rows at the same instant must not show up either
    (await seedRun({ tag: "unpub", finishedAt: shared, published: false })).id,
    (await seedRun({ tag: "smoke", finishedAt: shared, published: false, mode: "smoke" })).id,
    (await seedRun({ tag: "running", finishedAt: shared, published: false, status: "running" })).id,
  ];
  nullFinished = (await seedRun({ tag: "nullfin", finishedAt: null, publishedAt: "2001-01-01T00:00:00Z" })).id;
});

test.afterAll(async () => {
  await deleteMine();
  await closeDb();
});

function parseAgo(s: string) {
  const [n, unit] = s.split(" ");
  const mult: Record<string, number> = { minute: 60e3, hours: 3600e3, days: 86400e3 };
  return Number(n) * mult[unit];
}

const mine = (items: Item[], ids: string[]) => items.filter((r) => ids.includes(r.id)).map((r) => r.id);
const dupes = (ids: string[]) => ids.filter((x, i) => ids.indexOf(x) !== i);

for (const limit of [1, 7, 20, 50]) {
  test(`limit=${limit}: 25 runs sharing one timestamp come back exactly once each, ordered by id desc`, async ({ request }) => {
    const { items, complete } = await walk(request, limit);
    expect(complete).toBe(true);
    const got = mine(items, sameTs);
    expect(dupes(got), "duplicates").toEqual([]);
    expect(sameTs.filter((id) => !got.includes(id)), "gaps").toEqual([]);
    expect(got).toEqual(sameTs);
  });
}

test("no run id appears twice anywhere in a full walk (limit=3)", async ({ request }) => {
  const { items, complete } = await walk(request, 3);
  expect(complete).toBe(true);
  expect(dupes(items.map((r) => r.id))).toEqual([]);
});

test("distinct finish times: newest first, finishedAt non-increasing across pages", async ({ request }) => {
  const { items } = await walk(request, 2);
  expect(mine(items, ordered)).toEqual(ordered);
  const ours = items.filter((r) => [...ordered, ...sameTs].includes(r.id));
  const t = ours.map((r) => Date.parse(r.finishedAt!));
  expect([...t].sort((a, b) => b - a)).toEqual(t);
});

for (const limit of [1, 2]) {
  test(`limit=${limit}: runs finishing in the same millisecond (microseconds apart) are neither skipped nor repeated`, async ({ request }) => {
    const { items, complete } = await walk(request, limit);
    expect(complete).toBe(true);
    const got = mine(items, subMs);
    expect(dupes(got), "duplicates").toEqual([]);
    expect(subMs.filter((id) => !got.includes(id)), "gaps").toEqual([]);
  });
}

test("refused, unpublished, smoke and running rows at the same instant never appear and do not break the walk", async ({ request }) => {
  const { items, complete } = await walk(request, 4);
  expect(complete).toBe(true);
  expect(mine(items, refused)).toEqual([]);
  expect(mine(items, sameTs)).toEqual(sameTs);
});

test("a page made only of refused rows still carries a nextCursor that leads on (no premature end)", async ({ request }) => {
  // limit=1 walks every row; refused rows yield empty pages, and the walk must still reach rows after them.
  const { items, pages, complete } = await walk(request, 1);
  expect(complete).toBe(true);
  expect(mine(items, sameTs)).toEqual(sameTs);
  expect(mine(items, [nullFinished])).toEqual([nullFinished]);
  expect(pages.at(-1)!.cursor).toBeNull();
});

test("default page size is 20 when limit is absent (more than 20 published runs exist)", async ({ request }) => {
  const res = await request.get(LIST);
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toBe(CACHE);
  const body = await res.json();
  expect(body.data.length).toBeLessThanOrEqual(20);
  expect(body.nextCursor).not.toBeNull();
  // 20 rows were read; refused rows may make it shorter, never longer.
});

test("the same cursor returns the same page twice (deterministic keyset)", async ({ request }) => {
  const p1 = await (await request.get(`${LIST}?limit=10`)).json();
  expect(p1.nextCursor).toBeTruthy();
  const a = await (await request.get(`${LIST}?limit=10&cursor=${encodeURIComponent(p1.nextCursor)}`)).json();
  const b = await (await request.get(`${LIST}?limit=10&cursor=${encodeURIComponent(p1.nextCursor)}`)).json();
  expect(a).toEqual(b);
  const ids1 = p1.data.map((r: Item) => r.id);
  for (const r of a.data as Item[]) expect(ids1).not.toContain(r.id);
});

test("a cursor from a small page continues correctly with a bigger limit (no overlap, nothing skipped)", async ({ request }) => {
  const full = await walk(request, 50);
  const p1 = await (await request.get(`${LIST}?limit=3`)).json();
  const rest = await (await request.get(`${LIST}?limit=50&cursor=${encodeURIComponent(p1.nextCursor)}`)).json();
  const combined = [...p1.data, ...rest.data].map((r: Item) => r.id);
  expect(dupes(combined)).toEqual([]);
  // Other testers add/remove their own runs concurrently, so compare only our stable rows.
  const ours = [...ordered, ...sameTs, ...subMs, nullFinished];
  const myComb = combined.filter((id) => ours.includes(id));
  const myFull = full.items.map((r) => r.id).filter((id) => ours.includes(id));
  expect(myComb.length).toBeGreaterThan(0);
  expect(myComb).toEqual(myFull.slice(0, myComb.length));
});

test("list items are the BenchmarkRunSummary shape with Money as a decimal string and UTC date-time", async ({ request }) => {
  const { items } = await walk(request, 50);
  const ours = items.filter((r) => sameTs.includes(r.id));
  expect(ours.length).toBe(25);
  for (const r of ours) {
    expect(Object.keys(r).sort()).toEqual(
      ["baseModels", "ciWarning", "costBasis", "draftSettings", "finishedAt", "gitCommit", "gpuType", "id", "imageCount", "mode", "name", "promptSetVersion", "subjectCount", "subjectMode", "subjectSet", "totalCostUsd"].sort(),
    );
    expect(r.totalCostUsd).toMatch(/^\d+\.\d+$/);
    expect(r.finishedAt).toBe(shared);
    expect(["quick", "full"]).toContain(r.mode);
  }
});

test("a published run with NULL finished_at: displayed finishedAt stays consistent with the newest-first order", async ({ request }) => {
  // Plan §7: "results are ordered by finishedAt desc". The row sorts by published_at (2001) but must not display a
  // newer finishedAt than rows listed before it.
  const { items } = await walk(request, 50);
  const idx = items.findIndex((r) => r.id === nullFinished);
  expect(idx).toBeGreaterThanOrEqual(0);
  const shown = items[idx].finishedAt;
  if (shown !== null) {
    const before = items.slice(0, idx).filter((r) => r.finishedAt).map((r) => Date.parse(r.finishedAt!));
    for (const t of before) expect(Date.parse(shown)).toBeLessThanOrEqual(t);
  }
});

test("seed summaries are well-formed (sanity: the fixture passes the gate)", async ({ request }) => {
  const res = await request.get(`${LIST}/${sameTs[0]}`);
  expect(res.status()).toBe(200);
  expect(makeSummary("x").variant).toBe("public");
});
