/**
 * Turns a public run into what the leaderboard components draw (pure, unit-tested in view.test.ts).
 * Components stay presentational: ranking, warnings, chart series and the sample matrix are
 * decided here.
 */
import { CATEGORY_ORDER, categoryLabel, isLocalGpu, methodLabel, methodSlot, pct, pctRange, ptsRange, signed, signedPts, signedRange, type ChartSlot, type Ci } from "./format";
import { GATE_MAX_TAU_CI_WIDTH } from "./gate";
import type { BenchmarkRun, DiffMetric, MethodRow, Sample } from "./schema";

export const BASELINE = "prompt_only";

export type MethodView = {
  key: string;
  label: string;
  slot: ChartSlot;
  rank: number;
  isBaseline: boolean;
  row: MethodRow;
};

/** Methods ranked by identity pass rate (ties: higher ArcFace mean, then name). */
export function rankMethods(run: BenchmarkRun): MethodView[] {
  const keys = run.leaderboard.map((r) => r.faceMethod);
  return [...run.leaderboard]
    .sort(
      (a, b) =>
        (b.identityPassRate ?? -1) - (a.identityPassRate ?? -1) ||
        (b.arcfaceMean ?? -1) - (a.arcfaceMean ?? -1) ||
        a.faceMethod.localeCompare(b.faceMethod),
    )
    .map((row, i) => ({
      key: row.faceMethod,
      label: methodLabel(row.faceMethod),
      slot: methodSlot(row.faceMethod, keys),
      rank: i + 1,
      isBaseline: row.faceMethod === BASELINE,
      row,
    }));
}

// ------------------------------------------------------------------ warnings

export type Notice = { id: string; tone: "info" | "warn"; title: string; body: string };

export function notices(run: BenchmarkRun): Notice[] {
  const out: Notice[] = [];
  if (run.ciWarning === "too_few_subjects") {
    out.push({
      id: "too-few-subjects",
      tone: "warn",
      title: "Too few subjects for intervals",
      body: `Only ${run.subjectCount} subject${run.subjectCount === 1 ? "" : "s"}: no 95% intervals are shown, because they would mean little.`,
    });
  } else if (run.ciWarning === "few_subjects") {
    out.push({
      id: "few-subjects",
      tone: "warn",
      title: `Only ${run.subjectCount} subjects`,
      body: "With fewer than 8 people the 95% intervals are optimistic: the real uncertainty between people is likely wider.",
    });
  }
  if (run.threshold.warning) {
    out.push({
      id: "threshold-lenient",
      tone: "warn",
      title: "The pass threshold may be lenient on generated images",
      body: "Generated faces matched other people at the threshold more than 3% of the time, so read every pass rate as an upper bound.",
    });
  }
  const prov = provisionalCalibration(run);
  if (prov) {
    out.push({ id: "provisional-calibration", tone: "warn", title: "Provisional threshold", body: prov });
  }
  if (run.threshold.provisional) {
    out.push({
      id: "provisional-threshold",
      tone: "warn",
      title: "Provisional threshold",
      body: "The pass threshold was not calibrated for this run; pass rates are indicative only.",
    });
  }
  for (const m of run.leaderboard.filter((r) => r.copiesReference)) {
    out.push({
      id: `copies-${m.faceMethod}`,
      tone: "warn",
      title: `${methodLabel(m.faceMethod)} often copies the reference pose`,
      body: `${pct(m.poseCopyRate)} of its images put the face on the reference photo's keypoints with the same head angle. Its pass rate without those images is ${pct(m.identityPassRateNoCopy)} (${pctRange(m.identityPassRateNoCopyCi95)}).`,
    });
  }
  if (run.rankingFlipsWithoutCopies) {
    out.push({
      id: "ranking-flips",
      tone: "warn",
      title: "The ranking changes without pose copies",
      body: "Ranked by the pass rate over images that did not copy the reference pose, the order of the methods flips.",
    });
  }
  if (run.draftSettings) {
    out.push({
      id: "draft-settings",
      tone: "info",
      title: "Draft settings",
      body: `A quick run: ${settingsText(run)}. Full runs use 1024 px and 30 steps.`,
    });
  }
  return out;
}

