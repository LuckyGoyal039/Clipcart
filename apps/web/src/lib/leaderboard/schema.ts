/**
 * The public test-bench run, as `clipcart-bench publish --stage` writes it into eval_runs.summary
 * (openapi `BenchmarkRun`, camelCase). Parsed with zod before anything is shown or served:
 * unknown keys are dropped, missing numbers become null, and a summary without the core fields
 * (or one that is not the `public` variant, or a smoke run) is refused.
 */
import { z } from "zod";

/**
 * A number in [lo, hi] or null. NaN and Infinity are refused by zod, and so is any value outside
 * the metric's range (a pass rate of 1e308 is a broken summary, not a number to print).
 */
const num = (lo: number, hi: number) =>
  z.number().min(lo).max(hi).nullish().transform((v) => v ?? null);
/** [low, high] 95 % interval inside [lo, hi], or null (fewer than 3 subjects). A reversed pair is refused. */
const ci = (lo: number, hi: number) =>
  z
    .tuple([z.number().min(lo).max(hi), z.number().min(lo).max(hi)])
    .nullish()
    .transform((v) => v ?? null)
    .refine((v) => v === null || v[0] <= v[1], "ci low > high");

/** Value ranges per kind of metric. */
const RATE = [0, 1] as const; // shares (pass, detect, copy, failure, false-match rates)
const SIM = [-1, 1] as const; // cosine similarities (ArcFace, SFace, floor, ceiling, tau)
const GAP = [-2, 2] as const; // differences of two similarities
const CLIP = [0, 100] as const;
const rate = () => num(...RATE);
const rateCi = () => ci(...RATE);
const sim = () => num(...SIM);
const simCi = () => ci(...SIM);
const count = () => z.number().int().nonnegative().max(10_000_000);

/**
 * Money as openapi `Money` (a non-negative decimal): "0.0000" or a finite number >= 0. Anything
 * else ("NaN", "-1", "Infinity", "1e308", "free") refuses the whole summary.
 */
const money = z
  .union([z.string().regex(/^\d{1,9}(\.\d{1,10})?$/), z.number().nonnegative().max(1e9)])
  .transform((v) => Number(v));

/** The bench's prompt categories (prompts/v1.json; openapi `byCategory`). */
export const CATEGORIES = ["closeup", "upper_body", "full_body", "profile", "expression", "style", "lighting", "accessories"] as const;
const CATEGORY = z.enum(CATEGORIES);
/** A prompt id of the prompt set ("closeup-1"). Samples with any other id are dropped by the gate. */
export const PROMPT_ID = /^[a-z][a-z0-9_]{0,31}-[0-9]{1,3}$/;

export const FACE_METHOD = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);
const SUBJECT_CODE = z.string().regex(/^S[0-9]{2,3}$/);

export const methodRowSchema = z.object({
  baseModel: z.string().default("sdxl"),
  faceMethod: FACE_METHOD,
  n: count(),
  failedCount: count().default(0),
  failureRate: rate(),
  identityPassRate: rate(),
  identityPassRateCi95: rateCi(),
  identityPassRateNoCopy: rate(),
  identityPassRateNoCopyCi95: rateCi(),
  arcfaceMean: sim(),
  arcfaceMeanCi95: simCi(),
  sfaceMean: sim(),
  sfaceMeanCi95: simCi(),
  sfacePassRate: rate(),
  sfacePassRateCi95: rateCi(),
  clipMean: num(...CLIP),
  clipMeanCi95: ci(...CLIP),
  faceDetectRate: rate(),
  faceDetectRateCi95: rateCi(),
  poseCopyRate: rate(),
  poseCopyRateCi95: rateCi(),
  poseCopyRateProfile: rate(),
  diversity: num(0, 2),
  secondsPerImage: num(0, 86_400),
  secondsPerImageP90: num(0, 86_400),
  /** Decimal string ("0.0000"); the bench writes money as text. */
  costPerImageUsd: money.nullish().transform((v) => v ?? null),
  copiesReference: z.boolean().default(false),
  refGap: num(...GAP),
  floor: sim(),
  floorFar: rate(),
  identityLift: num(...GAP),
});
export type MethodRow = z.infer<typeof methodRowSchema>;

