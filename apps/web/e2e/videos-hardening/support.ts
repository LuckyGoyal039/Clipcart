/**
 * Video hardening helpers (adopted from the hostile V2 round). Users are e2e-hv2-*@test.clipcart.local; every email this process makes is
 * recorded and removed in afterAll with deleteTestUsers(exact emails). Never a LIKE cleanup.
 *
 * Every job a spec creates is PARKED (run_after a day ahead) right after the 202, and only runWorker un-parks it, so
 * no other worker can touch it. The worker always runs with --user-email-like e2e-hv2-% (test run: no heartbeat, no
 * sweep) and, unless a test says otherwise, --once --job-id <exact>.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { presignPut } from "../../src/server/storage";
import { deleteTestUsers, TEST_EMAIL_DOMAIN } from "../support/cleanup";
import { addReferencePhoto, seedGeneration, userIdByEmail } from "../support/seed";
import { RUN_ID } from "../support/run-id";
import { s3Failure } from "../support/s3-error";

export const HV2_EMAIL_LIKE = `e2e-hv2-%@${TEST_EMAIL_DOMAIN}`;
export const SCRATCH = process.env.HV2_SCRATCH ?? path.resolve(__dirname, "../../test-results/videos-hardening-scratch");
let n = 0;
export const hv2Email = (tag: string) =>
  `e2e-hv2-${RUN_ID}-${tag}-${Date.now()}-${++n}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`.toLowerCase();

let sqlHandle: ReturnType<typeof postgres> | null = null;
export function hdb() {
  if (!sqlHandle) {
    loadEnvFile();
    sqlHandle = postgres(process.env.DATABASE_URL!, { prepare: false, max: 3, idle_timeout: 15, max_lifetime: 120, connect_timeout: 30, onnotice: () => {} });
  }
  return sqlHandle;
}

export type HUser = { email: string; ctx: APIRequestContext; userId: string; charId: string; photoId: string };

const emails: string[] = [];
const ctxs: APIRequestContext[] = [];
export const trackEmail = (e: string) => emails.push(e);
/** Stops tracking an email (a later test deletes that user itself, by exact email). */
export const untrackEmail = (e: string) => {
  const i = emails.indexOf(e);
  if (i >= 0) emails.splice(i, 1);
};

async function withRetry(fn: () => Promise<APIResponse>, label: string): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    const ra = Number(res.headers()["x-retry-after"] ?? res.headers()["retry-after"] ?? 5);
    await new Promise((r) => setTimeout(r, Math.min(15, Math.max(1, ra)) * 1000 + 250));
  }
  throw new Error(`${label}: still rate limited`);
}

/** Signs up through the API on `ctx` (a page.request shares the cookies with the page). */
export async function signUpApi(ctx: APIRequestContext, email: string) {
  const res = await withRetry(() => ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "HV2 Tester" } }), "sign-up");
  expect(res.status(), await res.text()).toBe(200);
}

export async function makeCharacter(ctx: APIRequestContext, name: string): Promise<string> {
  const c = await withRetry(() => ctx.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } }), "character");
  expect(c.status(), await c.text()).toBe(201);
  return (await c.json()).id as string;
}

/** A signed-in user with one character and one accepted photo. Pass `ctx` to reuse a page's request context. */
export async function newUser(
  playwright: PlaywrightWorkerArgs["playwright"] | null,
  baseURL: string,
  tag: string,
  ctx?: APIRequestContext,
): Promise<HUser> {
  const email = hv2Email(tag);
  emails.push(email);
  const c = ctx ?? (await playwright!.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } }));
  if (!ctx) ctxs.push(c);
  await signUpApi(c, email);
  const charId = await makeCharacter(c, `HV2 ${tag}`);
  const userId = await userIdByEmail(email);
  const photoId = await addReferencePhoto(userId, charId);
  return { email, ctx: c, userId, charId, photoId };
}

export async function cleanupUsers() {
  for (const c of ctxs) await c.dispose().catch(() => {});
  ctxs.length = 0;
  if (emails.length) await deleteTestUsers([...emails]);
  emails.length = 0;
  if (sqlHandle) {
    await sqlHandle.end();
    sqlHandle = null;
  }
}

export const PROMPT = "hostile slow push in";

export function postVideo(u: HUser, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return u.ctx.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId: u.photoId }, prompt: PROMPT, ...data }, headers });
}

export async function parkJob(videoId: string) {
  await hdb()`update jobs set run_after = now() + interval '1 day'
    where type = 'generate_video' and status = 'waiting' and payload->>'videoId' = ${videoId}`;
}

/** POST and park at once. */
export async function createVideo(u: HUser, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await postVideo(u, data, headers);
  if (res.status() === 202 || res.status() === 200) await parkJob((await res.json()).id);
  return res;
}

export async function createOk(u: HUser, data: Record<string, unknown> = {}): Promise<string> {
  const res = await createVideo(u, data);
  expect(res.status(), await res.text()).toBe(202);
  return (await res.json()).id as string;
}

