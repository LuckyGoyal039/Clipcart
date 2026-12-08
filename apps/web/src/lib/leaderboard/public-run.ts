/**
 * The one gate between eval_runs and anything public (API and page). Pure, unit-tested.
 *
 * A stored run is shown only when it is published, finished, quick or full (never smoke), made
 * from a clean tree, and its summary parses as the `public` variant. On top of what the bench
 * already guarantees, samples are kept only when their subject is in the run's public subject
 * list and their thumbnail is a committed file under /bench/<slug>/ (served by the CDN: no
 * storage URLs, no signed links, no Neon egress). With fewer than 3 subjects every interval is
 * dropped, because the page never shows intervals from fewer than 3 people.
 */
import { benchmarkRunSchema, CATEGORIES, PROMPT_ID, type BenchmarkRun, type BenchmarkRunSummary, type MethodRow } from "./schema";

/** The eval_runs columns the public reads select. */
export type StoredRun = {
  id: string;
  name: string;
  mode: string;
  status: string;
  published: boolean;
  gitDirty: boolean;
  /**
   * The time the run is listed and sorted by: finished_at, or published_at / created_at when
   * finished_at is missing. It is served as `finishedAt` so the list order and the shown dates agree.
   */
  finishedAt: string | null;
  summary: unknown;
};

export type PublicRunResult = { ok: true; run: BenchmarkRun } | { ok: false; reason: string };

/** Committed sample thumbnails only (what `publish --stage` copies into apps/web/public/bench/<slug>/). */
export const THUMB_URL = /^\/bench\/[a-z0-9][a-z0-9-]{2,62}\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.webp$/;
export const MIN_SUBJECTS_FOR_CI = 3;

export function toPublicRun(stored: StoredRun): PublicRunResult {
  if (!stored.published) return { ok: false, reason: "not_published" };
  if (stored.status !== "done") return { ok: false, reason: "not_done" };
  if (stored.mode !== "quick" && stored.mode !== "full") return { ok: false, reason: "mode" };
  if (stored.gitDirty) return { ok: false, reason: "dirty" };
  if (stored.summary == null) return { ok: false, reason: "no_summary" };
  const parsed = benchmarkRunSchema.safeParse(stored.summary);
  if (!parsed.success) return { ok: false, reason: "bad_summary" };
  const s = parsed.data;
  if (s.mode !== stored.mode) return { ok: false, reason: "mode_mismatch" };

  const methods = new Set(s.leaderboard.map((m) => m.faceMethod));
  const publicSubjects = new Set(s.config.subjectCodes ?? []);
  const samples = s.samples.filter(
    (x) =>
      publicSubjects.has(x.subjectCode) &&
      (CATEGORIES as readonly string[]).includes(x.category) &&
      PROMPT_ID.test(x.promptId) &&
      THUMB_URL.test(x.thumbUrl) &&
      !x.thumbUrl.includes("..") &&
      (x.faceMethod === "reference" || methods.has(x.faceMethod)),
  );
  const noCi = s.subjectCount < MIN_SUBJECTS_FOR_CI;
  const strip = (rows: MethodRow[]) => (noCi ? rows.map(withoutCi) : rows);
  const run: BenchmarkRun = {
    ...s,
    id: stored.id,
    name: stored.name,
    finishedAt: stored.finishedAt,
    leaderboard: strip(s.leaderboard),
    byCategory: s.byCategory.map((c) => ({ ...c, leaderboard: strip(c.leaderboard) })),
    // Each pool is judged on its own people: a 2-person pool never shows intervals.
    pools: s.pools.map((p) => ({ ...p, leaderboard: noCi || p.subjectCount < MIN_SUBJECTS_FOR_CI ? p.leaderboard.map(withoutCi) : p.leaderboard })),
    pairedDiff: noCi ? s.pairedDiff.map((d) => ({ ...d, ci95: null })) : s.pairedDiff,
    ciWarning: noCi ? "too_few_subjects" : s.ciWarning,
    samples,
  };
  return { ok: true, run };
}

function withoutCi(r: MethodRow): MethodRow {
  const out = { ...r } as Record<string, unknown>;
  for (const k of Object.keys(out)) if (k.endsWith("Ci95")) out[k] = null;
  return out as MethodRow;
}

/** The list item (openapi `BenchmarkRunSummary`). */
export function toRunSummary(run: BenchmarkRun): BenchmarkRunSummary {
  return {
    id: run.id!,
    name: run.name,
    mode: run.mode,
    baseModels: run.baseModels,
    subjectCount: run.subjectCount,
    imageCount: run.imageCount,
    totalCostUsd: run.totalCostUsd.toFixed(4),
    gitCommit: run.gitCommit,
    finishedAt: run.finishedAt,
    promptSetVersion: run.promptSetVersion,
    subjectSet: run.subjectSet,
    subjectMode: run.subjectMode,
    costBasis: run.costBasis,
    gpuType: run.gpuType,
    ciWarning: run.ciWarning,
    draftSettings: run.draftSettings,
  };
}

/** The detail body (openapi `BenchmarkRun`): money back to decimal strings as in the contract. */
export function toRunBody(run: BenchmarkRun) {
  return {
    ...run,
    totalCostUsd: run.totalCostUsd.toFixed(4),
    leaderboard: run.leaderboard.map(moneyRow),
    byCategory: run.byCategory.map((c) => ({ ...c, leaderboard: c.leaderboard.map(moneyRow) })),
    pools: run.pools.map((p) => ({ ...p, leaderboard: p.leaderboard.map(moneyRow) })),
  };
}

const moneyRow = (r: MethodRow) => ({ ...r, costPerImageUsd: r.costPerImageUsd == null ? null : r.costPerImageUsd.toFixed(4) });