/**
 * The calibration gate's limit on the width of tau's 95 % interval (python calibrate.MAX_TAU_CI_WIDTH).
 * A constant here, never read from the summary, so a summary cannot move the bar it is judged by.
 */
export const GATE_MAX_TAU_CI_WIDTH = 0.08;
/** Interval ends are rounded to 4 decimals by the bench: two roundings of 0.00005 each, with room. */
const WIDTH_SLACK = 0.0005;

/** The owner's recorded decision to keep a failed gate's tau (calibrationStatus "provisional"). */
const overrideSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  approvedBy: z.string().trim().min(1).max(64),
});

const ciWidth = (v: readonly [number, number] | null) => (v ? v[1] - v[0] : null);

export const thresholdSchema = z
  .object({
    arcface: z.number().min(SIM[0]).max(SIM[1]),
    arcfaceCi95: simCi(),
    sface: sim(),
    sfaceCi95: simCi(),
    far: z.number().min(0).max(1).default(0.01),
    farObserved: rate(),
    farObservedCi95: rateCi(),
    tarCeiling: rate(),
    tarCeilingCi95: rateCi(),
    nImpostor: count().default(0),
    nGenuine: count().default(0),
    nIdentities: count().default(0),
    provisional: z.boolean().default(false),
    /**
     * passed: the calibration gate passed. provisional: it failed and the owner accepted tau anyway
     * (calibrationOverride says who, when and why). "none" (no calibration, smoke only) is refused.
     * Summaries from before the field existed could only come from a passed gate.
     */
    calibrationStatus: z.enum(["passed", "provisional"]).default("passed"),
    tauCiWidth: z.object({ arcface: num(0, 2), sface: num(0, 2) }).default({ arcface: null, sface: null }),
    calibrationOverride: overrideSchema.nullish().transform((v) => v ?? null),
    warning: z.boolean().default(false),
    subjectFar: rate(),
    floorFar: z.record(FACE_METHOD, z.number().min(0).max(1).nullable()).default({}),
  })
  .superRefine((t, ctx) => {
    // A stated width must agree with the interval it describes.
    for (const k of ["arcface", "sface"] as const) {
      const fromCi = ciWidth(k === "arcface" ? t.arcfaceCi95 : t.sfaceCi95);
      const stated = t.tauCiWidth[k];
      if (fromCi != null && stated != null && Math.abs(fromCi - stated) > WIDTH_SLACK) {
        ctx.addIssue({ code: "custom", message: `tauCiWidth.${k} does not match its interval` });
      }
    }
    const arcWidth = ciWidth(t.arcfaceCi95) ?? t.tauCiWidth.arcface;
    if (t.calibrationStatus === "passed") {
      // The gate is on ArcFace: a "passed" calibration whose ArcFace interval is wider than the gate, or
      // that carries an owner override, is a provisional one claiming more than it is.
      if (arcWidth != null && arcWidth > GATE_MAX_TAU_CI_WIDTH + WIDTH_SLACK) {
        ctx.addIssue({ code: "custom", message: "a passed calibration cannot have a tau interval wider than the gate" });
      }
      if (t.calibrationOverride) ctx.addIssue({ code: "custom", message: "a passed calibration has no override" });
    } else if (!t.calibrationOverride) {
      ctx.addIssue({ code: "custom", message: "a provisional calibration needs the owner's recorded override" });
    }
  });
export type Threshold = z.infer<typeof thresholdSchema>;

export const DIFF_METRICS = ["identityPassRate", "identityPassRateNoCopy", "arcfaceMean", "clipMean"] as const;
export type DiffMetric = (typeof DIFF_METRICS)[number];

/** How far apart two methods can be, per metric (rates: ±1, similarities: ±2, CLIP: ±100). */
const DIFF_BOUND: Record<DiffMetric, number> = { identityPassRate: 1, identityPassRateNoCopy: 1, arcfaceMean: 2, clipMean: 100 };

export const pairedDiffSchema = z
  .object({
    a: FACE_METHOD,
    b: FACE_METHOD,
    metric: z.enum(DIFF_METRICS),
    value: num(-100, 100),
    ci95: ci(-100, 100),
    flags: z.array(z.string().max(64)).default([]),
  })
  .refine((d) => [d.value, ...(d.ci95 ?? [])].every((v) => v == null || Math.abs(v) <= DIFF_BOUND[d.metric]), "difference out of range");
