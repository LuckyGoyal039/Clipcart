/**
 * Helpers for the video specs (V2). Users are e2e-vid-*@test.clipcart.local; each spec records the exact emails it
 * creates and removes them in afterAll with deleteTestUsers (exact emails, never a LIKE pattern).
 *
 * Live-worker isolation: once a laptop worker runs V2 code it finishes a Ken Burns job in about a second, so every
 * job a spec creates is PARKED right after the 202 (run_after a day ahead) and only `runVideoWorker` un-parks it.
 * Seeded videos get no job row unless a test runs the worker for that exact job.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deleteTestUsers, TEST_EMAIL_DOMAIN } from "./cleanup";
import { addReferencePhoto, putSeedObject, seedGeneration, userIdByEmail } from "./seed";
import { RUN_ID } from "./run-id";

export type VidUser = { email: string; ctx: APIRequestContext; userId: string; charId: string; photoId: string };

export const VID_EMAIL_LIKE = `e2e-vid-%@${TEST_EMAIL_DOMAIN}`;
/** V3 specs use their own prefix (e2e-v3-*), and run the worker for exactly those users. */
export const V3_EMAIL_LIKE = `e2e-v3-${RUN_ID}-%@${TEST_EMAIL_DOMAIN}`;
let n = 0;
export const vidEmail = (tag: string, prefix = "e2e-vid") =>
  `${prefix}-${RUN_ID}-${tag}-${Date.now()}-${++n}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`.toLowerCase();

let sqlHandle: ReturnType<typeof postgres> | null = null;
export function vdb() {
  if (!sqlHandle) {
    loadEnvFile();
    sqlHandle = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2, onnotice: () => {} });
  }
  return sqlHandle;
}

async function withRetry(fn: () => Promise<APIResponse>, label: string): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    const ra = Number(res.headers()["x-retry-after"] ?? res.headers()["retry-after"] ?? 5);
    await new Promise((r) => setTimeout(r, Math.min(15, Math.max(1, ra)) * 1000 + 250));
  }
  throw new Error(`${label}: still rate limited`);
}

const created: VidUser[] = [];
const emails: string[] = [];

/** Records an email made outside newVidUser (e.g. a UI sign-up) so cleanupVidUsers removes it too. */
export const trackEmail = (email: string) => emails.push(email);

