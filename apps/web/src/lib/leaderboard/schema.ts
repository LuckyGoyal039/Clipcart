/**
 * The public test-bench run, as `clipcart-bench publish --stage` writes it into eval_runs.summary
 * (openapi `BenchmarkRun`, camelCase). Parsed with zod before anything is shown or served:
 * unknown keys are dropped, missing numbers become null, and a summary without the core fields
 * (or one that is not the `public` variant, or a smoke run) is refused.
 */
import { z } from "zod";

/** A number or null (NaN / Infinity are refused by zod, so they never reach the page). */
const num = z.number().nullish().transform((v) => v ?? null);
/** [low, high] 95 % interval, or null (fewer than 3 subjects). A reversed pair is refused. */
const ci = z
  .tuple([z.number(), z.number()])
  .nullish()
  .transform((v) => v ?? null)
  .refine((v) => v === null || v[0] <= v[1], "ci low > high");

export const FACE_METHOD = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);
const SUBJECT_CODE = z.string().regex(/^S[0-9]{2,3}$/);

export const methodRowSchema = z.object({
  baseModel: z.string().default("sdxl"),
  faceMethod: FACE_METHOD,
  n: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative().default(0),
  failureRate: num,
  identityPassRate: num,
  identityPassRateCi95: ci,
  identityPassRateNoCopy: num,
  identityPassRateNoCopyCi95: ci,
  arcfaceMean: num,
  arcfaceMeanCi95: ci,
  sfaceMean: num,
  sfaceMeanCi95: ci,
  sfacePassRate: num,
  sfacePassRateCi95: ci,
  clipMean: num,
  clipMeanCi95: ci,
  faceDetectRate: num,
  faceDetectRateCi95: ci,
  poseCopyRate: num,
  poseCopyRateCi95: ci,
  poseCopyRateProfile: num,
  diversity: num,
  secondsPerImage: num,
  secondsPerImageP90: num,
  /** Decimal string ("0.0000"); the bench writes money as text. */
  costPerImageUsd: z.union([z.string(), z.number()]).nullish().transform((v) => (v == null ? null : Number(v))),
  copiesReference: z.boolean().default(false),
  refGap: num,
  floor: num,
  floorFar: num,
  identityLift: num,
});
export type MethodRow = z.infer<typeof methodRowSchema>;

export const thresholdSchema = z.object({
  arcface: z.number(),
  arcfaceCi95: ci,
  sface: num,
  sfaceCi95: ci,
  far: z.number().default(0.01),
  farObserved: num,
  farObservedCi95: ci,
  tarCeiling: num,
  tarCeilingCi95: ci,
  nImpostor: z.number().int().nonnegative().default(0),
  nGenuine: z.number().int().nonnegative().default(0),
  nIdentities: z.number().int().nonnegative().default(0),
  provisional: z.boolean().default(false),
  warning: z.boolean().default(false),
  subjectFar: num,
  floorFar: z.record(z.string(), z.number().nullable()).default({}),
});
export type Threshold = z.infer<typeof thresholdSchema>;

export const DIFF_METRICS = ["identityPassRate", "identityPassRateNoCopy", "arcfaceMean", "clipMean"] as const;
export type DiffMetric = (typeof DIFF_METRICS)[number];

export const pairedDiffSchema = z.object({
  a: FACE_METHOD,
  b: FACE_METHOD,
  metric: z.enum(DIFF_METRICS),
  value: num,
  ci95: ci,
  flags: z.array(z.string()).default([]),
});
export type PairedDiff = z.infer<typeof pairedDiffSchema>;

export const sampleSchema = z.object({
  faceMethod: z.string(),
  subjectCode: z.string(),
  promptId: z.string(),
  category: z.string(),
  seed: z.number().int(),
  thumbUrl: z.string(),
  arcface: num,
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
  subjectCount: z.number().int().nonnegative(),
  imageCount: z.number().int().nonnegative(),
  totalCostUsd: z.union([z.string(), z.number()]).transform((v) => Number(v)),
  gitCommit: z.string().max(64),
  finishedAt: z.string().nullish().transform((v) => v ?? null),
  promptSetVersion: z.string(),
  subjectSet: z.string(),
  subjectMode: z.string().default("synthetic"),
  costBasis: z.string().default(""),
  gpuType: z.string().default(""),
  ciWarning: z.string().nullish().transform((v) => v ?? null),
  draftSettings: z.boolean().default(false),
  config: configSchema.default({}),
  threshold: thresholdSchema,
  leaderboard: z.array(methodRowSchema).min(1),
  ceiling: num,
  pairedDiff: z.array(pairedDiffSchema).default([]),
  headline: z.string().nullish().transform((v) => v ?? null),
  rankingFlipsWithoutCopies: z.boolean().default(false),
  byCategory: z
    .array(
      z.object({
        category: z.string(),
        ciBasis: z.string().default("subjects_and_prompts"),
        leaderboard: z.array(methodRowSchema),
      }),
    )
    .default([]),
  pools: z
    .array(z.object({ pool: z.string(), subjectCount: z.number().int().nonnegative(), leaderboard: z.array(methodRowSchema) }))
    .default([]),
  samples: z.array(sampleSchema).default([]),
  flags: z.array(z.string()).default([]),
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
