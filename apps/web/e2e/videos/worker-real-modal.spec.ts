/**
 * REAL model end to end (project `videos-real-modal`, TEST ONLY, costs a few cents): create a video -> the local
 * worker with `--types generate_video --video-engine ltx_modal` -> LTX-Video on a Modal L4 -> the worker probes,
 * makes the poster and uploads -> a playable mp4.
 *
 * Opt-in: runs only when CLIPCART_REAL_MODELS=1 is set in the shell that starts Playwright, and the Modal app
 * `clipcart-real-models` is deployed (ai_worker/real_models/rm_app.py). Needs a web server with VIDEO_ENABLED=1
 * (E2E_BASE_URL) and the venv %LOCALAPPDATA%\clipcart\<CLIPCART_E2E_VENV or venv-rm> with clipcart-local installed.
 * Users are e2e-rm-*@test.clipcart.local, removed by exact email in afterAll. The job only runs on a worker
 * started here with --job-id and --user-email-like e2e-rm-%, so no real user's job is ever claimed.
 * Set RM_SAMPLE_OUT to a file path to keep the mp4 for watching.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type PlaywrightWorkerArgs } from "@playwright/test";
import { deleteTestUsers, TEST_EMAIL_DOMAIN } from "../support/cleanup";
import { addReferencePhoto, userIdByEmail } from "../support/seed";
import { cleanupVidUsers, createVideo, jobOf, seedImage, vdb, waitForVideo, type VidUser } from "../support/videos";
import { RUN_ID } from "../support/run-id";

const RM_LIKE = `e2e-rm-%@${TEST_EMAIL_DOMAIN}`;
const emails: string[] = [];
const contexts: APIRequestContext[] = [];

test.skip(process.env.CLIPCART_REAL_MODELS !== "1", "real models are opt-in: set CLIPCART_REAL_MODELS=1");
test.describe.configure({ mode: "serial" });
test.afterAll(async () => {
  for (const c of contexts) await c.dispose().catch(() => {});
  if (emails.length) await deleteTestUsers([...emails]);
  await cleanupVidUsers(); // closes the shared SQL handle
});

async function newRmUser(playwright: PlaywrightWorkerArgs["playwright"], baseURL: string): Promise<VidUser> {
  const email = `e2e-rm-${RUN_ID}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`.toLowerCase();
  emails.push(email);
  const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  contexts.push(ctx);
  const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "RM Tester" } });
  expect(res.status(), await res.text()).toBe(200);
  const c = await ctx.post("/api/v1/characters", { data: { name: "RM", consent: { accepted: true, version: "2026-12-v1" } } });
  expect(c.status(), await c.text()).toBe(201);
  const charId = (await c.json()).id as string;
  const userId = await userIdByEmail(email);
  const photoId = await addReferencePhoto(userId, charId);
  return { email, ctx, userId, charId, photoId };
}

/** The real local worker for one job, with the given extra env. Returns the exit code and a log tail (no URLs). */
async function runWorker(jobId: string, env: Record<string, string>, timeoutMs: number): Promise<{ code: number | null; tail: string }> {
  await vdb()`update jobs set run_after = now() where id = ${jobId} and status = 'waiting'`;
  const venv = path.join(process.env.LOCALAPPDATA!, "clipcart", process.env.CLIPCART_E2E_VENV ?? "venv-rm");
  const exe = path.join(venv, "Scripts", "clipcart-local-worker.exe");
  const child = spawn(
    exe,
    ["--types", "generate_video", "--video-engine", "ltx_modal", "--once", "--no-wait-tables", "--job-id", jobId,
      "--user-email-like", RM_LIKE],
    { cwd: path.resolve(__dirname, "../../../../ai_worker/local_gpu"), env: { ...process.env, PYTHONIOENCODING: "utf-8", ...env }, windowsHide: true },
  );
  let out = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", (d) => (out += String(d)));
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const code = await new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (c) => resolve(c));
  });
  clearTimeout(timer);
  const tail = out.split(/\r?\n/).filter((l) => !/postgres(ql)?:\/\/|https?:\/\//i.test(l)).slice(-15).join("\n");
  return { code, tail };
}

test("without the opt-in the worker refuses ltx_modal and spends nothing", async ({ playwright, baseURL }) => {
  const u = await newRmUser(playwright, baseURL!);
  const { imageId } = await seedImage(u);
  const res = await createVideo(u, { source: { kind: "generation_image", imageId }, durationS: 3, aspect: "landscape" });
  expect(res.status(), await res.text()).toBe(202);
  const id = (await res.json()).id as string;
  const job = await jobOf(id);
  const run = await runWorker(job!.id, { CLIPCART_REAL_MODELS: "" }, 120_000);
  expect(run.code, run.tail).toBe(3); // EXIT_CONFIG: --types named generate_video and its engine failed check()
  expect(run.tail).toContain("real_models_disabled");
  expect((await jobOf(id))!.status).toBe("waiting"); // never claimed
});

test("image -> local worker -> LTX on Modal -> a real 3 s mp4", async ({ playwright, baseURL }) => {
  test.setTimeout(900_000);
  const u = await newRmUser(playwright, baseURL!);
  const { imageId } = await seedImage(u);
  const res = await createVideo(u, {
    source: { kind: "generation_image", imageId },
    prompt: "she smiles warmly and tilts her head, soft studio light",
    durationS: 3,
    aspect: "landscape",
    motion: "zoom_in",
  });
  expect(res.status(), await res.text()).toBe(202);
  const id = (await res.json()).id as string;
  const job = await jobOf(id);

  // Watch progress while the worker runs.
  const seen: string[] = [];
  let running = true;
  const watcher = (async () => {
    while (running) {
      const v = await (await u.ctx.get(`/api/v1/videos/${id}`)).json();
      const note = `${v.stage}:${v.progress}`;
      if (seen[seen.length - 1] !== note) seen.push(note);
      await new Promise((r) => setTimeout(r, 1000));
    }
  })();
  const t0 = Date.now();
  const run = await runWorker(job!.id, { CLIPCART_REAL_MODELS: "1" }, 840_000);
  running = false;
  await watcher;
  const wallS = Math.round((Date.now() - t0) / 100) / 10;
  expect(run.code, run.tail).toBe(0);

  const v = await waitForVideo(u, id, ["succeeded", "failed"]);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect(v).toMatchObject({ stage: "done", progress: 100, engine: "ltx_modal@0.9.8-2b-distilled", error: null });
  expect(v.video).toMatchObject({ width: 768, height: 448, fps: 24, contentType: "video/mp4" });
  expect(Math.abs(v.video!.durationMs - 3042)).toBeLessThanOrEqual(50);
  expect(await jobOf(id)).toMatchObject({ status: "done" });
  expect(seen.some((s) => s.startsWith("rendering:"))).toBe(true);

  const mp4 = await fetch(v.video!.url);
  expect(mp4.status).toBe(200);
  const buf = Buffer.from(await mp4.arrayBuffer());
  expect(buf.subarray(4, 8).toString("latin1")).toBe("ftyp");
  expect(buf.length).toBe(v.video!.sizeBytes);
  if (process.env.RM_SAMPLE_OUT) fs.writeFileSync(process.env.RM_SAMPLE_OUT, buf);
  console.log(JSON.stringify({ wallS, progress: seen, bytes: buf.length }));
});