/** "0.100" (3 decimals, as the calibration gate prints it) or "—". */
const width = (v: number | null) => (v == null ? "—" : v.toFixed(3));

/** τ's interval widths against the gate, e.g. "ArcFace 0.100, SFace 0.087; the gate allows 0.080". */
export function tauWidthText(run: BenchmarkRun): string {
  const th = run.threshold;
  const arc = th.arcfaceCi95 ? th.arcfaceCi95[1] - th.arcfaceCi95[0] : th.tauCiWidth.arcface;
  const sf = th.sfaceCi95 ? th.sfaceCi95[1] - th.sfaceCi95[0] : th.tauCiWidth.sface;
  return `ArcFace ${width(arc)}, SFace ${width(sf)}; the gate allows ${width(GATE_MAX_TAU_CI_WIDTH)}`;
}

/** The note for a run whose calibration failed its gate and was accepted as provisional; null otherwise. */
export function provisionalCalibration(run: BenchmarkRun): string | null {
  const th = run.threshold;
  if (th.calibrationStatus !== "provisional" || !th.calibrationOverride) return null;
  const o = th.calibrationOverride;
  return (
    `τ did not pass its calibration gate: the 95% interval of τ is too wide (${tauWidthText(run)}). ` +
    `Accepted as provisional by the ${o.approvedBy} on ${o.date}: ${o.reason} Read every pass rate as indicative.`
  );
}

