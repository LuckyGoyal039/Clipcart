/**
 * Everything the public /how-it-works page says, in one place. Every number here is copied from the
 * repo's own measurements; the `source` notes say where. Change a number only when that source changes.
 */
import { Cloud, Cpu, Database, HardDrive, Monitor } from "lucide-react";
import type { FlowStep } from "@/components/ds/flow-diagram/flow-diagram";

export const HOW_IT_WORKS_PATH = "/how-it-works";
export const HOW_IT_WORKS_LABEL = "System design";

/** The page is written for engineers and hiring managers, not for people using the app. */
export const PITCH = {
  eyebrow: "System design",
  title: "How ClipCart is built",
  body: "ClipCart is an AI image and video app that keeps one person's face in every scene. I built it end to end on my own: web app, API, job queue, GPU workers, evaluation, CI and releases. This page covers the architecture, how jobs stay reliable and cheap, and how it ships.",
};

export type HeadlineNumber = { id: string; label: string; value: string; hint: string; source: string };

/** The 3-number strip. */
export const HEADLINE_NUMBERS: HeadlineNumber[] = [
  {
    id: "face-match",
    label: "Face kept (InstantID)",
    value: "95.3%",
    hint: "vs 1.6% with the prompt only, on 128 test images",
    source: "README.md, Measurements → Test bench (quick run quick-2026-12-09, Modal L4)",
  },
  {
    id: "image",
    label: "One image",
    value: "82 s",
    hint: "$0.038 for a 1024 px image, cold start included",
    source: "README.md, Measurements → Cloud jobs (Modal dev deployment, 2026-12-09)",
  },
  {
    id: "video",
    label: "One video clip",
    value: "90 s",
    hint: "$0.041 of L4 GPU + $0.0024 of CPU per LTX-Video clip",
    source: "README.md, Measurements → Cloud jobs (Modal dev deployment, 2026-12-09)",
  },
];

export const NUMBERS_NOTE =
  "Measured end to end on the cloud deployment on 2026-12-09. The face test used 4 synthetic people, so its interval (84.3–100%) is wide.";

export const ARCHITECTURE = {
  title: "Where a request goes",
  body: "Nothing runs, and nothing is billed, while nobody is using it. A request wakes only the worker pool it needs.",
  label: "How a request flows through ClipCart",
  steps: [
    {
      id: "browser",
      title: "Browser",
      detail: "Uploads photos straight to storage with signed links, then polls the job's status.",
      icon: Monitor,
    },
    {
      id: "web",
      title: "Next.js on Vercel",
      detail: "Pages and the API. Checks limits and budgets, writes the job, wakes Modal.",
      icon: Cloud,
    },
    {
      id: "queue",
      title: "Postgres jobs queue (Neon)",
      detail: "The jobs table is the queue. A worker claims the oldest job with FOR UPDATE SKIP LOCKED.",
      icon: Database,
    },
    {
      id: "modal",
      title: "Modal workers",
      detail: "Each pool wakes on demand, empties the queue, then scales to zero.",
      icon: Cpu,
      tags: ["L4 GPU", "A10 GPU", "CPU"],
    },
    {
      id: "storage",
      title: "Object storage (Backblaze B2, S3-compatible)",
      detail: "Photos, images and videos in a private bucket.",
      icon: HardDrive,
    },
  ] satisfies FlowStep[],
  returnNote: "Back to the browser: the finished image or video is shown through a signed link to the private bucket.",
};

export type FeatureRow = { id: string; feature: string; models: string; runsOn: string };

/** Model names as in README.md (What it does, Tech stack) and THIRD_PARTY_NOTICES.md. */
export const FEATURES: FeatureRow[] = [
  {
    id: "image",
    feature: "Image",
    models: "SDXL base 1.0 + InstantID (face lock); ArcFace scores every image",
    runsOn: "Modal L4 GPU",
  },
  {
    id: "animate",
    feature: "Animate (image → video)",
    models: "LTX-Video 0.9.8 2B distilled",
    runsOn: "Modal CPU pool + L4 GPU",
  },
  {
    id: "talking",
    feature: "Talking clip",
    models: "Kokoro-82M (voice) + Ditto (talking head)",
    runsOn: "Modal CPU (voice) + L4 GPU (face)",
  },
  {
    id: "photo-check",
    feature: "Character photo checks",
    models: "InsightFace (face detection + ArcFace): no face, several faces, too small, blurry, duplicate, different person",
    runsOn: "Modal CPU pool",
  },
  {
    id: "lora",
    feature: "LoRA training",
    models: "SDXL LoRA (diffusers DreamBooth LoRA recipe, peft)",
    runsOn: "Modal A10 GPU",
  },
];

export type ProofStep = { id: string; title: string; body: string };