export type JobRow = { id: string; status: string; last_error: string | null; attempts: number; locked_by: string | null; run_after: Date };
export async function jobOf(videoId: string): Promise<JobRow | undefined> {
  const [j] = await hdb()<JobRow[]>`
    select id, status, last_error, attempts, locked_by, run_after from jobs where type = 'generate_video' and payload->>'videoId' = ${videoId}
    order by created_at desc limit 1`;
  return j;
}
export type VideoRowLite = { status: string; stage: string; progress: number; error_code: string | null; error_message: string | null; storage_key: string | null };
export async function videoRow(id: string): Promise<VideoRowLite | undefined> {
  const [v] = await hdb()<VideoRowLite[]>`select status, stage, progress, error_code, error_message, storage_key from videos where id = ${id}`;
  return v;
}

/** A succeeded generation with one image (the face fixture uploaded). */
export async function seedImage(u: HUser, prompt = "seeded portrait"): Promise<{ generationId: string; imageId: string }> {
  const g = await seedGeneration(u.userId, u.charId, { status: "succeeded", images: [{ position: 0, arcface: 0.6 }], prompt });
  const [img] = await hdb()<{ id: string }[]>`select id from generation_images where generation_id = ${g.id}`;
  return { generationId: g.id, imageId: img.id };
}

/** An ACCEPTED photo whose stored object is exactly `bytes` (to feed odd sources to the real worker). */
export async function seedPhotoBytes(u: HUser, bytes: Buffer, contentType: string): Promise<string> {
  const id = randomUUID();
  const ext = contentType === "image/png" ? "png" : contentType === "image/jpeg" ? "jpg" : "webp";
  const key = `u/${u.userId}/c/${u.charId}/photos/${id}.${ext}`;
  const url = await presignPut(key, contentType);
  const res = await fetch(url, { method: "PUT", body: new Uint8Array(bytes), headers: { "Content-Type": contentType } });
  if (!res.ok) throw new Error(`upload failed: ${await s3Failure(res)} (key ${key})`);
  await hdb()`insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status, role)
    values (${id}, ${u.charId}, ${key}, ${contentType}, ${Math.min(bytes.length, 5_242_880)}, 'accepted', 'train')`;
  return id;
}

export async function seedPhotoStatus(u: HUser, status: string): Promise<string> {
  const id = randomUUID();
  await hdb()`insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status)
    values (${id}, ${u.charId}, ${`u/${u.userId}/c/${u.charId}/photos/${id}.webp`}, 'image/webp', 100, ${status})`;
  return id;
}

export type SeedVideo = { status?: "queued" | "running" | "succeeded" | "failed" | "canceled"; createdAt?: Date; withJob?: "waiting" | "running" };

/** A videos row (optionally with a parked job). Succeeded rows point at keys that do not exist. */
export async function seedVideo(u: HUser, o: SeedVideo = {}): Promise<string> {
  const id = randomUUID();
  const status = o.status ?? "succeeded";
  const prefix = `u/${u.userId}/c/${u.charId}/vid/${id}/`;
  const done = status === "succeeded";
  const at = o.createdAt ?? new Date();
  await hdb()`insert into videos
      (id, user_id, character_id, source_kind, source_photo_id, source_storage_key, prompt, duration_s, motion, aspect, seed,
       status, stage, progress, engine, storage_key, poster_key, thumb_key, width, height, fps, frame_count, duration_ms,
       size_bytes, error_code, error_message, created_at, started_at, completed_at)
    values (${id}, ${u.userId}, ${u.charId}, 'character_photo', ${u.photoId}, ${`u/${u.userId}/c/${u.charId}/photos/${u.photoId}.webp`},
      'seeded video', 3, 'auto', 'square', 1, ${status},
      ${done ? "done" : status === "running" ? "rendering" : "queued"}, ${done ? 100 : status === "running" ? 40 : 0},
      ${done || status === "running" ? "kenburns@1" : null},
      ${done ? prefix + "video.mp4" : null}, ${done ? prefix + "poster.webp" : null}, ${done ? prefix + "poster-thumb.webp" : null},
      ${done ? 768 : null}, ${done ? 768 : null}, ${done ? 24 : null}, ${done ? 72 : null}, ${done ? 3000 : null}, ${done ? 1000 : null},
      ${status === "failed" ? "INTERNAL" : null}, ${status === "failed" ? "Seeded failure." : null},
      ${at}, ${status === "queued" ? null : at}, ${["succeeded", "failed", "canceled"].includes(status) ? at : null})`;
  if (o.withJob) {
    await hdb()`insert into jobs (type, status, payload, run_after, locked_by, locked_at, attempts)
      values ('generate_video', ${o.withJob}, ${hdb().json({ videoId: id, characterId: u.charId })}, now() + interval '1 day',
              ${o.withJob === "running" ? "local:hv2-dead-host:1" : null}, ${o.withJob === "running" ? new Date() : null},
              ${o.withJob === "running" ? 1 : 0})`;
  }
  return id;
}