/** A signed-in test user with one character that has one accepted photo. */
export async function newVidUser(
  playwright: PlaywrightWorkerArgs["playwright"],
  baseURL: string,
  tag: string,
  opts: { prefix?: string } = {},
): Promise<VidUser> {
  const email = vidEmail(tag, opts.prefix);
  emails.push(email);
  const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  const res = await withRetry(() => ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Video Tester" } }), "sign-up");
  expect(res.status(), await res.text()).toBe(200);
  const c = await withRetry(
    () => ctx.post("/api/v1/characters", { data: { name: `Vid ${tag}`, consent: { accepted: true, version: "2026-12-v1" } } }),
    "character",
  );
  expect(c.status(), await c.text()).toBe(201);
  const charId = (await c.json()).id as string;
  const userId = await userIdByEmail(email);
  const photoId = await addReferencePhoto(userId, charId);
  const u = { email, ctx, userId, charId, photoId };
  created.push(u);
  return u;
}

export async function cleanupVidUsers() {
  for (const u of created) await u.ctx.dispose().catch(() => {});
  if (emails.length) await deleteTestUsers([...emails]);
  created.length = 0;
  emails.length = 0;
  if (sqlHandle) {
    await sqlHandle.end();
    sqlHandle = null;
  }
}

/** A succeeded generation with one image (fixture uploaded; `bytes` replaces the image object, e.g. a red frame). */
export async function seedImage(
  u: VidUser,
  prompt = "seeded portrait",
  opts: { bytes?: Buffer; charId?: string } = {},
): Promise<{ generationId: string; imageId: string }> {
  const charId = opts.charId ?? u.charId;
  const g = await seedGeneration(u.userId, charId, { status: "succeeded", images: [{ position: 0, arcface: 0.6 }], prompt });
  const [img] = await vdb()<{ id: string; storage_key: string }[]>`select id, storage_key from generation_images where generation_id = ${g.id}`;
  if (opts.bytes) await putSeedObject(img.storage_key, opts.bytes);
  return { generationId: g.id, imageId: img.id };
}

/** Another accepted photo of the user's character (a real object, so a worker can use it). */
export const addPhoto = (u: VidUser, charId = u.charId) => addReferencePhoto(u.userId, charId);

/** A photo in a given status (no object uploaded: never used as a source by a worker). */
export async function seedPhoto(u: VidUser, status: string): Promise<string> {
  const id = randomUUID();
  await vdb()`insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status)
    values (${id}, ${u.charId}, ${`u/${u.userId}/c/${u.charId}/photos/${id}.webp`}, 'image/webp', 100, ${status})`;
  return id;
}

export const PROMPT = "a slow cinematic push in";

export function postVideo(u: VidUser, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return u.ctx.post("/api/v1/videos", {
    data: { source: { kind: "character_photo", photoId: u.photoId }, prompt: PROMPT, ...data },
    headers,
  });
}

/** POST a video and park its job at once (a live V2 worker must not run it). */
export async function createVideo(u: VidUser, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await postVideo(u, data, headers);
  if (res.status() === 202 || res.status() === 200) await parkJob((await res.json()).id);
  return res;
}

export async function parkJob(videoId: string) {
  await vdb()`update jobs set run_after = now() + interval '1 day'
    where type in ('generate_video', 'generate_talking', 'generate_story') and status = 'waiting' and payload->>'videoId' = ${videoId}`;
}

export async function jobOf(videoId: string): Promise<{ id: string; status: string; last_error: string | null } | undefined> {
  const [j] = await vdb()<{ id: string; status: string; last_error: string | null }[]>`
    select id, status, last_error from jobs where type in ('generate_video', 'generate_talking', 'generate_story') and payload->>'videoId' = ${videoId}
    order by created_at desc limit 1`;
  return j;
}

export type SeedVideo = {
  status?: "queued" | "running" | "succeeded" | "failed" | "canceled";
  createdAt?: Date;
  errorCode?: string | null;
  errorMessage?: string | null;
  prompt?: string;
  /** V3: videos.settings (default {} = a V2 row) and the legacy motion column. */
  settings?: Record<string, unknown>;
  motion?: string;
};

/** A videos row without a job (so no worker ever picks it up). Succeeded rows point at keys that may not exist. */
export async function seedVideo(u: VidUser, o: SeedVideo = {}): Promise<string> {
  const id = randomUUID();
  const status = o.status ?? "succeeded";
  const prefix = `u/${u.userId}/c/${u.charId}/vid/${id}/`;
  const done = status === "succeeded";
  const at = o.createdAt ?? new Date();
  await vdb()`insert into videos
      (id, user_id, character_id, source_kind, source_photo_id, source_storage_key, prompt, duration_s, motion, aspect, seed,
       status, stage, progress, engine, storage_key, poster_key, thumb_key, width, height, fps, frame_count, duration_ms,
       size_bytes, error_code, error_message, created_at, started_at, completed_at, settings)
    values (${id}, ${u.userId}, ${u.charId}, 'character_photo', ${u.photoId}, ${`u/${u.userId}/c/${u.charId}/photos/${u.photoId}.webp`},
      ${o.prompt ?? "seeded video"}, 3, ${o.motion ?? "auto"}, 'square', 1, ${status},
      ${done ? "done" : status === "running" ? "rendering" : "queued"}, ${done ? 100 : status === "running" ? 40 : 0},
      ${done || status === "running" ? "kenburns@1" : null},
      ${done ? prefix + "video.mp4" : null}, ${done ? prefix + "poster.webp" : null}, ${done ? prefix + "poster-thumb.webp" : null},
      ${done ? 768 : null}, ${done ? 768 : null}, ${done ? 24 : null}, ${done ? 72 : null}, ${done ? 3000 : null}, ${done ? 1000 : null},
      ${o.errorCode ?? (status === "failed" ? "INTERNAL" : null)}, ${o.errorMessage ?? (status === "failed" ? "Seeded failure." : null)},
      ${at}, ${status === "queued" ? null : at}, ${["succeeded", "failed", "canceled"].includes(status) ? at : null},
      ${vdb().json((o.settings ?? {}) as never)})`;
  return id;
}

/**
 * Runs the REAL video worker for one job: `clipcart-local-worker --once --job-id <id> --types generate_video
 * --no-wait-tables --user-email-like e2e-vid-%`. It never takes a real user's job, writes no heartbeat and never
 * sweeps. The venv is %LOCALAPPDATA%\clipcart\<CLIPCART_E2E_VENV or venv-gpu-v2>, an editable install of THIS
 * checkout (venv-gpu-a points at another checkout without video support).
 */
export async function runVideoWorker(jobId: string, emailLike = VID_EMAIL_LIKE): Promise<{ code: number | null; tail: string }> {
  await vdb()`update jobs set run_after = now() where id = ${jobId} and status = 'waiting'`;
  const localGpu = path.resolve(__dirname, "../../../../ai_worker/local_gpu");
  const env = {
    ...process.env,
    UV_PROJECT_ENVIRONMENT: path.join(process.env.LOCALAPPDATA!, "clipcart", process.env.CLIPCART_E2E_VENV ?? "venv-gpu-v2"),
    UV_LINK_MODE: "copy",
    PYTHONIOENCODING: "utf-8",
  };
  // Async spawn, not spawnSync: a blocked event loop misses the server closing idle keep-alive sockets, and the next
  // API call then fails with ECONNRESET.
  const child = spawn(
    "uv",
    [
      "run", "--frozen", "--no-sync", "clipcart-local-worker",
      "--types", "generate_video", "--once", "--no-wait-tables",
      "--job-id", jobId,
      "--user-email-like", emailLike,
    ],
    { cwd: localGpu, env, windowsHide: true },
  );
  let out = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", (d) => (out += String(d)));
  const timer = setTimeout(() => child.kill(), 180_000);
  const code = await new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (c) => resolve(c));
  });
  clearTimeout(timer);
  const tail = out.split(/\r?\n/).filter((l) => !/postgres(ql)?:\/\//i.test(l)).slice(-15).join("\n");
  return { code, tail };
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
  camera: string;
  intensity: number;
  endFrame: { kind: string; generationId: string | null; imageId: string | null; photoId: string | null; thumbnailUrl: string | null } | null;
  aspect: string;
  seed: number;
  video: { url: string; posterUrl: string; thumbnailUrl: string; width: number; height: number; fps: number; durationMs: number; sizeBytes: number; contentType: string } | null;
  engine: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
  createdAt: string;
};

export async function waitForVideo(u: VidUser, id: string, statuses: string[], timeoutMs = 30_000): Promise<ApiVideo> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const res = await u.ctx.get(`/api/v1/videos/${id}`);
    expect(res.status()).toBe(200);
    const v = (await res.json()) as ApiVideo;
    if (statuses.includes(v.status) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
}
