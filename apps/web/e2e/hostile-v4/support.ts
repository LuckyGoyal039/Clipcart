/**
 * Hostile V4 (talking videos) helpers. Users are e2e-hv4-<runId>-*@test.clipcart.local (support/run-id.ts), removed
 * by exact email in afterAll. Every job is parked right after the 202; only runHv4Worker un-parks one job, for this
 * run's e2e-hv4 users only. The worker is the REAL placeholder worker (tones + audiopulse) from venv-v4, started at
 * idle priority; specs that use it run on a laptop only (CI runners have no worker).
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import { deleteTestUsers, TEST_EMAIL_DOMAIN } from "../support/cleanup";
import { addReferencePhoto, postCharacter, userIdByEmail } from "../support/seed";
import { RUN_ID } from "../support/run-id";
import { parkJob, vdb, type ApiVideo, type VidUser } from "../support/videos";

export const HV4_EMAIL_LIKE = `e2e-hv4-${RUN_ID}-%@${TEST_EMAIL_DOMAIN}`;
let n = 0;
export const hv4Email = (tag: string) =>
  `e2e-hv4-${RUN_ID}-${tag}-${Date.now()}-${++n}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`.toLowerCase();

const created: VidUser[] = [];
const emails: string[] = [];
export const trackHv4Email = (e: string) => emails.push(e);

async function withRetry(fn: () => Promise<APIResponse>, label: string): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    const ra = Number(res.headers()["retry-after"] ?? 5);
    await new Promise((r) => setTimeout(r, Math.min(15, Math.max(1, ra)) * 1000 + 250));
  }
  throw new Error(`${label}: still rate limited`);
}

export async function newHv4User(playwright: PlaywrightWorkerArgs["playwright"], baseURL: string, tag: string): Promise<VidUser> {
  const email = hv4Email(tag);
  emails.push(email);
  const ctx: APIRequestContext = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  const res = await withRetry(() => ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "HV4 Tester" } }), "sign-up");
  expect(res.status(), await res.text()).toBe(200);
  const charId = await postCharacter(ctx, `HV4 ${tag}`);
  const userId = await userIdByEmail(email);
  const photoId = await addReferencePhoto(userId, charId);
  const u = { email, ctx, userId, charId, photoId };
  created.push(u);
  return u;
}

export async function cleanupHv4Users() {
  for (const u of created) await u.ctx.dispose().catch(() => {});
  if (emails.length) await deleteTestUsers([...emails]);
  created.length = 0;
  emails.length = 0;
}

export const SCRIPT = "Hello there, this is a hostile talking test.";

export function postTalk(u: VidUser, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return u.ctx.post("/api/v1/videos/talking", {
    data: { source: { kind: "character_photo", photoId: u.photoId }, script: SCRIPT, voice: "en_us_female", ...data },
    headers,
  });
}

export async function createTalk(u: VidUser, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await postTalk(u, data, headers);
  if (res.status() === 202 || res.status() === 200) await parkJob((await res.json()).id);
  return res;
}

export type TalkVideo = ApiVideo & {
  kind: "animate" | "talking";
  talking: { voice: string; voiceLabel: string; audioDurationMs: number | null; ttsEngine: string | null } | null;
};

export async function jobFor(videoId: string) {
  const [j] = await vdb()<{ id: string; type: string; status: string; attempts: number; last_error: string | null; locked_by: string | null }[]>`
    select id, type, status, attempts, last_error, locked_by from jobs where payload->>'videoId' = ${videoId} order by created_at desc limit 1`;
  return j;
}

export async function videoRow(videoId: string) {
  const [v] = await vdb()<Record<string, unknown>[]>`select * from videos where id = ${videoId}`;
  return v;
}

// Read lazily-safe: this module is also loaded on the Linux CI runners (no LOCALAPPDATA, no worker), where only the
// API and UI specs that never start a worker run.
const VENV = path.join(process.env.LOCALAPPDATA ?? "", "clipcart", process.env.CLIPCART_E2E_VENV ?? "venv-v4");
export const WORKER_EXE = path.join(VENV, "Scripts", "clipcart-local-worker.exe");
const LOCAL_GPU = path.resolve(__dirname, "../../../../ai_worker/local_gpu");

export type WorkerOpts = { types?: string; args?: string[]; env?: Record<string, string | undefined>; timeoutMs?: number; unpark?: boolean; jobId?: string | null };

/** Starts the real worker (idle priority) for one job id; returns the handle (for kill tests) and a promise of its result. */
export function startHv4Worker(o: WorkerOpts = {}): { child: ChildProcess; done: Promise<{ code: number | null; out: string }>; output: () => string } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.CLIPCART_REAL_MODELS = "0"; // never call Modal
  Object.assign(env, { PYTHONIOENCODING: "utf-8", CLIPCART_TTS_ENGINE: "tones", CLIPCART_TALKING_ENGINE: "audiopulse" });
  for (const [k, v] of Object.entries(o.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const args = [
    "--types", o.types ?? "generate_talking", "--once", "--no-wait-tables",
    ...(o.jobId ? ["--job-id", o.jobId] : []),
    "--user-email-like", HV4_EMAIL_LIKE,
    ...(o.args ?? []),
  ];
  const child = spawn(WORKER_EXE, args, { cwd: LOCAL_GPU, env: env as NodeJS.ProcessEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  if (child.pid) {
    // LOW LOAD: idle priority (ffmpeg children started later inherit it).
    // The venv exe is a launcher with a python child, so the whole tree is lowered.
    const ps = `Start-Sleep -Milliseconds 800; $ids=@(${child.pid}); for($i=0;$i -lt 3;$i++){ $ids += (Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ParentProcessId }).ProcessId; $ids = $ids | Select-Object -Unique }; foreach($p in $ids){ try { (Get-Process -Id $p).PriorityClass = 'Idle' } catch {} }`;
    spawn("powershell.exe", ["-NoProfile", "-Command", ps], { windowsHide: true, stdio: "ignore" });
  }
  let out = "";
  child.stdout!.on("data", (d) => (out += String(d)));
  child.stderr!.on("data", (d) => (out += String(d)));
  const timer = setTimeout(() => killTree(child), o.timeoutMs ?? 240_000);
  const done = new Promise<{ code: number | null; out: string }>((resolve) => {
    child.on("error", () => resolve({ code: null, out }));
    child.on("close", (c) => {
      clearTimeout(timer);
      resolve({ code: c, out: out.split(/\r?\n/).filter((l) => !/postgres(ql)?:\/\//i.test(l)).join("\n") });
    });
  });
  return { child, done, output: () => out };
}

export function killTree(child: ChildProcess) {
  if (!child.pid) return;
  try {
    execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
  } catch {
    /* already gone */
  }
}

export async function runHv4Worker(jobId: string, o: WorkerOpts = {}) {
  if (o.unpark !== false) await vdb()`update jobs set run_after = now() where id = ${jobId} and status = 'waiting'`;
  const r = await startHv4Worker({ ...o, jobId }).done;
  return { code: r.code, tail: r.out.split("\n").slice(-25).join("\n"), out: r.out };
}

export async function waitTalk(u: VidUser, id: string, statuses: string[], timeoutMs = 30_000): Promise<TalkVideo> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const res = await u.ctx.get(`/api/v1/videos/${id}`);
    expect(res.status()).toBe(200);
    const v = (await res.json()) as TalkVideo;
    if (statuses.includes(v.status) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 60_000, stepMs = 250): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
