/**
 * Hostile V3 helpers (video controls: camera, intensity, end frame, engine capabilities).
 *
 * Users are e2e-hv3-*@test.clipcart.local. Every email this process makes is recorded and removed in afterAll with
 * deleteTestUsers(exact emails) - never a LIKE cleanup. Every job a spec creates is PARKED (run_after a day ahead)
 * right after the 202; only runWorker un-parks one, and the worker always runs as a test run (--once --job-id
 * <exact> --user-email-like e2e-hv3-%): no heartbeat row, no sweep.
 *
 * No test writes worker_heartbeats rows (design doc §13), so the capability resolver is attacked as a pure function
 * (unit-*.spec.ts) and the UI through a mocked /api/v1/videos/capabilities answer.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, type APIRequestContext, type APIResponse, type BrowserContext, type Page, type PlaywrightWorkerArgs } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { presignPut } from "../../src/server/storage";
import { deleteTestUsers, TEST_EMAIL_DOMAIN } from "../support/cleanup";
import { RUN_ID } from "../support/run-id";
import { s3Failure } from "../support/s3-error";
import { addReferencePhoto, putSeedObject, seedGeneration, userIdByEmail } from "../support/seed";

/** This run's hostile users only (e2e/support/run-id.ts): several runs share the dev database. */
export const HV3_EMAIL_LIKE = `e2e-hv3-${RUN_ID}-%@${TEST_EMAIL_DOMAIN}`;
export const SCRATCH = process.env.HV3_SCRATCH ?? path.resolve(__dirname, "../../test-results/hostile-v3-scratch");
let n = 0;
export const hv3Email = (tag: string) =>
  `e2e-hv3-${RUN_ID}-${tag}-${Date.now()}-${++n}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`.toLowerCase();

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

async function withRetry(fn: () => Promise<APIResponse>, label: string): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    const ra = Number(res.headers()["x-retry-after"] ?? res.headers()["retry-after"] ?? 5);
    await new Promise((r) => setTimeout(r, Math.min(15, Math.max(1, ra)) * 1000 + 250));
  }
  throw new Error(`${label}: still rate limited`);
}

export async function makeCharacter(ctx: APIRequestContext, name: string): Promise<string> {
  const c = await withRetry(() => ctx.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } }), "character");
  expect(c.status(), await c.text()).toBe(201);
  return (await c.json()).id as string;
}

/** A signed-in user with one character and one accepted photo (a real object). */
export async function newUser(playwright: PlaywrightWorkerArgs["playwright"] | null, baseURL: string, tag: string, ctx?: APIRequestContext): Promise<HUser> {
  const email = hv3Email(tag);
  emails.push(email);
  const c = ctx ?? (await playwright!.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } }));
  if (!ctx) ctxs.push(c);
  const res = await withRetry(() => c.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "HV3 Tester" } }), "sign-up");
  expect(res.status(), await res.text()).toBe(200);
  const charId = await makeCharacter(c, `HV3 ${tag}`);
  const userId = await userIdByEmail(email);
  const photoId = await addReferencePhoto(userId, charId);
  return { email, ctx: c, userId, charId, photoId };
}

