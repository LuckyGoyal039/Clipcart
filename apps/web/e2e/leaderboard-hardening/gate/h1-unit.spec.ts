/**
 * Unit level: toPublicRun() / toRunSummary() / toRunBody() as the one public gate.
 * References: FINAL-PLAN R9, §1.4, §3.5, §6 (API + samples), §7; openapi BenchmarkRun / BenchmarkCi95;
 * public-run.ts doc comment.
 */
import { expect, test } from "@playwright/test";
import fixture from "../../../src/lib/leaderboard/fixture-run.json";
import { toPublicRun, toRunBody, toRunSummary, THUMB_URL, type StoredRun } from "../../../src/lib/leaderboard/public-run";
import { pairedDiffs, notices } from "../../../src/lib/leaderboard/view";
import { clone, goodHostileSummary, oddCis, ODD_CI, type Any } from "./h1-seed";

const ID = "6f1c1a52-7a3e-4d6f-9a0b-6c2d1e3f4a5b";
const stored = (over: Partial<StoredRun> = {}, summary: unknown = clone(fixture)): StoredRun => ({
  id: ID,
  name: "e2e-lbh1-unit",
  mode: "quick",
  status: "done",
  published: true,
  gitDirty: false,
  finishedAt: "2026-12-08T23:41:07.000Z",
  summary,
  ...over,
});
const ok = (s: StoredRun) => {
  const r = toPublicRun(s);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.run;
};
const PRIVATE = ["S101", "S90", "X-Amz", "amazonaws", "s3://", "javascript:", "data:image", "evil.example", "/../", "subjects-private", "LBH1-UNKNOWN", "privateSubjects", "storageKey", "signedUrl", "perSubject", "rawScores", "localDir", "localReportPath"];
const ciValues = (v: unknown): unknown[] => {
  const out: unknown[] = [];
  const walk = (x: unknown, key = "") => {
    if (Array.isArray(x)) {
      if (/ci95$/i.test(key)) out.push(x);
      else x.forEach((y) => walk(y));
    } else if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) walk(y, k);
    else if (/ci95$/i.test(key) && x !== null) out.push(x);
  };
  walk(v);
  return out;
};
const withoutThreshold = (run: Any) => ({ ...run, threshold: undefined });

test.describe("row-level gate (plan §5 CHECK, §6, openapi: never smoke, unfinished or dirty-tree)", () => {
  for (const [over, reason] of [
    [{ published: false }, "not_published"],
    [{ status: "running" }, "not_done"],
    [{ status: "paused" }, "not_done"],
    [{ status: "failed" }, "not_done"],
    [{ status: "DONE" }, "not_done"],
    [{ mode: "smoke" }, "mode"],
    [{ mode: "QUICK" }, "mode"],
    [{ gitDirty: true }, "dirty"],
    [{ summary: null }, "no_summary"],
    [{ summary: undefined }, "no_summary"],
  ] as const) {
    test(`refuses ${JSON.stringify(over)}`, () => {
      const r = toPublicRun(stored(over as Partial<StoredRun>));
      expect(r.ok).toBe(false);
      expect(r).toEqual({ ok: false, reason });
    });
  }
});