export type PairedDiff = z.infer<typeof pairedDiffSchema>;

export const sampleSchema = z.object({
  faceMethod: z.string(),
  subjectCode: z.string(),
  // Checked by the gate, which drops a sample with an unknown category or prompt id (public-run.ts).
  promptId: z.string().max(500),
  category: z.string().max(500),
  seed: z.number().int().nonnegative().max(2 ** 32),
  thumbUrl: z.string(),
  arcface: sim(),
  pass: z.boolean().nullish().transform((v) => v ?? null),
});
export type Sample = z.infer<typeof sampleSchema>;

/** The bench camel-cases only the config's top-level keys, so settings arrive as snake_case. */
const camelKeys = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), x]))
    : v;

const settingsSchema = z.preprocess(
  camelKeys,
  z.object({
    width: z.number().optional(),
    height: z.number().optional(),
    steps: z.number().optional(),
    guidanceScale: z.number().optional(),
    identityStrength: z.number().optional(),
  }),
);

/** The public config (the bench already removed every non-public subject code). */
export const configSchema = z
  .object({
    methods: z.array(FACE_METHOD).optional(),
    subjectCodes: z.array(SUBJECT_CODE).optional(),
    promptIds: z.array(z.string()).optional(),
    seeds: z.array(z.number()).optional(),
    settings: settingsSchema.optional(),
    analyzerVersion: z.string().optional(),
    modelRevisions: z.record(z.string(), z.string()).optional(),
  })
  .partial();
export type RunConfig = z.infer<typeof configSchema>;

export const benchmarkRunSchema = z.object({
  id: z.uuid().nullish(),
  name: z.string().min(1).max(100),
  mode: z.enum(["quick", "full"]),
  variant: z.literal("public"),
  baseModels: z.array(z.string()).default(["sdxl"]),
  subjectCount: count(),
  imageCount: count(),
  totalCostUsd: money,
  gitCommit: z.string().max(64),
  finishedAt: z.string().nullish().transform((v) => v ?? null),
  promptSetVersion: z.string(),
  subjectSet: z.string(),
  subjectMode: z.enum(["synthetic", "F2", "F1"]).default("synthetic"),
  costBasis: z.string().default(""),
  gpuType: z.string().default(""),
  ciWarning: z.enum(["few_subjects", "too_few_subjects"]).nullish().transform((v) => v ?? null),
  draftSettings: z.boolean().default(false),
  config: configSchema.default({}),
  threshold: thresholdSchema,
  leaderboard: z.array(methodRowSchema).min(1),
  ceiling: sim(),
  pairedDiff: z.array(pairedDiffSchema).default([]),
  headline: z.string().nullish().transform((v) => v ?? null),
  rankingFlipsWithoutCopies: z.boolean().default(false),
  byCategory: z
    .array(
      z.object({
        category: CATEGORY,
        ciBasis: z.enum(["subjects_and_prompts", "subjects_only"]).default("subjects_and_prompts"),
        leaderboard: z.array(methodRowSchema),
      }),
    )
    .default([]),
  pools: z
    // Only these two pools are public; a summary with any other pool (e.g. "local") is refused.
    .array(z.object({ pool: z.enum(["synthetic", "consented"]), subjectCount: count(), leaderboard: z.array(methodRowSchema) }))
    .default([]),
  samples: z.array(sampleSchema).default([]),
  flags: z.array(z.string()).default([]),
})
  // The bench flags a provisional calibration; the flag and the status must tell the same story.
  .refine((r) => r.flags.includes("provisional_calibration") === (r.threshold.calibrationStatus === "provisional"), {
    message: "calibration status and flags disagree",
  });
export type BenchmarkRun = z.infer<typeof benchmarkRunSchema>;

/** The list item of GET /api/v1/benchmarks/runs (openapi `BenchmarkRunSummary`). */
export type BenchmarkRunSummary = Pick<
  BenchmarkRun,
  | "name"
  | "mode"
  | "baseModels"
  | "subjectCount"
  | "imageCount"
  | "gitCommit"
  | "finishedAt"
  | "promptSetVersion"
  | "subjectSet"
  | "subjectMode"
  | "costBasis"
  | "gpuType"
  | "ciWarning"
  | "draftSettings"
> & { id: string; totalCostUsd: string };