/** Another character of the same user, with one accepted photo. */
export async function secondCharacter(u: HUser): Promise<{ charId: string; photoId: string }> {
  // A fresh name each call: names are unique per user, and one user may get several extra characters.
  const charId = await makeCharacter(u.ctx, `HV3 other ${Math.floor(Math.random() * 1e6)}`);
  const photoId = await addReferencePhoto(u.userId, charId);
  return { charId, photoId };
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

export const PROMPT = "hostile v3 camera move";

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

/** Cancel a queued video (frees a slot of the 2-active cap; canceled videos do not count toward the daily cap). */
export async function cancel(u: HUser, id: string) {
  const r = await u.ctx.post(`/api/v1/videos/${id}/cancel`);
  expect([200, 202, 204], await r.text()).toContain(r.status());
}

export type JobRow = { id: string; status: string; last_error: string | null; attempts: number };
export async function jobOf(videoId: string): Promise<JobRow | undefined> {
  const [j] = await hdb()<JobRow[]>`
    select id, status, last_error, attempts from jobs where type = 'generate_video' and payload->>'videoId' = ${videoId}
    order by created_at desc limit 1`;
  return j;
}

export type VideoDbRow = {
  status: string;
  motion: string;
  settings: Record<string, unknown>;
  engine: string | null;
  error_code: string | null;
  error_message: string | null;
  storage_key: string | null;
  width: number | null;
  height: number | null;
  frame_count: number | null;
};
export async function videoRow(id: string): Promise<VideoDbRow> {
  const [v] = await hdb()<VideoDbRow[]>`
    select status, motion, settings, engine, error_code, error_message, storage_key, width, height, frame_count from videos where id = ${id}`;
  return v;
}

/** A succeeded generation with one image (face fixture, or `bytes`). */
export async function seedImage(u: HUser, o: { charId?: string; bytes?: Buffer; prompt?: string } = {}): Promise<{ generationId: string; imageId: string; key: string }> {
  const g = await seedGeneration(u.userId, o.charId ?? u.charId, { status: "succeeded", images: [{ position: 0, arcface: 0.6 }], prompt: o.prompt ?? "hv3 seeded" });
  const [img] = await hdb()<{ id: string; storage_key: string }[]>`select id, storage_key from generation_images where generation_id = ${g.id}`;
  if (o.bytes) await putSeedObject(img.storage_key, o.bytes);
  return { generationId: g.id, imageId: img.id, key: img.storage_key };
}

/** An accepted photo whose stored object is exactly `bytes`. */
export async function seedPhotoBytes(u: HUser, bytes: Buffer, contentType = "image/png", charId = u.charId): Promise<string> {
  const id = randomUUID();
  const ext = contentType === "image/png" ? "png" : contentType === "image/jpeg" ? "jpg" : "webp";
  const key = `u/${u.userId}/c/${charId}/photos/${id}.${ext}`;
  const url = await presignPut(key, contentType);
  const res = await fetch(url, { method: "PUT", body: new Uint8Array(bytes), headers: { "Content-Type": contentType } });
  if (!res.ok) throw new Error(`upload failed: ${await s3Failure(res)} (key ${key})`);
  await hdb()`insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status, role)
    values (${id}, ${charId}, ${key}, ${contentType}, ${Math.min(bytes.length, 5_242_880)}, 'accepted', 'train')`;
  return id;
}

/** A photo row in a given status (no object). */
export async function seedPhotoStatus(u: HUser, status: string): Promise<string> {
  const id = randomUUID();
  await hdb()`insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status)
    values (${id}, ${u.charId}, ${`u/${u.userId}/c/${u.charId}/photos/${id}.webp`}, 'image/webp', 100, ${status})`;
  return id;
}

export type SeedVideo = { status?: "queued" | "succeeded" | "failed" | "canceled"; settings?: unknown; motion?: string; createdAt?: Date; seed?: number; durationS?: number };

/** A videos row without a job (no worker ever picks it up). Succeeded rows point at keys that may not exist. */
export async function seedVideo(u: HUser, o: SeedVideo = {}): Promise<string> {
  const id = randomUUID();
  const status = o.status ?? "succeeded";
  const prefix = `u/${u.userId}/c/${u.charId}/vid/${id}/`;
  const done = status === "succeeded";
  const at = o.createdAt ?? new Date();
  await hdb()`insert into videos
      (id, user_id, character_id, source_kind, source_photo_id, source_storage_key, prompt, duration_s, motion, aspect, seed,
       status, stage, progress, engine, storage_key, poster_key, thumb_key, width, height, fps, frame_count, duration_ms,
       size_bytes, error_code, error_message, created_at, started_at, completed_at, settings)
    values (${id}, ${u.userId}, ${u.charId}, 'character_photo', ${u.photoId}, ${`u/${u.userId}/c/${u.charId}/photos/${u.photoId}.webp`},
      'seeded video', ${o.durationS ?? 3}, ${o.motion ?? "auto"}, 'square', ${o.seed ?? 1}, ${status},
      ${done ? "done" : "queued"}, ${done ? 100 : 0}, ${done ? "kenburns@2" : null},
      ${done ? prefix + "video.mp4" : null}, ${done ? prefix + "poster.webp" : null}, ${done ? prefix + "poster-thumb.webp" : null},
      ${done ? 768 : null}, ${done ? 768 : null}, ${done ? 24 : null}, ${done ? 72 : null}, ${done ? 3000 : null}, ${done ? 1000 : null},
      ${status === "failed" ? "INTERNAL" : null}, ${status === "failed" ? "Seeded failure." : null},
      ${at}, ${status === "queued" ? null : at}, ${["succeeded", "failed", "canceled"].includes(status) ? at : null},
      ${hdb().json((o.settings ?? {}) as never)})`;
  return id;
}

/** Overwrite a video's settings jsonb (a tampered row: the server never writes these). */
export async function tamperSettings(id: string, settings: unknown) {
  // JSON text cast to jsonb, so a JSON null is stored as the jsonb value null (the column itself is NOT NULL).
  await hdb()`update videos set settings = ${JSON.stringify(settings)}::jsonb where id = ${id}`;
}

// ------------------------------------------------------------------------------------------------ the real worker
const LOCAL_GPU = path.resolve(__dirname, "../../../../ai_worker/local_gpu");

export type WorkerOpts = { venv?: string; cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number };

/**
 * Runs `clipcart-local-worker --once --job-id <id>` (test run: no heartbeat, no sweep). `venv` picks the code:
 * venv-gpu-v3 (default, this checkout) or venv-gpu-v2 (the pre-V3 worker, an editable install of clipcart-v2).
 */
export async function runWorker(jobId: string, o: WorkerOpts = {}): Promise<{ code: number | null; out: string }> {
  await hdb()`update jobs set run_after = now() where id = ${jobId} and status = 'waiting'`;
  const venv = o.venv ?? process.env.CLIPCART_E2E_VENV ?? "venv-gpu-v3";
  const env: Record<string, string | undefined> = {
    ...process.env,
    UV_PROJECT_ENVIRONMENT: path.join(process.env.LOCALAPPDATA!, "clipcart", venv),
    UV_LINK_MODE: "copy",
    PYTHONIOENCODING: "utf-8",
    ...o.env,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const args = ["run", "--frozen", "--no-sync", "clipcart-local-worker", "--types", "generate_video", "--once", "--no-wait-tables",
    "--job-id", jobId, "--user-email-like", HV3_EMAIL_LIKE];
  const child = spawn("uv", args, { cwd: o.cwd ?? LOCAL_GPU, env: env as NodeJS.ProcessEnv, windowsHide: true });
  let out = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", (d) => (out += String(d)));
  const timer = setTimeout(() => killTree(child.pid), o.timeoutMs ?? 180_000);
  const code = await new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (c) => resolve(c));
  });
  clearTimeout(timer);
  return { code, out: out.split(/\r?\n/).filter((l) => !/postgres(ql)?:\/\//i.test(l)).join("\n") };
}

export function killTree(pid: number | undefined) {
  if (!pid) return;
  try {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
    /* gone */
  }
}
export const tail = (s: string, k = 25) => s.split("\n").slice(-k).join("\n");

export type ApiVideo = {
  id: string;
  status: string;
  motion: string;
  camera: string;
  intensity: number;
  durationS: number;
  aspect: string;
  endFrame: { kind: string; generationId: string | null; imageId: string | null; photoId: string | null; thumbnailUrl: string | null } | null;
  video: { width: number; height: number; durationMs: number } | null;
  engine: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
};

export async function getVideo(u: HUser, id: string): Promise<ApiVideo> {
  const res = await u.ctx.get(`/api/v1/videos/${id}`);
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as ApiVideo;
}

// --------------------------------------------------------------------------------------------------------- UI
export async function signIn(context: BrowserContext, u: HUser) {
  await context.addCookies((await u.ctx.storageState()).cookies);
}

export const ALL_CAMERAS = [
  "auto", "zoom_in", "zoom_out", "pan_left", "pan_right", "static", "slow_push", "dolly_in", "dolly_out", "crash_zoom",
  "whip_pan", "tilt_up", "tilt_down", "crane_up", "crane_down", "orbit_left", "orbit_right", "handheld",
] as const;
export const LEGACY_CAMERAS = ["auto", "zoom_in", "zoom_out", "pan_left", "pan_right"] as const;

export type Caps = { engine: string | null; source: "worker" | "default"; cameras: string[]; intensity: boolean; endFrame: boolean; durations: number[]; aspects: string[] };
export const FULL_CAPS: Caps = { engine: null, source: "default", cameras: [...ALL_CAMERAS], intensity: true, endFrame: true, durations: [3, 4, 5], aspects: ["source", "landscape", "portrait", "square"] };
export const LEGACY_CAPS: Caps = { engine: "legacy", source: "worker", cameras: [...LEGACY_CAMERAS], intensity: false, endFrame: false, durations: [3, 4, 5], aspects: ["source", "landscape", "portrait", "square"] };

/**
 * Serve /api/v1/videos/capabilities from `get()` (so a test can change the answer mid-test). Counts the requests.
 * `delayMs` holds each answer back; `fail` answers 500.
 */
export async function mockCaps(page: Page, get: () => Caps | "fail", o: { delayMs?: () => number } = {}) {
  const state = { calls: 0 };
  await page.route("**/api/v1/videos/capabilities", async (route) => {
    state.calls++;
    const d = o.delayMs?.() ?? 0;
    if (d) await new Promise((r) => setTimeout(r, d));
    const c = get();
    if (c === "fail") {
      await route.fulfill({ status: 500, contentType: "application/problem+json", body: JSON.stringify({ type: "about:blank", title: "boom", status: 500, code: "INTERNAL" }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify(c) });
  });
  return state;
}

export const tiles = (page: Page) => page.getByTestId("animate-motion").getByRole("radio");
export const tile = (page: Page, cam: string) => page.getByTestId(`animate-motion-${cam}`);
