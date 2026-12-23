/**
 * Everything the public /how-it-works (system design) page says, in one place. Every number is copied
 * from the repo's own measurements (README.md "Measurements"). Change a number only when that source changes.
 */

export const HOW_IT_WORKS_PATH = "/how-it-works";
export const HOW_IT_WORKS_LABEL = "System design";

/** Written for engineers and hiring managers, not for people using the app. */
export const PITCH = {
  eyebrow: "Welcome to ClipCart's internal system design",
  title: "How to build your own ClipCart",
  body: "ClipCart turns one photo of a person into new images, short videos and talking videos that keep their face. This page shows how it works under the hood, built end to end by one engineer.",
};

/** In-page links under the hero (the ids are the section ids below). */
export const SECTION_LINKS = [
  { id: "stack", label: "Stack" },
  { id: "what", label: "What it does" },
  { id: "architecture", label: "Architecture" },
  { id: "components", label: "Components" },
  { id: "numbers", label: "Numbers" },
  { id: "contact", label: "Contact" },
];

export type HeadlineNumber = { id: string; label: string; value: string; hint: string };

/** The 4 stats in the hero. */
export const HEADLINE_NUMBERS: HeadlineNumber[] = [
  { id: "face-match", label: "Face kept", value: "95.3%", hint: "InstantID, vs 1.6% without a face lock" },
  { id: "image", label: "One image", value: "82 s", hint: "click to result, GPU cold start included" },
  { id: "video", label: "One AI video clip", value: "90 s", hint: "LTX-Video on an L4 GPU" },
  { id: "total", label: "Whole cloud test", value: "$0.16", hint: "every real run, on Modal billing" },
];

export type StackLayer = { id: string; layer: string; items: string[] };

export const STACK: StackLayer[] = [
  { id: "frontend", layer: "Frontend", items: ["TypeScript", "Next.js 16", "React 19", "Tailwind CSS v4", "React Query"] },
  { id: "backend", layer: "Backend", items: ["Next.js API routes", "Better Auth", "Zod", "OpenAPI"] },
  { id: "worker", layer: "AI worker", items: ["Python 3.11", "PyTorch", "Diffusers", "InsightFace", "ffmpeg", "Modal GPUs"] },
  { id: "database", layer: "Database", items: ["PostgreSQL (Neon)", "Drizzle ORM", "Expand-only migrations"] },
  { id: "storage", layer: "File storage", items: ["S3-compatible bucket", "Backblaze B2", "Signed URLs"] },
  { id: "shipping", layer: "Shipping", items: ["GitHub Actions", "Playwright", "Vitest", "pytest", "Vercel"] },
];

export type IoRow = { id: string; io: string; built: boolean; result: string };

/** "Inputs in, media out": what is built, and what is not (listed on purpose, so the scope is clear). */
export const IO_ROWS: IoRow[] = [
  { id: "text-image", io: "Text → image", built: true, result: "Type a prompt, get an image (no person needed)" },
  { id: "face-image", io: "Text + face photo → image", built: true, result: "The same person in any scene you describe; the face stays theirs" },
  { id: "photoshoot", io: "One photo → photoshoot", built: true, result: "One click, 5 scenes: travel, headshots, cinematic, festive, lifestyle" },
  { id: "image-video", io: "Image → video", built: true, result: "Animates one of your images into a short clip" },
  { id: "story", io: "Story text → long video", built: true, result: "Up to 36 scenes, about 3 minutes: storyboard keyframes, joins you pick, a coherency score" },
  { id: "talking", io: "Photo + script → talking video", built: true, result: "The person says your script, up to 3 minutes" },
  { id: "ad", io: "Product details → video ad", built: true, result: "Product name + selling points → a talking ad with captions" },
  { id: "face-match", io: "Photo + photo → match score", built: true, result: "Face match game: how alike two faces are, as a %" },
  { id: "not-built", io: "Video → video · video → text · image → text", built: false, result: "Out of scope for now" },
];

export type Note = { id: string; title: string; body: string };