/** Plain-language version of docs/architecture.md, section 7 "Measuring face consistency". */
export const FACE_PROOF = {
  title: "How we prove the face stays the same",
  steps: [
    {
      id: "people",
      title: "Made-up people only",
      body: "The test uses 7 synthetic people with 14 photos each. No real person's face is used.",
    },
    {
      id: "holdout",
      title: "Keep some photos back",
      body: "A few photos of each person are never shown to the generator. They are the answer key.",
    },
    {
      id: "threshold",
      title: "Set a fair pass mark",
      body: "The pass mark is the ArcFace score at which only 1% of pairs of different people would pass, set on 42 other synthetic people.",
    },
    {
      id: "same-test",
      title: "Same test for every method",
      body: "Every method gets the same people, prompts and seeds: 24 prompts in 8 categories.",
    },
    {
      id: "intervals",
      title: "Show the uncertainty",
      body: "Every number comes with a 95% interval, so a lucky run cannot pass for a real difference.",
    },
  ] satisfies ProofStep[],
  linkLabel: "See the full face-lock test results",
  linkHref: "/leaderboard",
};

export type Decision = { id: string; title: string; body: string };

/** From README.md "Key engineering decisions" and docs/runbooks/release.md (expand/contract rule). */
export const DECISIONS: Decision[] = [
  {
    id: "queue",
    title: "The queue is a Postgres table",
    body: "Workers claim jobs with FOR UPDATE SKIP LOCKED. No Redis or SQS to run, and a job is written in the same transaction as the request, so it never points at a missing row.",
  },
  {
    id: "scale-to-zero",
    title: "GPUs scale to zero",
    body: "A worker pool starts only when there is work, empties the queue and stops. Idle costs $0; the price is about 30 s of model loading on a cold start.",
  },
  {
    id: "cost-guards",
    title: "Cost guards at every layer",
    body: "A hard $29/month cap on Modal, daily and monthly budgets checked by the web app, the wake call and every worker before each job, a kill switch and per-user limits.",
  },
  {
    id: "plugins",
    title: "Models are plug-ins",
    body: "Video engines sit behind one fixed interface. Swapping the placeholder for LTX-Video changed no worker, database, API or UI code.",
  },
  {
    id: "migrations",
    title: "Expand-only migrations",
    body: "A release may only add to the database schema, never drop or rename. CI checks every migration, so the code that is live keeps working while a release rolls out.",
  },
  {
    id: "contracts",
    title: "Contract tests between TypeScript and Python",
    body: "Lists shared by the web app and the Python workers, like the camera presets, must match each other and the OpenAPI spec. Tests fail if they drift.",
  },
];

/** What keeps a job correct when clicks repeat, workers crash or storage fails (all in the code: queue, sweeper, budgets). */
export const RELIABILITY: Decision[] = [
  {
    id: "idempotency",
    title: "Idempotent create calls",
    body: "Create requests carry an Idempotency-Key. A double click or a network retry returns the same job instead of making and billing a second one.",
  },
  {
    id: "claim",
    title: "Claim, lock, retry",
    body: "A worker claims a job with FOR UPDATE SKIP LOCKED and records itself as the owner. Short failures (a storage hiccup, a cold GPU) are retried; a final failure shows the user a clear error code.",
  },
  {
    id: "sweeper",
    title: "A sweeper cleans up",
    body: "A Modal cron runs every 30 minutes: it fails jobs whose worker died, removes guest accounts not signed up within 24 hours, and a daily pass deletes files whose database row is gone.",
  },
  {
    id: "budget",
    title: "Reserve the cost before queueing",
    body: "A job's worst-case cost is reserved against the daily and monthly budget before it is queued. A usage ledger records the real GPU seconds and dollars of every job.",
  },
  {
    id: "storage",
    title: "Private by default",
    body: "The browser uploads straight to a private bucket with short-lived signed links, and every image or video is served the same way. Public share links are opt-in tokens that can be revoked.",
  },
  {
    id: "abuse",
    title: "Limits for strangers",
    body: "Guests get one free image, capped per IP per day and site-wide per day. Signed-in users have per-user queue and daily limits; every write route is closed to guests unless it opts in.",
  },
];

/** How a change reaches production (.github/workflows/ci.yml, e2e.yml, release.yml). */
export const SHIPPING: Decision[] = [
  {
    id: "ci",
    title: "Every pull request",
    body: "Lint, typecheck and a production build; a Storybook build; 2,300+ Python tests; a migration guard; and Playwright end-to-end tests in 4 shards against a throwaway Postgres and MinIO.",
  },
  {
    id: "release",
    title: "Release pipeline",
    body: "Merging to main builds a staged deployment, runs the database migrations on production, then promotes the build and smoke-tests the live site. The old code keeps serving until the new one is ready.",
  },
  {
    id: "rollback",
    title: "Rolling back",
    body: "The site rolls back in one click on Vercel; migrations only add, so old code still works on the new schema. One command pauses every GPU worker (a kill switch checked before each job).",
  },
];

export const STACK = [
  "Next.js 16 + TypeScript",
  "Better Auth",
  "Drizzle ORM",
  "Postgres (Neon)",
  "Python 3.11 workers",
  "Modal (L4, A10 GPUs, CPU)",
  "Backblaze B2 (S3 API)",
  "Vercel",
  "GitHub Actions",
  "Playwright",
  "Storybook",
];

export const CONTACT = {
  title: "Get in touch",
  body: "I'm looking for a software engineering role. Happy to walk through any part of this system.",
  repoLabel: "Code on GitHub",
  emailLabel: "Email me",
  linkedinLabel: "LinkedIn",
};
