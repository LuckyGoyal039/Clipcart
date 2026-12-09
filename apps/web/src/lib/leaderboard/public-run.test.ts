/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import fixture from "./fixture-run.json";
import { toPublicRun, toRunBody, toRunSummary, type StoredRun } from "./public-run";

const ID = "5b0c1a52-7a3e-4d6f-9a0b-6c2d1e3f4a5b";
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

function stored(over: Partial<StoredRun> = {}, summary: unknown = clone(fixture)): StoredRun {
  return { id: ID, name: "quick-2026-12-08", mode: "quick", status: "done", published: true, gitDirty: false, finishedAt: "2026-12-08T23:41:07.000Z", summary, ...over };
}

function okRun(s: StoredRun) {
  const r = toPublicRun(s);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.run;
}

describe("toPublicRun: what may be shown", () => {
  it("accepts the bench's own public summary and takes id, name and date from the row", () => {
    const run = okRun(stored());
    expect(run.id).toBe(ID);
    expect(run.name).toBe("quick-2026-12-08");
    expect(run.leaderboard.map((r) => r.faceMethod).sort()).toEqual(["instantid", "prompt_only"]);
    expect(run.samples.length).toBe(fixture.samples.length);
    expect(run.totalCostUsd).toBe(0);
    expect(run.leaderboard[0].costPerImageUsd).toBe(0);
  });

  it.each([
    [{ published: false }, "not_published"],
    [{ status: "paused" }, "not_done"],
    [{ mode: "smoke" }, "mode"],
    [{ gitDirty: true }, "dirty"],
    [{ summary: null }, "no_summary"],
  ] as const)("refuses %o", (over, reason) => {
    expect(toPublicRun(stored(over as Partial<StoredRun>))).toEqual({ ok: false, reason });
  });

  it("refuses the local variant, a smoke summary and a malformed summary", () => {
    expect(toPublicRun(stored({}, { ...clone(fixture), variant: "local" }))).toEqual({ ok: false, reason: "bad_summary" });
    expect(toPublicRun(stored({}, { ...clone(fixture), mode: "smoke" }))).toEqual({ ok: false, reason: "bad_summary" });
    expect(toPublicRun(stored({}, { ...clone(fixture), leaderboard: [] }))).toEqual({ ok: false, reason: "bad_summary" });
    expect(toPublicRun(stored({}, "not json"))).toEqual({ ok: false, reason: "bad_summary" });
    const reversed = clone(fixture);
    reversed.leaderboard[0].arcfaceMeanCi95 = [0.6, 0.4];
    expect(toPublicRun(stored({}, reversed)).ok).toBe(false);
  });

  it("refuses a summary whose mode differs from the row", () => {
    expect(toPublicRun(stored({ mode: "full" }))).toEqual({ ok: false, reason: "mode_mismatch" });
  });

  it("drops samples of subjects that are not public, storage links and paths outside /bench", () => {
    const s = clone(fixture);
    const base = s.samples[1];
    s.samples.push(
      { ...base, subjectCode: "S101", thumbUrl: "/bench/fixture-quick/S101.webp" }, // a local consented person
      { ...base, subjectCode: "S90", thumbUrl: "/bench/fixture-quick/S90.webp" }, // the dev subject
      { ...base, thumbUrl: "https://bucket.example/bench/x.webp?X-Amz-Signature=abc" },
      { ...base, thumbUrl: "/bench/fixture-quick/../../secret.webp" },
      { ...base, thumbUrl: "/u/123/photo.webp" },
      { ...base, faceMethod: "pulid" }, // not a method of this run
    );
    const run = okRun(stored({}, s));
    expect(run.samples.length).toBe(fixture.samples.length);
    const text = JSON.stringify(run.samples);
    expect(text).not.toContain("S101");
    expect(text).not.toContain("S90");
    expect(text).not.toContain("X-Amz");
    expect(text).not.toContain("..");
  });

  it("shows no samples when the run does not list its public subjects", () => {
    const s = clone(fixture) as Record<string, unknown>;
    s.config = {};
    expect(okRun(stored({}, s)).samples).toEqual([]);
  });

  it("strips every interval below 3 subjects", () => {
    const s = clone(fixture);
    s.subjectCount = 2;
    const run = okRun(stored({}, s));
    expect(run.ciWarning).toBe("too_few_subjects");
    const all = JSON.stringify([run.leaderboard, run.byCategory, run.pools, run.pairedDiff.map((d) => d.ci95)]);
    expect(all).not.toMatch(/Ci95":\[/);
    expect(run.pairedDiff.every((d) => d.ci95 === null)).toBe(true);
  });

  it("drops unknown keys", () => {
    const s = { ...clone(fixture), secretPath: "C:/Users/x", localSubjects: ["S101"] };
    const run = okRun(stored({}, s)) as Record<string, unknown>;
    expect(run.secretPath).toBeUndefined();
    expect(run.localSubjects).toBeUndefined();
  });
});

describe("API bodies", () => {
  it("the list item has the BenchmarkRunSummary keys only, money as a decimal string", () => {
    const sum = toRunSummary(okRun(stored()));
    expect(Object.keys(sum).sort()).toEqual(
      ["baseModels", "ciWarning", "costBasis", "draftSettings", "finishedAt", "gitCommit", "gpuType", "id", "imageCount", "mode", "name", "promptSetVersion", "subjectCount", "subjectMode", "subjectSet", "totalCostUsd"].sort(),
    );
    expect(sum.totalCostUsd).toBe("0.0000");
  });

  it("the detail body keeps the contract's money strings", () => {
    const body = toRunBody(okRun(stored()));
    expect(body.totalCostUsd).toBe("0.0000");
    expect(body.leaderboard[0].costPerImageUsd).toBe("0.0000");
    expect(body.variant).toBe("public");
  });
});

describe("hostile-round regressions", () => {
  it.each(["NaN", "-1", "-1.5", "Infinity", "1e308", "free", "1,000", " 1.0", ""])("refuses a run whose totalCostUsd is %j", (v) => {
    expect(toPublicRun(stored({}, { ...clone(fixture), totalCostUsd: v })).ok).toBe(false);
  });

  it.each(["n/a", "NaN", "-0.5", "1e+308"])("refuses a run whose costPerImageUsd is %j", (v) => {
    const s = clone(fixture) as Record<string, any>;
    s.leaderboard[0].costPerImageUsd = v;
    expect(toPublicRun(stored({}, s)).ok).toBe(false);
  });

  it.each([-1, 1e308, -1e308, 1.5])("refuses money as the number %d when out of range", (v) => {
    expect(toPublicRun(stored({}, { ...clone(fixture), totalCostUsd: v })).ok).toBe(v >= 0 && v <= 1e9);
  });

  it("serves valid money as a Money decimal string", () => {
    const run = okRun(stored({}, { ...clone(fixture), totalCostUsd: "1.25" }));
    expect(toRunBody(run).totalCostUsd).toMatch(/^\d+\.\d+$/);
    expect(toRunSummary(run).totalCostUsd).toBe("1.2500");
  });

  it("strips the intervals of a pool with fewer than 3 subjects, keeps the others", () => {
    const s = clone(fixture) as Record<string, any>;
    s.subjectCount = 6;
    const lb = s.pools[0].leaderboard;
    s.pools = [
      { pool: "synthetic", subjectCount: 4, leaderboard: lb },
      { pool: "consented", subjectCount: 2, leaderboard: lb.map((r: Record<string, unknown>) => ({ ...r, arcfaceMeanCi95: [0.4321, 0.8765] })) },
    ];
    const run = okRun(stored({}, s));
    expect(JSON.stringify(run.pools[1])).not.toContain("0.4321");
    expect(run.pools[1].leaderboard.every((r) => r.identityPassRateCi95 === null && r.arcfaceMeanCi95 === null)).toBe(true);
    expect(run.pools[0].leaderboard[0].identityPassRateCi95).not.toBeNull();
  });

  it.each([
    ["a pool outside the public enum", (s: Record<string, any>) => (s.pools[0].pool = "local")],
    ["an unknown ciWarning", (s: Record<string, any>) => (s.ciWarning = "whatever")],
    ["an unknown subjectMode", (s: Record<string, any>) => (s.subjectMode = "private")],
    ["an unknown ciBasis", (s: Record<string, any>) => (s.byCategory[0].ciBasis = "pixels")],
    ["an unknown category", (s: Record<string, any>) => (s.byCategory[0].category = "c".repeat(400))],
    ["a pass rate of 1e308", (s: Record<string, any>) => (s.leaderboard[1].identityPassRate = 1e308)],
    ["a pass rate above 1", (s: Record<string, any>) => (s.leaderboard[1].identityPassRate = 1.01)],
    ["a negative detect rate", (s: Record<string, any>) => (s.leaderboard[0].faceDetectRate = -0.1)],
    ["a huge interval", (s: Record<string, any>) => (s.leaderboard[0].arcfaceMeanCi95 = [-1e308, 1e308])],
    ["an ArcFace mean above 1", (s: Record<string, any>) => (s.leaderboard[0].arcfaceMean = 3)],
    ["a CLIP score above 100", (s: Record<string, any>) => (s.leaderboard[0].clipMean = 1000)],
    ["a floorFar above 1", (s: Record<string, any>) => (s.threshold.floorFar = { instantid: 1e308 })],
    ["a paired pass-rate difference above 1", (s: Record<string, any>) => (s.pairedDiff[0].value = 1.5)],
  ])("refuses %s", (_name, edit) => {
    const s = clone(fixture) as Record<string, any>;
    edit(s);
    expect(toPublicRun(stored({}, s))).toEqual({ ok: false, reason: "bad_summary" });
  });

  it("drops samples with an unknown category or prompt id (they would also break the layout)", () => {
    const s = clone(fixture) as Record<string, any>;
    const base = s.samples[1];
    s.samples.push(
      { ...base, category: "night" },
      { ...base, category: "c".repeat(400) },
      { ...base, promptId: "closeup-1" + "p".repeat(400) },
      { ...base, promptId: "<script>x</script>" },
    );
    const run = okRun(stored({}, s));
    expect(run.samples.length).toBe(fixture.samples.length);
  });

  it("serves the row's sort time as finishedAt (never the summary's own date)", () => {
    const run = okRun(stored({ finishedAt: "2001-01-01T00:00:00.000Z" }));
    expect(run.finishedAt).toBe("2001-01-01T00:00:00.000Z");
  });
});

describe("toPublicRun: provisional calibration (the owner's recorded override of a failed gate)", () => {
  const OVERRIDE = {
    reason: "Synthetic SDXL faces have heavy-tailed impostor similarity; CI width did not shrink from 30 to 42 identities (0.100 both).",
    date: "2026-12-09",
    approvedBy: "owner",
  };
  /** The fixture turned into what the bench writes for a provisional calibration (ArcFace 0.0998, SFace 0.0874 wide). */
  function provisional(edit: (s: Record<string, any>) => void = () => {}) {
    const s = clone(fixture) as Record<string, any>;
    s.threshold.arcfaceCi95 = [0.4295, 0.5293];
    s.threshold.sfaceCi95 = [0.5673, 0.6547];
    s.threshold.tauCiWidth = { arcface: 0.0998, sface: 0.0874 };
    s.threshold.calibrationStatus = "provisional";
    s.threshold.calibrationOverride = { ...OVERRIDE };
    s.flags = [...s.flags, "provisional_calibration"];
    edit(s);
    return s;
  }

  it("accepts it and keeps the status, the widths and the override", () => {
    const run = okRun(stored({}, provisional()));
    expect(run.threshold.calibrationStatus).toBe("provisional");
    expect(run.threshold.tauCiWidth).toEqual({ arcface: 0.0998, sface: 0.0874 });
    expect(run.threshold.calibrationOverride).toEqual(OVERRIDE);
  });

  it("reads a summary from before the field as passed (only a passed gate could run then)", () => {
    const s = clone(fixture) as Record<string, any>;
    delete s.threshold.calibrationStatus;
    delete s.threshold.tauCiWidth;
    delete s.threshold.calibrationOverride;
    expect(okRun(stored({}, s)).threshold.calibrationStatus).toBe("passed");
  });

  it.each([
    // hostile: a provisional calibration dressed up as passed
    ["claims passed while its interval is wider than the gate", (s: Record<string, any>) => {
      s.threshold.calibrationStatus = "passed";
      s.threshold.calibrationOverride = null;
      s.flags = s.flags.filter((f: string) => f !== "provisional_calibration");
    }],
    ["claims passed while carrying the owner's override", (s: Record<string, any>) => {
      s.threshold.calibrationStatus = "passed";
      s.threshold.arcfaceCi95 = [0.45, 0.52];
      s.threshold.tauCiWidth = { arcface: 0.07, sface: 0.0874 };
      s.flags = s.flags.filter((f: string) => f !== "provisional_calibration");
    }],
    ["claims passed while flagged provisional_calibration", (s: Record<string, any>) => {
      s.threshold.calibrationStatus = "passed";
      s.threshold.calibrationOverride = null;
      s.threshold.arcfaceCi95 = [0.45, 0.52];
      s.threshold.tauCiWidth = { arcface: 0.07, sface: 0.0874 };
    }],
    ["claims passed and hides the width (states a narrow one)", (s: Record<string, any>) => {
      s.threshold.calibrationStatus = "passed";
      s.threshold.calibrationOverride = null;
      s.threshold.tauCiWidth = { arcface: 0.05, sface: 0.05 };
      s.flags = s.flags.filter((f: string) => f !== "provisional_calibration");
    }],
    ["is provisional without the override", (s: Record<string, any>) => (s.threshold.calibrationOverride = null)],
    ["is provisional with an empty reason", (s: Record<string, any>) => (s.threshold.calibrationOverride.reason = "   ")],
    ["is provisional without the flag", (s: Record<string, any>) => (s.flags = s.flags.filter((f: string) => f !== "provisional_calibration"))],
    ["says 'none' (no calibration at all)", (s: Record<string, any>) => (s.threshold.calibrationStatus = "none")],
    ["has a bad override date", (s: Record<string, any>) => (s.threshold.calibrationOverride.date = "yesterday")],
    ["has a negative width", (s: Record<string, any>) => (s.threshold.tauCiWidth.arcface = -1)],
  ])("refuses a summary that %s", (_name, edit) => {
    expect(toPublicRun(stored({}, provisional(edit)))).toEqual({ ok: false, reason: "bad_summary" });
  });

  it("does not let a summary move the gate (a stated maxTauCiWidth is ignored)", () => {
    const s = provisional((x) => {
      x.threshold.calibrationStatus = "passed";
      x.threshold.calibrationOverride = null;
      x.threshold.maxTauCiWidth = 1;
      x.flags = x.flags.filter((f: string) => f !== "provisional_calibration");
    });
    expect(toPublicRun(stored({}, s))).toEqual({ ok: false, reason: "bad_summary" });
  });
});