export const USE_CASES: Note[] = [
  { id: "creators", title: "Creators", body: "Put yourself into any scene without a photoshoot." },
  { id: "brands", title: "Small brands", body: "A talking product ad from one photo and three selling points." },
  { id: "stories", title: "Storytelling", body: "Turn a few images into one narrated short video." },
];

/** The numbered steps of the architecture diagram, in order (the numbers on its arrows). */
export const ARCHITECTURE = {
  label: "How one request flows through ClipCart",
  steps: [
    { id: "upload", title: "Upload", body: "the photo goes straight to storage with a signed link." },
    { id: "request", title: "Request", body: "the browser asks the web app for a generation." },
    { id: "insert", title: "Insert job", body: "after checking limits and budget, the web app writes a job row." },
    { id: "wake", title: "Wake", body: "the web app wakes the worker; no GPU runs while the queue is empty." },
    { id: "claim", title: "Claim", body: "one worker locks the job (FOR UPDATE SKIP LOCKED), so it never runs twice." },
    { id: "save", title: "Save", body: "the model's output goes to storage." },
    { id: "status", title: "Status", body: "the worker writes progress and “done” back to the job." },
    { id: "poll", title: "Poll", body: "the browser checks every 2 s (4 s after 30 s) and shows the result." },
  ] satisfies Note[],
  why: [
    { id: "idle", title: "No idle GPU bill.", body: "The worker starts when a job waits and stops when the queue is empty." },
    { id: "files", title: "Files skip the server.", body: "Signed links keep big files off Vercel." },
    { id: "queue", title: "The database is the queue.", body: "One less service to run; jobs survive restarts." },
  ] satisfies Note[],
  models: [
    { id: "sdxl", title: "SDXL + InstantID", body: "SDXL draws the image; InstantID locks the face" },
    { id: "lora", title: "LoRA", body: "learns one character (optional)" },
    { id: "ltx", title: "LTX-Video", body: "animates an image" },
    { id: "talk", title: "Ditto + Kokoro", body: "talking head + voice" },
    { id: "arcface", title: "ArcFace", body: "scores face similarity" },
  ] satisfies Note[],
};

export type Component = { id: string; title: string; body?: string; points?: string[] };

/** Each box from the diagram, in plain words. */
export const COMPONENTS: Component[] = [
  {
    id: "web",
    title: "Web app (Vercel)",
    body: "Serves the pages and the API. Checks every request (a valid prompt, 1/2/4 images, a character you own) and enforces the daily limit and GPU budget before any job exists.",
  },
  {
    id: "auth",
    title: "Auth (Better Auth)",
    body: "Email login and guest sessions: try it free with 1 image and no sign-up. Signing up later keeps the guest's work.",
  },
  { id: "postgres", title: "Postgres (Neon)", body: "Users, characters, photos and generations. The jobs table doubles as the work queue." },
  {
    id: "queue",
    title: "Job queue",
    points: ["One worker claims each job", "An idempotency key turns a double-clicked Generate into one job", "A sweeper retries or expires stuck jobs"],
  },
  {
    id: "worker",
    title: "AI worker (Modal)",
    points: ["Photo check: finds the face, rejects blurry or tiny photos", "Image: SDXL + InstantID", "Video: LTX-Video · Talking: Kokoro + Ditto · Story: ffmpeg"],
  },
  {
    id: "storage",
    title: "Object storage (B2)",
    body: "Every photo, image and video. Uploads go straight from the browser with signed links, so files never pass through the web server.",
  },
  {
    id: "cost",
    title: "Cost guards",
    points: ["Daily and monthly spend caps, plus an owner kill switch", "Each job reserves its cost before it runs, so the budget can't be overspent"],
  },
  {
    id: "ci",
    title: "CI/CD",
    points: ["Every change: lint, type checks, Python tests, ~400 browser tests", "Release: build → migrate the database (expand-only) → go live → smoke test"],
  },
];