export function settingsText(run: BenchmarkRun): string {
  const s = run.config.settings ?? {};
  const parts = [
    s.width && s.height ? `${s.width} × ${s.height} px` : null,
    s.steps ? `${s.steps} steps` : null,
    s.guidanceScale != null ? `guidance ${s.guidanceScale}` : null,
    s.identityStrength != null ? `identity strength ${s.identityStrength}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "reduced resolution and steps";
}

// ------------------------------------------------------------------ paired differences

export type DiffView = {
  metric: DiffMetric;
  a: string;
  b: string;
  label: string;
  value: number | null;
  ci95: Ci;
  valueText: string;
  ciText: string;
  /** Axis for the interval bar (symmetric around 0). */
  domain: [number, number];
  /** `no_interval`: fewer than 3 subjects, so no interval exists and no winner is claimed. */
  verdict: "a_better" | "b_better" | "unclear" | "no_interval";
  sentence: string;
};

const DIFF_LABELS: Record<DiffMetric, string> = {
  identityPassRate: "Identity pass rate",
  identityPassRateNoCopy: "Pass rate without pose copies",
  arcfaceMean: "ArcFace mean",
  clipMean: "CLIP score",
};
const DIFF_ORDER: DiffMetric[] = ["identityPassRate", "identityPassRateNoCopy", "arcfaceMean", "clipMean"];

export function pairedDiffs(run: BenchmarkRun): DiffView[] {
  return DIFF_ORDER.flatMap((metric) =>
    run.pairedDiff
      .filter((d) => d.metric === metric)
      .map((d): DiffView => {
        const rate = metric === "identityPassRate" || metric === "identityPassRateNoCopy";
        const a = methodLabel(d.a);
        const b = methodLabel(d.b);
        const verdict: DiffView["verdict"] =
          d.value == null ? "unclear" : !d.ci95 ? "no_interval" : d.ci95[0] > 0 ? "a_better" : d.ci95[1] < 0 ? "b_better" : "unclear";
        const valueText = rate ? signedPts(d.value) : signed(d.value, metric === "clipMean" ? 1 : 2);
        const ciText = rate ? ptsRange(d.ci95) : signedRange(d.ci95, metric === "clipMean" ? 1 : 2);
        const bound = Math.max(rate ? 1 : metric === "arcfaceMean" ? 0.5 : 5, ...(d.ci95 ? d.ci95.map(Math.abs) : []), Math.abs(d.value ?? 0));
        const what = DIFF_LABELS[metric].toLowerCase();
        const sentence =
          d.value == null
            ? `No ${what} difference could be computed.`
            : verdict === "no_interval"
              ? `${a} − ${b}, ${what}: ${valueText}. With fewer than 3 subjects no uncertainty range is shown, so this run does not say which is ahead.`
              : verdict === "unclear"
                ? `${a} vs ${b}, ${what}: ${valueText} (95% interval ${ciText}); the interval includes zero, so this run cannot tell them apart.`
                : `${verdict === "a_better" ? a : b} is ahead on ${what}: ${a} − ${b} = ${valueText} (95% interval ${ciText}).`;
        return { metric, a: d.a, b: d.b, label: DIFF_LABELS[metric], value: d.value, ci95: d.ci95, valueText, ciText, domain: [-bound, bound], verdict, sentence };
      }),
  );
}

/** The headline: the identity pass-rate difference, plus the ranking flip when the summary reports one. */
export function headline(run: BenchmarkRun): string | null {
  const head = pairedDiffs(run).find((d) => d.metric === "identityPassRate");
  const flip = run.rankingFlipsWithoutCopies ? " The ranking flips when images that copy the reference pose are left out." : "";
  if (!head) return flip ? flip.trim() : null;
  return head.sentence + flip;
}

/** Shown next to every pass rate when the threshold may be lenient on generated images. */
export const LENIENT_NOTE = "τ may be lenient on generated images";
export const passNote = (run: BenchmarkRun) => (run.threshold.warning ? LENIENT_NOTE : null);

// ------------------------------------------------------------------ reference rows

/**
 * Rows of the method table: each method, then the reference points. The ceiling is what a real
 * held-out photo of the same person scores; each method's floor is its outputs scored against
 * OTHER people (with the share that would still pass at τ).
 */
export type BenchRow =
  | ({ kind: "method" } & MethodView)
  | { kind: "ceiling"; key: string; label: string; arcface: number | null }
  | { kind: "floor"; key: string; label: string; method: string; slot: ChartSlot; arcface: number | null; falseMatch: number | null };

export function benchRows(run: BenchmarkRun): BenchRow[] {
  const methods = rankMethods(run);
  return [
    ...methods.map((m) => ({ kind: "method" as const, ...m })),
    { kind: "ceiling" as const, key: "ref-ceiling", label: "Real photo (ceiling)", arcface: run.ceiling },
    ...methods.map((m) => ({
      kind: "floor" as const,
      key: `ref-floor-${m.key}`,
      label: `${m.label} vs other people (floor)`,
      method: m.key,
      slot: m.slot,
      arcface: m.row.floor,
      falseMatch: m.row.floorFar,
    })),
  ];
}

// ------------------------------------------------------------------ categories

export type CategoryMetric = "identityPassRate" | "arcfaceMean" | "clipMean";

export const CATEGORY_METRICS: { value: CategoryMetric; label: string; ci: keyof MethodRow; domain: [number, number]; percent: boolean }[] = [
  { value: "identityPassRate", label: "Pass rate", ci: "identityPassRateCi95", domain: [0, 1], percent: true },
  { value: "arcfaceMean", label: "ArcFace", ci: "arcfaceMeanCi95", domain: [0, 1], percent: false },
  { value: "clipMean", label: "CLIP", ci: "clipMeanCi95", domain: [0, 40], percent: false },
];

export type CategoryChart = {
  metric: CategoryMetric;
  percent: boolean;
  domain: [number, number];
  /** A reference line (tau for ArcFace). */
  marker: { value: number; label: string } | null;
  series: { key: string; label: string; slot: ChartSlot }[];
  groups: { key: string; label: string; points: { series: string; value: number | null; ci: Ci }[] }[];
  ciBasis: "subjects_only" | "subjects_and_prompts" | "mixed";
};

export function categoryChart(run: BenchmarkRun, metric: CategoryMetric): CategoryChart {
  const spec = CATEGORY_METRICS.find((m) => m.value === metric)!;
  const methods = rankMethods(run);
  const cats = [...run.byCategory].sort((x, y) => orderOf(x.category) - orderOf(y.category) || x.category.localeCompare(y.category));
  const groups = cats.map((c) => ({
    key: c.category,
    label: categoryLabel(c.category),
    points: methods.map((m) => {
      const r = c.leaderboard.find((x) => x.faceMethod === m.key);
      return { series: m.key, value: (r?.[metric] as number | null | undefined) ?? null, ci: ((r?.[spec.ci] as Ci | undefined) ?? null) };
    }),
  }));
  let domain = spec.domain;
  if (metric === "clipMean") {
    const hi = Math.max(0, ...groups.flatMap((g) => g.points.flatMap((p) => [p.value ?? 0, p.ci?.[1] ?? 0])));
    domain = [0, Math.max(spec.domain[1], Math.ceil(hi / 5) * 5)];
  }
  const bases = new Set(cats.map((c) => c.ciBasis));
  return {
    metric,
    percent: spec.percent,
    domain,
    marker: metric === "arcfaceMean" ? { value: run.threshold.arcface, label: `τ ${run.threshold.arcface.toFixed(2)}` } : null,
    series: methods.map((m) => ({ key: m.key, label: m.label, slot: m.slot })),
    groups,
    ciBasis: bases.size === 1 ? ([...bases][0] === "subjects_only" ? "subjects_only" : "subjects_and_prompts") : "mixed",
  };
}

const orderOf = (cat: string) => {
  const i = CATEGORY_ORDER.indexOf(cat);
  return i === -1 ? CATEGORY_ORDER.length : i;
};

// ------------------------------------------------------------------ samples

export type SampleRow = { category: string; label: string; subjectCode: string; promptId: string; cells: { column: string; sample: Sample | null }[] };
export type SampleMatrix = { columns: { key: string; label: string }[]; rows: SampleRow[] };

/** Rows are categories, columns are the reference photo then each method (ranked order). */
export function sampleMatrix(run: BenchmarkRun): SampleMatrix {
  const methods = rankMethods(run);
  const columns = [{ key: "reference", label: methodLabel("reference") }, ...methods.map((m) => ({ key: m.key, label: m.label }))];
  const cats = [...new Set(run.samples.map((s) => s.category))].sort((x, y) => orderOf(x) - orderOf(y) || x.localeCompare(y));
  const rows = cats.map((category): SampleRow => {
    const inCat = run.samples.filter((s) => s.category === category);
    const first = inCat.find((s) => s.faceMethod !== "reference") ?? inCat[0];
    return {
      category,
      label: categoryLabel(category),
      subjectCode: first.subjectCode,
      promptId: first.promptId,
      cells: columns.map((c) => ({ column: c.key, sample: inCat.find((s) => s.faceMethod === c.key) ?? null })),
    };
  });
  return { columns, rows: rows.filter((r) => r.cells.some((c) => c.sample && c.column !== "reference")) };
}

// ------------------------------------------------------------------ run metadata

export function costText(run: BenchmarkRun, perImage: number | null): string {
  if (isLocalGpu(run.costBasis) && (perImage ?? 0) === 0) return "$0 (local GPU, not billed)";
  return perImage == null ? "—" : `$${perImage.toFixed(4)}`;
}

/** "local_gpu (RTX 4050 Laptop)" → "Local GPU (RTX 4050 Laptop)". */
export function costBasisText(costBasis: string): string {
  if (!costBasis) return "—";
  return isLocalGpu(costBasis) ? costBasis.replace(/^local_gpu/, "Local GPU") + ", not billed" : costBasis;
}

export const modeText = (run: BenchmarkRun) => (run.mode === "quick" ? "Quick" : "Full") + (run.draftSettings ? " · draft settings" : "");