test.describe("summary-level gate", () => {
  test("local variant, missing variant and a smoke summary are refused (plan §4 'public and local variants')", () => {
    for (const edit of [(s: Any) => (s.variant = "local"), (s: Any) => delete s.variant, (s: Any) => (s.variant = "PUBLIC"), (s: Any) => (s.mode = "smoke")]) {
      const s: Any = clone(fixture);
      edit(s);
      expect(toPublicRun(stored({}, s)).ok).toBe(false);
    }
  });

  test("summary mode differing from the row is refused", () => {
    expect(toPublicRun(stored({ mode: "quick" }, { ...clone(fixture), mode: "full" }))).toEqual({ ok: false, reason: "mode_mismatch" });
  });

  test("HTML / script in a method name refuses the whole summary (leaderboard, pairedDiff a/b)", () => {
    const a: Any = clone(fixture);
    a.leaderboard[0].faceMethod = "<script>alert(1)</script>";
    expect(toPublicRun(stored({}, a)).ok).toBe(false);
    const b: Any = clone(fixture);
    b.pairedDiff[0].a = '"><img src=x onerror=alert(1)>';
    expect(toPublicRun(stored({}, b)).ok).toBe(false);
    const c: Any = clone(fixture);
    c.byCategory[0].leaderboard[0].faceMethod = "Instant ID";
    expect(toPublicRun(stored({}, c)).ok).toBe(false);
  });

  test("NaN / Infinity / -Infinity anywhere numeric refuse the summary (schema comment: never reach the page)", () => {
    const edits: ((s: Any) => void)[] = [
      (s) => (s.ceiling = Infinity),
      (s) => (s.leaderboard[0].arcfaceMean = NaN),
      (s) => (s.leaderboard[0].identityPassRateCi95 = [NaN, 1]),
      (s) => (s.threshold.arcface = -Infinity),
      (s) => (s.pairedDiff[0].value = Infinity),
      (s) => (s.samples[0].arcface = NaN),
      (s) => (s.threshold.floorFar = { instantid: Infinity }),
    ];
    for (const [i, e] of edits.entries()) {
      const s: Any = clone(fixture);
      e(s);
      expect(toPublicRun(stored({}, s)).ok, `edit ${i}`).toBe(false);
    }
  });

  // openapi Money: type string, pattern ^\d+\.\d+$ (totalCostUsd, costPerImageUsd); "never NaN" (plan §3.5).
  test("money strings that are not decimals are refused or served as valid Money decimals", () => {
    for (const bad of ["abc", "NaN", "Infinity", "-1", "1e308", "0x10", "1,5"]) {
      const s: Any = clone(fixture);
      s.totalCostUsd = bad;
      s.leaderboard[0].costPerImageUsd = bad;
      const r = toPublicRun(stored({}, s));
      if (r.ok) {
        const body = toRunBody(r.run) as Any;
        expect.soft(body.totalCostUsd, `totalCostUsd from ${bad}`).toMatch(/^\d+\.\d+$/);
        expect.soft(toRunSummary(r.run).totalCostUsd, `list totalCostUsd from ${bad}`).toMatch(/^\d+\.\d+$/);
        expect.soft(body.leaderboard[0].costPerImageUsd, `costPerImageUsd from ${bad}`).toMatch(/^\d+\.\d+$/);
      }
    }
  });

  test("negative counts and a reversed interval are refused", () => {
    for (const e of [(s: Any) => (s.subjectCount = -1), (s: Any) => (s.imageCount = -5), (s: Any) => (s.leaderboard[0].n = -1), (s: Any) => (s.pairedDiff[0].ci95 = [1, 0])]) {
      const s: Any = clone(fixture);
      e(s);
      expect(toPublicRun(stored({}, s)).ok).toBe(false);
    }
  });

  test("the row's id and name win over a spoofed id/name inside the summary", () => {
    const s: Any = clone(fixture);
    s.id = "00000000-0000-4000-8000-00000000beef";
    s.name = "spoofed";
    const run = ok(stored({}, s));
    expect(run.id).toBe(ID);
    expect(run.name).toBe("e2e-lbh1-unit");
    expect(JSON.stringify(toRunBody(run))).not.toContain("beef");
  });
});