// ------------------------------------------------------------------------------------------------ the real worker
const LOCAL_GPU = path.resolve(__dirname, "../../../../ai_worker/local_gpu");

export type WorkerOpts = {
  jobId?: string;
  once?: boolean;
  maxJobs?: number;
  env?: Record<string, string | undefined>;
  extraArgs?: string[];
  timeoutMs?: number;
};

export function workerEnv(extra: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    UV_PROJECT_ENVIRONMENT: path.join(process.env.LOCALAPPDATA!, "clipcart", process.env.CLIPCART_E2E_VENV ?? "venv-gpu-v2"),
    UV_LINK_MODE: "copy",
    PYTHONIOENCODING: "utf-8",
    ...extra,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return env as NodeJS.ProcessEnv;
}

/** Starts the worker (never with `generate`). Returns the child and a promise of its exit + output. */
export function startWorker(o: WorkerOpts = {}): { child: ChildProcess; done: Promise<{ code: number | null; out: string }>; out: () => string } {
  const args = ["run", "--frozen", "--no-sync", "clipcart-local-worker", "--types", "generate_video", "--no-wait-tables", "--user-email-like", HV2_EMAIL_LIKE];
  if (o.once ?? true) args.push("--once");
  if (o.maxJobs) args.push("--max-jobs", String(o.maxJobs));
  if (o.jobId) args.push("--job-id", o.jobId);
  args.push(...(o.extraArgs ?? []));
  const child = spawn("uv", args, { cwd: LOCAL_GPU, env: workerEnv(o.env), windowsHide: true });
  let out = "";
  child.stdout!.on("data", (d) => (out += String(d)));
  child.stderr!.on("data", (d) => (out += String(d)));
  const timer = setTimeout(() => killTree(child.pid), o.timeoutMs ?? 180_000);
  const done = new Promise<{ code: number | null; out: string }>((resolve) => {
    child.on("error", () => resolve({ code: null, out }));
    child.on("close", (c) => {
      clearTimeout(timer);
      resolve({ code: c, out: scrub(out) });
    });
  });
  return { child, done, out: () => scrub(out) };
}

const scrub = (s: string) => s.split(/\r?\n/).filter((l) => !/postgres(ql)?:\/\//i.test(l)).join("\n");
export const tail = (s: string, k = 20) => s.split("\n").slice(-k).join("\n");

/** Un-parks one job and runs the worker for exactly it. */
export async function runWorker(jobId: string, o: Omit<WorkerOpts, "jobId"> = {}) {
  await hdb()`update jobs set run_after = now() where id = ${jobId} and status = 'waiting'`;
  return startWorker({ ...o, jobId }).done;
}

export function killTree(pid: number | undefined) {
  if (!pid) return;
  try {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
    /* gone */
  }
}

export async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000, stepMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export type ApiVideo = {
  id: string;
  status: string;
  stage: string;
  progress: number;
  queuePosition: number | null;
  characterId: string;
  source: { kind: string; generationId: string | null; imageId: string | null; photoId: string | null; thumbnailUrl: string | null };
  prompt: string;
  durationS: number;
  motion: string;
  aspect: string;
  seed: number;
  video: { url: string; posterUrl: string; thumbnailUrl: string; width: number; height: number; fps: number; durationMs: number; sizeBytes: number; contentType: string } | null;
  engine: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
};

export async function getVideo(u: HUser, id: string): Promise<ApiVideo> {
  const res = await u.ctx.get(`/api/v1/videos/${id}`);
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as ApiVideo;
}

// ---------------------------------------------------------------------- a slow ffmpeg (a script WE wrote, no download)
/**
 * A .cmd shim that forwards to the real ffmpeg but sleeps HV2_SLOW_S seconds first when the call is the zoompan
 * encode. Lets a test catch the worker mid-encode. Returns the shim path; the python helper records its pid.
 */
export function slowFfmpegShim(realFfmpeg: string, python: string): string {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const py = path.join(SCRATCH, "slow_ffmpeg.py");
  fs.writeFileSync(
    py,
    [
      "import os, subprocess, sys, time",
      "args = sys.argv[1:]",
      "real = os.environ['HV2_REAL_FFMPEG']",
      "if any('zoompan' in a for a in args):",
      "    with open(os.path.join(os.environ['HV2_PID_DIR'], f'slow-{os.getpid()}.pid'), 'w') as f: f.write(str(os.getpid()))",
      "    time.sleep(float(os.environ.get('HV2_SLOW_S', '20')))",
      "sys.exit(subprocess.call([real] + args))",
      "",
    ].join("\n"),
  );
  const cmd = path.join(SCRATCH, "slow-ffmpeg.cmd");
  fs.writeFileSync(cmd, `@"${python}" -I "${py}" %*\r\n`);
  void realFfmpeg;
  return cmd;
}
