/**
 * Helpers for the talking video specs (V4). Users are e2e-v4-<runId>-*@test.clipcart.local; each spec records the exact
 * emails it creates and removes them in afterAll (deleteTestUsers: exact emails, never a LIKE pattern).
 *
 * Live-worker isolation: every job is PARKED right after the 202 (parkJob, shared with V2), and only
 * runTalkingWorker un-parks it, for that exact job id and for e2e-v4-* users only. The worker runs the CPU
 * placeholders: the `tones` voice and the `audiopulse` talking engine (never SAPI, never a Modal engine).
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { expect, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import { deleteTestUsers, TEST_EMAIL_DOMAIN } from "./cleanup";
import { RUN_ID } from "./run-id";
import { addReferencePhoto, postCharacter, userIdByEmail } from "./seed";
import { parkJob, vdb, type ApiVideo, type VidUser } from "./videos";

export const V4_EMAIL_LIKE = `e2e-v4-${RUN_ID}-%@${TEST_EMAIL_DOMAIN}`;
let n = 0;
export const v4Email = (tag: string) =>
  `e2e-v4-${RUN_ID}-${tag}-${Date.now()}-${++n}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`.toLowerCase();

const created: VidUser[] = [];
const emails: string[] = [];
export const trackV4Email = (email: string) => emails.push(email);

async function withRetry(fn: () => Promise<APIResponse>, label: string): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    const ra = Number(res.headers()["x-retry-after"] ?? res.headers()["retry-after"] ?? 5);
    await new Promise((r) => setTimeout(r, Math.min(15, Math.max(1, ra)) * 1000 + 250));
  }
  throw new Error(`${label}: still rate limited`);
}

/** A signed-in e2e-v4 user with one character that has one accepted photo (fixture uploaded). */
export async function newTalkUser(playwright: PlaywrightWorkerArgs["playwright"], baseURL: string, tag: string): Promise<VidUser> {
  const email = v4Email(tag);
  emails.push(email);
  const ctx: APIRequestContext = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  const res = await withRetry(() => ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Talk Tester" } }), "sign-up");
  expect(res.status(), await res.text()).toBe(200);
  const charId = await postCharacter(ctx, `Talk ${tag}`);
  const userId = await userIdByEmail(email);
  const photoId = await addReferencePhoto(userId, charId);
  const u = { email, ctx, userId, charId, photoId };
  created.push(u);
  return u;
}

export async function cleanupTalkUsers() {
  for (const u of created) await u.ctx.dispose().catch(() => {});
  if (emails.length) await deleteTestUsers([...emails]);
  created.length = 0;
  emails.length = 0;
}

export const SCRIPT = "Hello there! Thanks for stopping by the park today.";

export function postTalking(u: VidUser, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return u.ctx.post("/api/v1/videos/talking", {
    data: { source: { kind: "character_photo", photoId: u.photoId }, script: SCRIPT, voice: "en_us_female", ...data },
    headers,
  });
}

/** POST a talking video and park its job at once (a live worker must not run it). */
export async function createTalking(u: VidUser, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await postTalking(u, data, headers);
  if (res.status() === 202 || res.status() === 200) await parkJob((await res.json()).id);
  return res;
}

export type ApiTalkingVideo = ApiVideo & {
  kind: "animate" | "talking";
  talking: { voice: string; voiceLabel: string; audioDurationMs: number | null; ttsEngine: string | null } | null;
};

/**
 * Runs the REAL worker for one talking job: `clipcart-local-worker --once --job-id <id> --types generate_talking
 * --no-wait-tables --user-email-like e2e-v4-%`, with CLIPCART_TTS_ENGINE=tones and the audiopulse engine (CPU, no
 * GPU lock). The venv is %LOCALAPPDATA%\clipcart\<CLIPCART_E2E_VENV or venv-v4>, an editable install of this checkout.
 */
export async function runTalkingWorker(jobId: string, extraArgs: string[] = [], env: Record<string, string> = {}): Promise<{ code: number | null; tail: string }> {
  await vdb()`update jobs set run_after = now() where id = ${jobId} and status = 'waiting'`;
  const localGpu = path.resolve(__dirname, "../../../../ai_worker/local_gpu");
  const childEnv = {
    ...process.env,
    UV_PROJECT_ENVIRONMENT: path.join(process.env.LOCALAPPDATA!, "clipcart", process.env.CLIPCART_E2E_VENV ?? "venv-v4"),
    UV_LINK_MODE: "copy",
    PYTHONIOENCODING: "utf-8",
    CLIPCART_TTS_ENGINE: "tones",
    CLIPCART_TALKING_ENGINE: "audiopulse",
    ...env,
  };
  const child = spawn(
    "uv",
    [
      "run", "--frozen", "--no-sync", "clipcart-local-worker",
      "--types", "generate_talking", "--once", "--no-wait-tables",
      "--job-id", jobId,
      "--user-email-like", V4_EMAIL_LIKE,
      ...extraArgs,
    ],
    { cwd: localGpu, env: childEnv, windowsHide: true },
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