test.describe("samples (plan R8/R9 + openapi: committed thumbnails under /bench/<slug>/ of public subjects only)", () => {
  test("the hostile summary keeps only the fixture samples (the HTML-labelled sample has an unknown category)", () => {
    const run = ok(stored({}, goodHostileSummary("x")));
    expect(run.samples.length).toBe(fixture.samples.length);
    const codes = new Set(run.config.subjectCodes);
    for (const x of run.samples) {
      expect(codes.has(x.subjectCode)).toBe(true);
      expect(x.thumbUrl).toMatch(THUMB_URL);
      expect(["reference", "instantid", "prompt_only"]).toContain(x.faceMethod);
    }
  });

  test("no private code, storage link, traversal or unknown key survives anywhere in the body", () => {
    const body = toRunBody(ok(stored({}, goodHostileSummary("x"))));
    const text = JSON.stringify(body);
    for (const m of PRIVATE) expect(text, m).not.toContain(m);
  });

  const BAD = [
    "/bench/fixture-quick/S01.webp?X-Amz-Signature=1",
    "/bench/fixture-quick/S01.webp#x",
    "/bench/fixture-quick/S01.webp\n",
    "/bench/fixture-quick/S01.webp\u0000",
    "/bench/fixture-quick/..%2f..%2fx.webp",
    "/bench/fixture-quick/a..webp",
    "/bench/..fixture/x.webp",
    "/bench/fixture-quick/%2e%2e/x.webp",
    "/bench/Fixture-Quick/x.webp",
    "/bench/ab/x.webp",
    "/bench/fixture-quick/.hidden.webp",
    "/bench/fixture-quick/x.WEBP",
    "/bench/fixture-quick/x.svg",
    "/BENCH/fixture-quick/x.webp",
    "/bench//x.webp",
    "/bench/fixture-quick/x.webp/",
    "/bench\\fixture-quick\\x.webp",
    "bench/fixture-quick/x.webp",
    "./bench/fixture-quick/x.webp",
    "//evil.example/bench/fixture-quick/x.webp",
    "/\\evil.example/bench/fixture-quick/x.webp",
    "https://evil.example/bench/fixture-quick/x.webp",
    "javascript:alert(1)//.webp",
    "JaVaScRiPt:alert(1)",
    "data:image/webp;base64,AAAA",
    "vbscript:msgbox(1)",
    "blob:http://localhost:3001/x",
    "s3://bucket/bench/x.webp",
    "/api/v1/photos/123/download",
    "/u/123/photo.webp",
    "/bench/fixture-quick/x∕y.webp",
    "/bench/fixture-quick/x .webp",
    "",
  ];
  test(`every one of ${BAD.length} hostile thumbUrls is dropped`, () => {
    const s: Any = clone(fixture);
    const base = s.samples[1];
    s.samples = [base, ...BAD.map((u) => ({ ...base, thumbUrl: u }))];
    const run = ok(stored({}, s));
    expect(run.samples.map((x) => x.thumbUrl)).toEqual([base.thumbUrl]);
  });

  test("subject-code look-alikes and non-public subjects are dropped, also for the reference photo", () => {
    const s: Any = clone(fixture);
    const base = s.samples[1];
    const ref = s.samples[0];
    s.samples = [
      ...["s01", "S01 ", " S01", "S001", "S1", "S05", "S101", "S90", "", "S01​"].map((c) => ({ ...base, subjectCode: c })),
      { ...ref, subjectCode: "S101", thumbUrl: "/bench/fixture-quick/ref-S101.webp" },
    ];
    expect(ok(stored({}, s)).samples).toEqual([]);
  });

  test("samples of methods not in the leaderboard are dropped (incl. 'lora' and HTML)", () => {
    const s: Any = clone(fixture);
    const base = s.samples[1];
    s.samples = ["lora", "pulid", "<script>", "REFERENCE", "Reference", "instantid ", ""].map((m) => ({ ...base, faceMethod: m }));
    expect(ok(stored({}, s)).samples).toEqual([]);
  });

  test("a config without subjectCodes publishes no samples at all", () => {
    const s: Any = clone(fixture);
    delete s.config.subjectCodes;
    expect(ok(stored({}, s)).samples).toEqual([]);
  });

  test("an invalid subject code inside config.subjectCodes never lets a sample through", () => {
    const s: Any = clone(fixture);
    s.config.subjectCodes = ["S01", "../S101", "<b>S90</b>"];
    s.samples.push({ ...s.samples[1], subjectCode: "../S101" }, { ...s.samples[1], subjectCode: "<b>S90</b>" });
    const r = toPublicRun(stored({}, s));
    if (r.ok) expect(JSON.stringify(r.run.samples)).not.toMatch(/S101|S90/);
  });

  test("10 000 hostile samples are filtered quickly (no ReDoS in the thumb check)", () => {
    const s: Any = clone(fixture);
    const base = s.samples[1];
    const evil = "/bench/fixture-quick/" + "a".repeat(150) + "!".repeat(5000) + ".webp";
    s.samples = Array.from({ length: 10_000 }, (_, i) => ({ ...base, thumbUrl: i % 2 ? evil : `/bench/fixture-quick/${"a-".repeat(70)}${i}.webpx` }));
    const t0 = Date.now();
    const run = ok(stored({}, s));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(run.samples).toEqual([]);
  });
});

