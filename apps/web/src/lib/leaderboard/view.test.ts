import { describe, expect, it } from "vitest";
import fixture from "./fixture-run.json";
import { toPublicRun } from "./public-run";
import type { BenchmarkRun } from "./schema";
import { benchRows, categoryChart, costBasisText, costText, headline, LENIENT_NOTE, modeText, notices, pairedDiffs, passNote, provisionalCalibration, rankMethods, sampleMatrix, settingsText, tauWidthText } from "./view";

function fixtureRun(edit: (s: typeof fixture) => void = () => {}): BenchmarkRun {
  const s = JSON.parse(JSON.stringify(fixture));
  edit(s);
  const r = toPublicRun({ id: "5b0c1a52-7a3e-4d6f-9a0b-6c2d1e3f4a5b", name: s.name, mode: s.mode, status: "done", published: true, gitDirty: false, finishedAt: s.finishedAt, summary: s });
  if (!r.ok) throw new Error(r.reason);
  return r.run;
}

describe("rankMethods", () => {
  it("ranks by identity pass rate, labels and colours each method", () => {
    const m = rankMethods(fixtureRun());
    expect(m.map((x) => [x.rank, x.key, x.label, x.slot, x.isBaseline])).toEqual([
      [1, "instantid", "InstantID", 1, false],
      [2, "prompt_only", "Prompt only", 2, true],
    ]);
  });

  it("puts a method without a pass rate last and breaks ties on ArcFace", () => {
    const run = fixtureRun((s) => {
      s.leaderboard[1].identityPassRate = null as unknown as number;
    });
    expect(rankMethods(run).at(-1)!.key).toBe(run.leaderboard[1].faceMethod);
    const tie = fixtureRun((s) => {
      s.leaderboard[0].identityPassRate = 0.5;
      s.leaderboard[1].identityPassRate = 0.5;
    });
    expect(rankMethods(tie)[0].key).toBe("instantid"); // higher ArcFace mean
  });
});

describe("notices", () => {
  it("warns about few subjects, pose copying and draft settings", () => {
    const ids = notices(fixtureRun()).map((n) => n.id);
    expect(ids).toEqual(["few-subjects", "copies-instantid", "draft-settings"]);
    const copy = notices(fixtureRun()).find((n) => n.id === "copies-instantid")!;
    expect(copy.body).toContain("47%");
    expect(copy.body).toContain("89%");
  });

  it("adds the threshold, provisional and ranking-flip warnings when the summary says so", () => {
    const run = fixtureRun((s) => {
      s.threshold.warning = true;
      s.threshold.provisional = true;
      s.rankingFlipsWithoutCopies = true;
      s.ciWarning = null as unknown as string;
      s.draftSettings = false;
    });
    expect(notices(run).map((n) => n.id)).toEqual(["threshold-lenient", "provisional-threshold", "copies-instantid", "ranking-flips"]);
  });

  it("explains missing intervals below 3 subjects", () => {
    const run = fixtureRun((s) => {
      s.subjectCount = 2;
    });
    expect(notices(run)[0]).toMatchObject({ id: "too-few-subjects", tone: "warn" });
  });

  it("describes the run settings", () => {
    expect(settingsText(fixtureRun())).toBe("768 × 768 px, 16 steps, guidance 5, identity strength 0.8");
    expect(settingsText(fixtureRun((s) => (s.config = {} as typeof s.config)))).toBe("reduced resolution and steps");
  });
});

describe("pairedDiffs", () => {
  it("orders the metrics and words the result", () => {
    const d = pairedDiffs(fixtureRun());
    expect(d.map((x) => x.metric)).toEqual(["identityPassRate", "identityPassRateNoCopy", "arcfaceMean", "clipMean"]);
    expect(d[0]).toMatchObject({ valueText: "+94 pts", ciText: "+81 to +100", verdict: "a_better", domain: [-1, 1] });
    expect(d[0].sentence).toBe("InstantID is ahead on identity pass rate: InstantID − Prompt only = +94 pts (95% interval +81 to +100).");
    expect(d[3]).toMatchObject({ verdict: "b_better", valueText: "−3.1" });
    expect(d[3].sentence).toMatch(/^Prompt only is ahead on clip score/);
  });

  it("calls an interval that includes zero unclear", () => {
    const run = fixtureRun((s) => {
      s.pairedDiff[0].value = 0.05;
      s.pairedDiff[0].ci95 = [-0.1, 0.2];
    });
    const d = pairedDiffs(run)[0];
    expect(d.verdict).toBe("unclear");
    expect(d.sentence).toContain("cannot tell them apart");
  });

  // Hostile round: with < 3 subjects the page claimed "the interval includes zero" for an
  // interval that does not exist.
  it("without an interval it says so instead of talking about one", () => {
    const run = fixtureRun((s) => {
      s.subjectCount = 2;
    });
    const d = pairedDiffs(run);
    expect(d.every((x) => x.verdict === "no_interval" && x.ciText === "—")).toBe(true);
    for (const x of d) {
      expect(x.sentence).not.toMatch(/interval includes zero/);
      expect(x.sentence).toContain("With fewer than 3 subjects no uncertainty range is shown");
      expect(x.sentence).not.toMatch(/interval/i);
    }
    expect(headline(run)).toBe(
      "InstantID − Prompt only, identity pass rate: +94 pts. With fewer than 3 subjects no uncertainty range is shown, so this run does not say which is ahead.",
    );
  });
});

describe("headline", () => {
  it("is the pass-rate sentence, plus the ranking flip when the summary reports one", () => {
    expect(headline(fixtureRun())).toMatch(/^InstantID is ahead on identity pass rate/);
    const flipped = headline(fixtureRun((s) => (s.rankingFlipsWithoutCopies = true)))!;
    expect(flipped).toMatch(/^InstantID is ahead on identity pass rate.*The ranking flips when images that copy the reference pose are left out\.$/);
  });
});