export type Bar = {
  id: string;
  label: string;
  /** Small grey text after the label ("1024 px"). */
  note?: string;
  value: number;
  /** The value as shown at the bar's end ("82 s"). */
  display: string;
  /** Hover / focus text: the breakdown. */
  tip: string;
  /** A comparison bar, drawn in grey. */
  rest?: boolean;
};

export type BarChartData = { id: string; title: string; description: string; max: number; ticks: string[]; columns: [string, string, string]; bars: Bar[] };

/** Time per job: seconds from the click to the finished result, cold start included (README "Cloud jobs"). */
export const TIME_CHART: BarChartData = {
  id: "time",
  title: "Time per job",
  description: "Seconds from clicking the button to the finished result, cold start included.",
  max: 450,
  ticks: ["0", "112 s", "225 s", "337 s", "450 s"],
  columns: ["Job", "Time", "Breakdown"],
  bars: [
    { id: "photo", label: "Photo check", value: 18, display: "18 s", tip: "18 s from upload to “accepted” (CPU pool)" },
    { id: "ken-burns", label: "Ken Burns video", value: 20, display: "20 s", tip: "20 s on the media pool" },
    { id: "image", label: "One image", note: "1024 px", value: 82, display: "82 s", tip: "29 s model load + 26 s generating + 27 s GPU start and queue" },
    { id: "video", label: "AI video clip", note: "LTX-Video", value: 90, display: "90 s", tip: "64 s generating on an L4 + 26 s start and hand-off" },
    { id: "talking", label: "Talking video", note: "114 s long", value: 445, display: "445 s", tip: "445 s to make a 114 s video from a 1,999-character script" },
  ],
};

/** Cost per job in US dollars on Modal billing, cold start included. */
export const COST_CHART: BarChartData = {
  id: "cost",
  title: "Cost per job",
  description: "US dollars on Modal billing, cold start included.",
  max: 0.16,
  ticks: ["$0", "$0.04", "$0.08", "$0.12", "$0.16"],
  columns: ["Job", "Cost", "Breakdown"],
  bars: [
    { id: "photo", label: "Photo check", value: 0.0002, display: "$0.0002", tip: "$0.00017 of CPU" },
    { id: "image", label: "One image", value: 0.038, display: "$0.038", tip: "$0.0158 for the run; $0.038 with the container's boot and idle tail" },
    { id: "video", label: "AI video clip", value: 0.043, display: "$0.043", tip: "$0.041 of L4 GPU + $0.0024 of CPU" },
    { id: "talking", label: "Talking video", note: "114 s", value: 0.148, display: "$0.148", tip: "$0.148 for a 114 s video" },
  ],
};

/** Face kept: share of 128 test images where ArcFace says it's the same person (README "Test bench"). */
export const FACE_CHART: BarChartData = {
  id: "face",
  title: "Does the face stay the same person?",
  description: "Share of 128 test images where ArcFace says it's the same person as the reference.",
  max: 100,
  ticks: ["0%", "25%", "50%", "75%", "100%"],
  columns: ["Method", "Face kept", "Details"],
  bars: [
    { id: "instantid", label: "InstantID", note: "ClipCart", value: 95.3, display: "95.3%", tip: "95.3% pass (95% CI 84.3–100) · 8.45 s per image warm" },
    { id: "prompt-only", label: "Prompt only", note: "no face lock", value: 1.6, display: "1.6%", tip: "1.6% pass (95% CI 0–6.3) · 5.54 s per image warm", rest: true },
  ],
};

export const TOTAL_COST = {
  value: "$0.16",
  body: "for the whole cloud test: weight downloads, image builds and every real run, against a $6 cap.",
};

export const RESULTS_LINK = { label: "See the full face-lock test results", href: "/leaderboard" };

export const CONTACT = {
  eyebrow: "Get in touch",
  title: "I'm looking for a software engineering role",
  body: "Happy to walk through any part of this system.",
  repoLabel: "Code on GitHub",
  emailLabel: "Email me",
  linkedinLabel: "LinkedIn",
};