test.describe("intervals with too few subjects (plan §1.4/§3.5, openapi BenchmarkCi95: null with fewer than 3 subjects)", () => {
  for (const n of [0, 1, 2]) {
    test(`subjectCount ${n}: every subject-based interval is null, ciWarning too_few_subjects`, () => {
      const s: Any = clone(fixture);
      s.subjectCount = n;
      s.leaderboard.forEach(oddCis);
      s.byCategory.forEach((c: Any) => c.leaderboard.forEach(oddCis));
      s.pools.forEach((p: Any) => p.leaderboard.forEach(oddCis));
      s.pairedDiff.forEach((d: Any) => (d.ci95 = [...ODD_CI]));
      const run = ok(stored({}, s));
      expect(run.ciWarning).toBe("too_few_subjects");
      expect(ciValues(withoutThreshold(toRunBody(run)))).toEqual([]);
      expect(JSON.stringify(withoutThreshold(toRunBody(run)))).not.toContain("0.4321");
      // the derived view never shows an interval either
      for (const d of pairedDiffs(run)) expect(d.ci95).toBeNull();
      expect(notices(run).map((x) => x.id)).toContain("too-few-subjects");
    });
  }

  test("subjectCount 3 keeps the intervals (boundary)", () => {
    const s: Any = clone(fixture);
    s.subjectCount = 3;
    const run = ok(stored({}, s));
    expect(run.leaderboard[0].identityPassRateCi95).not.toBeNull();
  });

  test("a pool of 2 consented subjects shows no intervals even when the run has 6 subjects", () => {
    const s: Any = clone(fixture);
    s.subjectCount = 6;
    const pool = clone(s.pools[0]);
    pool.pool = "consented";
    pool.subjectCount = 2;
    pool.leaderboard.forEach(oddCis);
    s.pools.push(pool);
    const run = ok(stored({}, s));
    const p = toRunBody(run).pools.find((x) => x.pool === "consented")!;
    expect(ciValues(p)).toEqual([]);
  });
});

test.describe("contract shape of what leaves the gate", () => {
  test("pools are only synthetic / consented (openapi enum; R9 local subjects never published)", () => {
    const s: Any = clone(fixture);
    const local = clone(s.pools[0]);
    local.pool = "local";
    s.pools.push(local);
    const r = toPublicRun(stored({}, s));
    if (r.ok) for (const p of toRunBody(r.run).pools) expect(["synthetic", "consented"]).toContain(p.pool);
  });

  test("the list item carries exactly the BenchmarkRunSummary keys (no samples, config, threshold)", () => {
    const sum = toRunSummary(ok(stored({}, goodHostileSummary("x"))));
    expect(Object.keys(sum).sort()).toEqual(
      ["baseModels", "ciWarning", "costBasis", "draftSettings", "finishedAt", "gitCommit", "gpuType", "id", "imageCount", "mode", "name", "promptSetVersion", "subjectCount", "subjectMode", "subjectSet", "totalCostUsd"].sort(),
    );
    for (const m of PRIVATE) expect(JSON.stringify(sum), m).not.toContain(m);
  });

  test("the detail body has no keys outside the BenchmarkRun schema", () => {
    const body = toRunBody(ok(stored({}, goodHostileSummary("x")))) as Any;
    const allowedTop = ["id", "name", "mode", "variant", "baseModels", "subjectCount", "imageCount", "totalCostUsd", "gitCommit", "finishedAt", "promptSetVersion", "subjectSet", "subjectMode", "costBasis", "gpuType", "ciWarning", "draftSettings", "config", "threshold", "leaderboard", "ceiling", "pairedDiff", "headline", "rankingFlipsWithoutCopies", "byCategory", "pools", "samples", "flags"];
    for (const k of Object.keys(body)) expect(allowedTop, k).toContain(k);
    for (const k of Object.keys(body.config)) expect(["methods", "subjectCodes", "promptIds", "seeds", "settings", "analyzerVersion", "modelRevisions"], k).toContain(k);
    for (const x of body.samples) expect(Object.keys(x).sort()).toEqual(["arcface", "category", "faceMethod", "pass", "promptId", "seed", "subjectCode", "thumbUrl"]);
  });

  test("huge finite numbers refuse the summary, so they never reach the derived view", () => {
    const s: Any = clone(fixture);
    s.pairedDiff.forEach((d: Any) => {
      d.value = 1e308;
      d.ci95 = [-1e308, 1e308];
    });
    s.byCategory.forEach((c: Any) => c.leaderboard.forEach((x: Any) => ((x.clipMean = 1e308), (x.clipMeanCi95 = [-1e308, 1e308]))));
    expect(toPublicRun(stored({}, s))).toEqual({ ok: false, reason: "bad_summary" });
  });
});