describe("threshold warning", () => {
  it("gives every pass rate the lenient note only when the summary warns", () => {
    expect(passNote(fixtureRun())).toBeNull();
    expect(passNote(fixtureRun((s) => (s.threshold.warning = true)))).toBe(LENIENT_NOTE);
    expect(LENIENT_NOTE).toBe("τ may be lenient on generated images");
  });
});

describe("benchRows (reference rows)", () => {
  it("lists the methods in rank order, then the ceiling and one floor per method", () => {
    const rows = benchRows(fixtureRun());
    expect(rows.map((r) => [r.kind, r.key])).toEqual([
      ["method", "instantid"],
      ["method", "prompt_only"],
      ["ceiling", "ref-ceiling"],
      ["floor", "ref-floor-instantid"],
      ["floor", "ref-floor-prompt_only"],
    ]);
    expect(rows[2]).toMatchObject({ label: "Real photo (ceiling)", arcface: 0.74 });
    expect(rows[3]).toMatchObject({ label: "InstantID vs other people (floor)", arcface: 0.0812, falseMatch: 0 });
  });
});

describe("categoryChart", () => {
  it("has the 8 categories in prompt-set order with one point per method", () => {
    const c = categoryChart(fixtureRun(), "identityPassRate");
    expect(c.groups.map((g) => g.key)).toEqual(["closeup", "upper_body", "full_body", "profile", "expression", "style", "lighting", "accessories"]);
    expect(c.groups.every((g) => g.points.map((p) => p.series).join() === "instantid,prompt_only")).toBe(true);
    expect(c.percent).toBe(true);
    expect(c.domain).toEqual([0, 1]);
    expect(c.marker).toBeNull();
    expect(c.ciBasis).toBe("subjects_only");
  });

  it("draws tau on the ArcFace chart and widens the CLIP axis to fit", () => {
    expect(categoryChart(fixtureRun(), "arcfaceMean").marker).toEqual({ value: 0.31, label: "τ 0.31" });
    const clip = categoryChart(fixtureRun((s) => (s.byCategory[0].leaderboard[0].clipMeanCi95 = [30, 43.2])), "clipMean");
    expect(clip.domain).toEqual([0, 45]);
  });
});

describe("sampleMatrix", () => {
  it("rows are categories, columns are the reference then each method in rank order", () => {
    const m = sampleMatrix(fixtureRun());
    expect(m.columns.map((c) => c.key)).toEqual(["reference", "instantid", "prompt_only"]);
    expect(m.rows.length).toBe(8);
    expect(m.rows[0]).toMatchObject({ category: "closeup", label: "Close-up", subjectCode: "S01", promptId: "closeup-1" });
    expect(m.rows[0].cells.map((c) => c.sample?.faceMethod ?? null)).toEqual(["reference", "instantid", "prompt_only"]);
  });

  it("leaves a gap for a failed image and drops a category with only the reference", () => {
    const run = fixtureRun((s) => {
      s.samples = s.samples.filter((x) => !(x.category === "closeup" && x.faceMethod === "prompt_only"));
      s.samples = s.samples.filter((x) => !(x.category === "style" && x.faceMethod !== "reference"));
    });
    const m = sampleMatrix(run);
    expect(m.rows.find((r) => r.category === "closeup")!.cells[2].sample).toBeNull();
    expect(m.rows.find((r) => r.category === "style")).toBeUndefined();
  });

  it("is empty when there are no samples", () => {
    expect(sampleMatrix(fixtureRun((s) => (s.samples = []))).rows).toEqual([]);
  });
});

describe("run text", () => {
  it("cost and mode", () => {
    const run = fixtureRun();
    expect(costText(run, 0)).toBe("$0 (local GPU, not billed)");
    expect(costText({ ...run, costBasis: "modal (L4)" }, 0.0123)).toBe("$0.0123");
    expect(costBasisText("local_gpu (RTX 4050 Laptop)")).toBe("Local GPU (RTX 4050 Laptop), not billed");
    expect(costBasisText("")).toBe("—");
    expect(modeText(run)).toBe("Quick · draft settings");
  });
});

describe("provisional calibration", () => {
  const prov = () =>
    fixtureRun((s) => {
      const th = s.threshold as Record<string, unknown>;
      th.arcfaceCi95 = [0.4295, 0.5293];
      th.sfaceCi95 = [0.5673, 0.6547];
      th.tauCiWidth = { arcface: 0.0998, sface: 0.0874 };
      th.calibrationStatus = "provisional";
      th.calibrationOverride = { reason: "Heavy-tailed impostors.", date: "2026-12-09", approvedBy: "owner" };
      s.flags = [...s.flags, "provisional_calibration"];
    });

  it("shows a Provisional threshold notice with the interval widths, the gate, the date and the reason", () => {
    const run = prov();
    const n = notices(run).find((x) => x.id === "provisional-calibration")!;
    expect(n).toMatchObject({ tone: "warn", title: "Provisional threshold" });
    expect(n.body).toContain("ArcFace 0.100, SFace 0.087; the gate allows 0.080");
    expect(n.body).toContain("owner on 2026-12-09: Heavy-tailed impostors.");
    expect(tauWidthText(run)).toBe("ArcFace 0.100, SFace 0.087; the gate allows 0.080");
  });

  it("shows nothing for a passed calibration", () => {
    const run = fixtureRun();
    expect(provisionalCalibration(run)).toBeNull();
    expect(notices(run).map((x) => x.id)).not.toContain("provisional-calibration");
  });
});
