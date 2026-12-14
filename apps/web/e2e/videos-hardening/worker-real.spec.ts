/**
 * The REAL video worker under attack (`clipcart-local-worker --types generate_video`, Ken Burns, CPU only). Every
 * run is limited to e2e-hv2-* users and (almost always) one exact job id. A slow-ffmpeg shim (a .cmd + .py WE wrote,
 * forwarding to the installed ffmpeg) holds the worker mid-encode so we can attack a RUNNING video.
 *
 * Adopted from the hostile V2 round (project `videos-hardening`; ffmpeg and %LOCALAPPDATA%/clipcart/venv-gpu-v2 needed).
 * The odd source images are written once by make_sources.py (beforeAll, into test-results). Run it on its own:
 *   pnpm --filter web exec playwright test --project=videos-hardening --workers=1
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { countPrefix } from "../support/account-seed";
import { expectProblem } from "../support/options-api";
import {
  SCRATCH,
  cleanupUsers,
  createOk,
  getVideo,
  hdb,
  jobOf,
  killTree,
  newUser,
  runWorker,
  seedPhotoBytes,
  startWorker,
  tail,
  videoRow,
  waitFor,
  workerEnv,
  type HUser,
} from "./support";

test.beforeAll(() => {
  if (fs.existsSync(path.join(SOURCES, "over5mb.png"))) return;
  const r = spawnSync(PY, ["-I", path.resolve(__dirname, "make_sources.py"), SOURCES], { encoding: "utf8", timeout: 120_000 });
  expect(r.status, (r.stderr || "").slice(-1000)).toBe(0);
});

test.afterAll(async () => {
  for (const pid of shimPids()) killTree(pid);
  await cleanupUsers();
});
// Not serial: one failure must not skip the rest. Cross-test state goes through files in SCRATCH.

const LOCAL_GPU = path.resolve(__dirname, "../../../../ai_worker/local_gpu");
const PY = path.join(process.env.LOCALAPPDATA!, "clipcart", process.env.CLIPCART_E2E_VENV ?? "venv-gpu-v2", "Scripts", "python.exe");
const SOURCES = path.join(SCRATCH, "sources");
const REAL_FFMPEG = (spawnSync("where", ["ffmpeg"], { encoding: "utf8" }).stdout || "").split(/\r?\n/)[0].trim();
const PID_ROOT = path.join(SCRATCH, "pids");
const KILL_STATE = path.join(SCRATCH, "kill-state.json");

function shim(name: string): string {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const py = path.join(SCRATCH, "slow_ffmpeg.py");
  if (!fs.existsSync(py)) {
    fs.writeFileSync(
      py,
      [
        "import os, subprocess, sys, time",
        "args = sys.argv[1:]",
        "if any('zoompan' in a for a in args):",
        "    d = os.environ.get('HV2_PID_DIR')",
        "    if d:",
        "        os.makedirs(d, exist_ok=True)",
        "        open(os.path.join(d, f'{os.getpid()}.pid'), 'w').write(str(os.getpid()))",
        "    time.sleep(float(os.environ.get('HV2_SLOW_S', '0')))",
        "sys.exit(subprocess.call([os.environ['HV2_REAL_FFMPEG']] + args))",
        "",
      ].join("\n"),
    );
  }
  const cmd = path.join(SCRATCH, `${name}.cmd`);
  fs.writeFileSync(cmd, `@"${PY}" -I "${py}" %*\r\n`);
  return cmd;
}

function shimEnv(name: string, slowS: number, pidDir: string) {
  return { CLIPCART_FFMPEG: shim(name), HV2_REAL_FFMPEG: REAL_FFMPEG, HV2_SLOW_S: String(slowS), HV2_PID_DIR: pidDir };
}

function shimPids(): number[] {
  if (!fs.existsSync(PID_ROOT)) return [];
  const out: number[] = [];
  for (const d of fs.readdirSync(PID_ROOT)) for (const f of fs.readdirSync(path.join(PID_ROOT, d))) out.push(Number(f.replace(".pid", "")));
  return out;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Starts a worker for `jobId` behind the slow shim and waits until the video is running and ffmpeg was reached. */
async function startSlow(jobId: string, videoId: string, tag: string, slowS: number, extra: string[] = []) {
  const pidDir = path.join(PID_ROOT, tag);
  fs.rmSync(pidDir, { recursive: true, force: true });
  await hdb()`update jobs set run_after = now() where id = ${jobId} and status = 'waiting'`;
  const w = startWorker({ jobId, env: shimEnv(`shim-${tag}`, slowS, pidDir), extraArgs: extra });
  const ok = await waitFor(
    async () => ({ v: await videoRow(videoId), pid: fs.existsSync(pidDir) && fs.readdirSync(pidDir).length > 0 }),
    (s) => s.v?.status === "running" && s.pid,
    150_000,
    200,
  );
  expect(ok.v?.status, tail(w.out())).toBe("running");
  expect(ok.pid, "the shim reached the zoompan encode").toBe(true);
  return { w, pidDir };
}

async function prefixCount(u: HUser, videoId?: string) {
  return countPrefix(videoId ? `u/${u.userId}/c/${u.charId}/vid/${videoId}/` : `u/${u.userId}/c/${u.charId}/vid/`);
}

// ------------------------------------------------------------------------------------------- 1. kill mid-encode

test("kill the worker mid-encode: the job and video stay `running`; a quick restart does not pick it up", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "kill");
  const id = await createOk(u, { durationS: 3 });
  const job = (await jobOf(id))!;
  const { w } = await startSlow(job.id, id, "kill", 120);
  killTree(w.child.pid);
  await w.done;
  const at = Date.now();
  fs.writeFileSync(KILL_STATE, JSON.stringify({ email: u.email, userId: u.userId, id, jobId: job.id, at }));
  // no stray shim/ffmpeg left behind by the tree kill
  await new Promise((r) => setTimeout(r, 1500));
  const stray = fs.readdirSync(path.join(PID_ROOT, "kill")).map((f) => Number(f.replace(".pid", ""))).filter(alive);
  expect(stray, "processes left after killing the worker tree").toEqual([]);

  const j = (await jobOf(id))!;
  expect(j.status).toBe("running");
  expect((await videoRow(id))!.status).toBe("running");
  // The API (lazy expiry only touches WAITING jobs) still says running
  expect((await getVideo(u, id)).status).toBe("running");
  // the user can neither cancel nor delete it meanwhile
  await expectProblem(await u.ctx.post(`/api/v1/videos/${id}/cancel`), 409, "NOT_CANCELLABLE");
  await expectProblem(await u.ctx.delete(`/api/v1/videos/${id}`), 409, "VIDEO_ACTIVE");

  // quick restart (< 10 min): reset_stale ignores it (by design), the claim finds nothing
  const again = await startWorker({ jobId: job.id }).done;
  expect(again.code, tail(again.out)).toBe(0);
  expect((await videoRow(id))!.status).toBe("running");
  // leave nothing running behind: afterAll deletes the user by exact email
  await hdb()`update jobs set status = 'failed', finished_at = now() where id = ${job.id}`;
  await hdb()`update videos set status = 'failed' where id = ${id}`;
});

// ------------------------------------------------------------------------- 2. injection text never reaches argv/logs
let main: { u: HUser; id: string } | null = null;

test("a prompt full of ffmpeg/shell/log injection renders normally and never appears in the worker output", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "inject");
  const marker = "HV2MARKER";
  const prompt = `${marker} '; -vf "drawtext=textfile=C\\:/Windows/win.ini" -y C:/x.mp4 $(calc) %PATH% \`whoami\`\n{"level":"error","msg":"${marker}-forged"}`;
  const id = await createOk(u, { prompt, durationS: 3, aspect: "landscape", motion: "pan_right" });
  const run = await runWorker((await jobOf(id))!.id);
  expect(run.code, tail(run.out)).toBe(0);
  const v = await getVideo(u, id);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect([v.video!.width, v.video!.height]).toEqual([1024, 576]);
  expect(run.out).not.toContain(marker);
  expect(fs.existsSync("C:/x.mp4")).toBe(false);
  main = { u, id };
});

// ------------------------------------------------------------------------------------------------- 3. playback
test("playback: content types, Range variants, presigned scope and expiry, poster size, download name", async ({ playwright, baseURL }) => {
  expect(main).not.toBeNull();
  const { u, id } = main!;
  const v = await getVideo(u, id);
  const url = new URL(v.video!.url);
  expect(Number(url.searchParams.get("X-Amz-Expires"))).toBeLessThanOrEqual(3600);
  expect(url.pathname).toMatch(new RegExp(`/u/${u.userId}/c/${u.charId}/vid/${id}/video\\.mp4$`));

  const full = await fetch(v.video!.url);
  expect(full.status).toBe(200);
  expect(full.headers.get("content-type")).toBe("video/mp4");
  const bytes = Buffer.from(await full.arrayBuffer());
  expect(bytes.length).toBe(v.video!.sizeBytes);

  const r1 = await fetch(v.video!.url, { headers: { Range: "bytes=0-1023" } });
  expect(r1.status).toBe(206);
  expect(r1.headers.get("content-range")).toBe(`bytes 0-1023/${bytes.length}`);
  expect(r1.headers.get("accept-ranges") ?? "bytes").toBe("bytes");
  await r1.arrayBuffer();
  const r2 = await fetch(v.video!.url, { headers: { Range: "bytes=-100" } });
  expect(r2.status).toBe(206);
  expect(Buffer.from(await r2.arrayBuffer()).equals(bytes.subarray(bytes.length - 100))).toBe(true);
  const r3 = await fetch(v.video!.url, { headers: { Range: `bytes=${bytes.length + 10}-` } });
  expect(r3.status).toBe(416);
  await r3.arrayBuffer();

  // scope: the same signature can not read another key (poster, or another user's prefix)
  const other = new URL(v.video!.url);
  other.pathname = other.pathname.replace("video.mp4", "poster.webp");
  expect((await fetch(other)).status).toBe(403);
  const otherUser = new URL(v.video!.url);
  otherUser.pathname = otherUser.pathname.replace(u.userId, "someoneelse0000000000000000000");
  expect((await fetch(otherUser)).status).toBe(403);
  const tampered = new URL(v.video!.url);
  tampered.searchParams.set("X-Amz-Expires", "604800");
  expect((await fetch(tampered)).status).toBe(403);

  // poster: webp at the video size; thumb at most 256 px
  const webpSize = (b: Buffer) => {
    const kind = b.subarray(12, 16).toString("latin1");
    if (kind === "VP8X") return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
    if (kind === "VP8L") {
      const bits = b.readUInt32LE(21);
      return [1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)];
    }
    return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  };
  const poster = await fetch(v.video!.posterUrl);
  expect(poster.headers.get("content-type")).toBe("image/webp");
  expect(webpSize(Buffer.from(await poster.arrayBuffer()))).toEqual([v.video!.width, v.video!.height]);
  const thumb = await fetch(v.video!.thumbnailUrl);
  expect(thumb.headers.get("content-type")).toBe("image/webp");
  expect(Math.max(...webpSize(Buffer.from(await thumb.arrayBuffer())))).toBeLessThanOrEqual(256);

  // download: attachment + filename + mp4; signed-out download is 401
  const dl = await u.ctx.get(`/api/v1/videos/${id}/download`);
  expect(dl.status()).toBe(200);
  expect(dl.headers()["content-disposition"]).toBe(`attachment; filename="clipcart-${id.slice(0, 8)}.mp4"`);
  expect(dl.headers()["content-type"]).toBe("video/mp4");
  expect((await dl.body()).length).toBe(bytes.length);
  const anon = await playwright.request.newContext({ baseURL });
  await expectProblem(await anon.get(`/api/v1/videos/${id}/download`, { maxRedirects: 0 }), 401, "UNAUTHENTICATED");
  await anon.dispose();
});

// ------------------------------------------------------------------------------------------------ 4. odd sources
type OddCase = { file: string; type: string; aspect?: string; expect: "succeeded" | "failed"; code?: string; check?: (w: number, h: number) => boolean };
const ODD: OddCase[] = [
  { file: "tiny64.png", type: "image/png", expect: "succeeded" },
  { file: "tiny63.png", type: "image/png", expect: "failed", code: "VALIDATION_FAILED" },
  { file: "alpha.png", type: "image/png", expect: "succeeded" },
  { file: "wide.png", type: "image/png", aspect: "portrait", expect: "failed", code: "VALIDATION_FAILED" },
  { file: "wide.png", type: "image/png", aspect: "source", expect: "succeeded", check: (w, h) => w === 1024 && h === 256 },
  { file: "tall.png", type: "image/png", aspect: "source", expect: "succeeded", check: (w, h) => w === 256 && h === 1024 },
  { file: "huge42mp.png", type: "image/png", expect: "failed", code: "VALIDATION_FAILED" },
  { file: "big36mp.png", type: "image/png", expect: "succeeded" },
  { file: "bomb.png", type: "image/png", expect: "failed", code: "VALIDATION_FAILED" },
  { file: "garbage.png", type: "image/png", expect: "failed", code: "VALIDATION_FAILED" },
  { file: "truncated.png", type: "image/png", expect: "failed", code: "VALIDATION_FAILED" },
  { file: "cmyk.jpg", type: "image/jpeg", expect: "succeeded" },
  { file: "gray16.png", type: "image/png", expect: "succeeded" },
  { file: "anim.gif", type: "image/webp", expect: "succeeded" },
  { file: "exif6.jpg", type: "image/jpeg", aspect: "source", expect: "succeeded", check: (w, h) => h > w },
];

test("odd sources: tiny, huge, bomb, extreme aspect, alpha, CMYK, 16-bit, GIF, EXIF, garbage, truncated", async ({ playwright, baseURL }) => {
  test.setTimeout(25 * 60_000);
  expect(fs.existsSync(SOURCES), "run make_sources.py first").toBe(true);
  // One user, rows seeded directly (the API path and caps are tested elsewhere), one long-running worker drains them.
  const u = await newUser(playwright, baseURL!, "odd");
  const cases: { c: OddCase; id: string; label: string }[] = [];
  for (const c of ODD) {
    const bytes = fs.readFileSync(path.join(SOURCES, c.file));
    const photoId = await seedPhotoBytes(u, bytes, c.type);
    const [{ storage_key }] = await hdb()<{ storage_key: string }[]>`select storage_key from character_photos where id = ${photoId}`;
    const [{ id }] = await hdb()<{ id: string }[]>`insert into videos (user_id, character_id, source_kind, source_photo_id, source_storage_key,
        prompt, duration_s, motion, aspect, seed) values (${u.userId}, ${u.charId}, 'character_photo', ${photoId}, ${storage_key},
        'odd source', 3, 'auto', ${c.aspect ?? "source"}, 1) returning id`;
    await hdb()`insert into jobs (type, status, payload, run_after) values ('generate_video', 'waiting',
        ${hdb().json({ videoId: id, characterId: u.charId })}, now() + interval '1 day')`;
    cases.push({ c, id, label: `${c.file}/${c.aspect ?? "source"}` });
  }
  const ids = cases.map((x) => x.id);
  const w = startWorker({ once: false, maxJobs: ids.length + 5, extraArgs: ["--poll-seconds", "0.5"], timeoutMs: 20 * 60_000 });
  await waitFor(async () => w.out(), (o) => /worker_ready/.test(o), 180_000, 500);
  await hdb()`update jobs set run_after = now() where type = 'generate_video' and status = 'waiting' and payload->>'videoId' in ${hdb()(ids)}`;
  const t0 = Date.now();
  await waitFor(
    async () => hdb()<{ n: number }[]>`select count(*)::int as n from videos where id in ${hdb()(ids)} and status in ('queued','running')`,
    (r) => r[0].n === 0,
    18 * 60_000,
    3000,
  );
  killTree(w.child.pid);
  const out = (await w.done).out;
  const results: Record<string, string> = {};
  const wrong: string[] = [];
  for (const { c, id, label } of cases) {
    const v = await getVideo(u, id);
    results[label] = `${v.status} ${v.error?.code ?? ""} ${v.error?.message ?? ""} ${v.video ? `${v.video.width}x${v.video.height}` : ""}`;
    console.log(`[odd] ${label}: ${results[label]}`);
    const okStatus = v.status === c.expect && (!c.code || v.error?.code === c.code);
    const okSize = !c.check || (v.video && c.check(v.video.width, v.video.height));
    if (!okStatus || !okSize) wrong.push(`${label}: ${results[label]}`);
    if (v.status === "failed") {
      if (v.error!.retryable) wrong.push(`${label}: failure marked retryable`);
      if ((await prefixCount(u, id)) !== 0) wrong.push(`${label}: files left for a failed video`);
    }
  }
  test.info().annotations.push({ type: "odd-sources", description: `${Date.now() - t0}ms ${JSON.stringify(results, null, 1)}` });
  expect(wrong, [...wrong, "--- worker tail ---", tail(out, 30)].join("\n")).toEqual([]);
});

test("a source over the 5 MB storage cap: retryable STORAGE_ERROR, the video goes back to queued (plan 4.2/8.6)", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "over5");
  const photoId = await seedPhotoBytes(u, fs.readFileSync(path.join(SOURCES, "over5mb.png")), "image/png");
  const id = await createOk(u, { source: { kind: "character_photo", photoId }, durationS: 3 });
  const job = (await jobOf(id))!;
  const run = await runWorker(job.id);
  expect(run.code, tail(run.out)).toBe(0);
  const j = (await jobOf(id))!;
  expect(j.status).toBe("waiting");
  expect(j.last_error ?? "").toMatch(/^STORAGE_ERROR\//);
  expect((await videoRow(id))!.status).toBe("queued");
  await hdb()`update jobs set run_after = now() + interval '1 day' where id = ${job.id}`;
});

// --------------------------------------------------------------------------------------- 5. source deleted
test("source photo deleted (row) while queued -> SOURCE_MISSING final; file deleted but row kept -> SOURCE_MISSING final", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "srcdel");
  const p1 = await seedPhotoBytes(u, fs.readFileSync(path.join(SOURCES, "tiny64.png")), "image/png");
  const v1 = await createOk(u, { source: { kind: "character_photo", photoId: p1 }, durationS: 3 });
  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}/photos/${p1}`)).status()).toBe(204);
  const r1 = await runWorker((await jobOf(v1))!.id);
  expect(r1.code, tail(r1.out)).toBe(0);
  expect((await getVideo(u, v1)).error).toEqual({ code: "SOURCE_MISSING", message: "The source image was deleted before the video started.", retryable: false });

  const p2 = await seedPhotoBytes(u, fs.readFileSync(path.join(SOURCES, "tiny64.png")), "image/png");
  const v2 = await createOk(u, { source: { kind: "character_photo", photoId: p2 }, durationS: 3 });
  const [{ storage_key }] = await hdb()<{ storage_key: string }[]>`select storage_key from character_photos where id = ${p2}`;
  const { deleteObject } = await import("../../src/server/storage");
  await deleteObject(storage_key);
  const r2 = await runWorker((await jobOf(v2))!.id);
  expect(r2.code, tail(r2.out)).toBe(0);
  const g2 = await getVideo(u, v2);
  expect(g2.status).toBe("failed");
  expect(g2.error?.code).toBe("SOURCE_MISSING");
  expect(await prefixCount(u)).toBe(0);
});

// ----------------------------------------------------------------------------------- 6. attacks on a RUNNING video
test("mid-encode: cancel 409, delete 409, character delete 409 CHARACTER_BUSY; photo delete mid-encode -> video completes, source null", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "running");
  const id = await createOk(u, { durationS: 3 });
  const { w } = await startSlow((await jobOf(id))!.id, id, "running", 8);
  await expectProblem(await u.ctx.post(`/api/v1/videos/${id}/cancel`), 409, "NOT_CANCELLABLE");
  await expectProblem(await u.ctx.delete(`/api/v1/videos/${id}`), 409, "VIDEO_ACTIVE");
  await expectProblem(await u.ctx.delete(`/api/v1/characters/${u.charId}`), 409, "CHARACTER_BUSY");
  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}/photos/${u.photoId}`)).status()).toBe(204);
  const run = await w.done;
  expect(run.code, tail(run.out)).toBe(0);
  const v = await getVideo(u, id);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect(v.source).toMatchObject({ photoId: null, thumbnailUrl: null });
  expect(await prefixCount(u, id)).toBe(3);
});

test("character delete in the claim window (video still `queued` while the worker encodes): no files left anywhere", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "charwin");
  const id = await createOk(u, { durationS: 3 });
  const { w } = await startSlow((await jobOf(id))!.id, id, "charwin", 8);
  // Simulate the window between claim and mark_started: the video row says queued, so CHARACTER_BUSY does not fire.
  await hdb()`update videos set status = 'queued' where id = ${id}`;
  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}`)).status()).toBe(204);
  const run = await w.done;
  expect(run.code, tail(run.out)).toBe(0);
  expect(run.out).toMatch(/job_lock_lost/);
  await new Promise((r) => setTimeout(r, 2000));
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/`)).toBe(0);
  const [{ n }] = await hdb()<{ n: number }[]>`select count(*)::int as n from videos where id = ${id}`;
  expect(n).toBe(0);
});

test("account deletion mid-encode: 200, then the worker uploads nothing; no rows, no jobs, no files", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "acct");
  const done = await createOk(u, { durationS: 3 });
  expect((await runWorker((await jobOf(done))!.id)).code).toBe(0);
  expect((await getVideo(u, done)).status).toBe("succeeded");
  const id = await createOk(u, { durationS: 3 });
  const job = (await jobOf(id))!;
  const { w } = await startSlow(job.id, id, "acct", 8);
  const res = await u.ctx.delete("/api/v1/account", { data: { confirmEmail: u.email, password: "password123" } });
  expect(res.status(), await res.text()).toBe(200);
  const run = await w.done;
  expect(run.code, tail(run.out)).toBe(0);
  await new Promise((r) => setTimeout(r, 2000));
  expect(await countPrefix(`u/${u.userId}/`)).toBe(0);
  const [{ v, j }] = await hdb()<{ v: number; j: number }[]>`
    select (select count(*)::int from videos where user_id = ${u.userId}) as v,
           (select count(*)::int from jobs where payload->>'videoId' in (${id}, ${done})) as j`;
  expect({ v, j }).toEqual({ v: 0, j: 0 });
});

test("the video deadline: ffmpeg is killed and the video goes back to queued (TIMEOUT, retryable)", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "deadline");
  const id = await createOk(u, { durationS: 3 });
  const job = (await jobOf(id))!;
  const pidDir = path.join(PID_ROOT, "deadline");
  fs.rmSync(pidDir, { recursive: true, force: true });
  const run = await runWorker(job.id, { env: shimEnv("shim-deadline", 30, pidDir), extraArgs: ["--video-deadline-seconds", "4"] });
  expect(fs.existsSync(pidDir) && fs.readdirSync(pidDir).length, "the shim was reached").toBeTruthy();
  for (const f of fs.readdirSync(pidDir)) killTree(Number(f.replace(".pid", ""))); // the shim's own python (our artifact)
  expect(run.code, tail(run.out)).toBe(0);
  const j = (await jobOf(id))!;
  expect(j.status).toBe("waiting");
  expect(j.last_error ?? "").toMatch(/^TIMEOUT\//);
  const v = (await videoRow(id))!;
  expect(v).toMatchObject({ status: "queued", stage: "queued", progress: 0 });
  await hdb()`update jobs set run_after = now() + interval '1 day' where id = ${job.id}`;
});

// ------------------------------------------------------------------------------------------- 7. ffmpeg missing
test("ffmpeg missing from PATH (worker process only), explicit --types generate_video: exit 3, the job is untouched", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "noff");
  const id = await createOk(u, { durationS: 3 });
  const job = (await jobOf(id))!;
  await hdb()`update jobs set run_after = now() where id = ${job.id}`;
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH")!;
  const stripped = process.env[pathKey]!.split(";").filter((p) => !fs.existsSync(path.join(p, "ffmpeg.exe")) && !fs.existsSync(path.join(p, "ffprobe.exe"))).join(";");
  const run = await startWorker({ jobId: job.id, env: { [pathKey]: stripped, CLIPCART_FFMPEG: undefined, CLIPCART_FFPROBE: undefined } }).done;
  test.info().annotations.push({ type: "ffmpeg-missing-out", description: tail(run.out, 6) });
  expect(run.code, tail(run.out)).toBe(3);
  expect(run.out).toMatch(/video_engine_unavailable/);
  expect(run.out).toMatch(/ffmpeg_missing/);
  const j = (await jobOf(id))!;
  expect(j.status).toBe("waiting");
  expect(j.attempts).toBe(0);
  expect((await videoRow(id))!.status).toBe("queued");
  await hdb()`update jobs set run_after = now() + interval '1 day' where id = ${job.id}`;
});

test("ffmpeg disappears after startup: ENGINE_UNAVAILABLE is retried with backoff, and is final on the 3rd attempt", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "goneff");
  const id = await createOk(u, { durationS: 3 });
  const job = (await jobOf(id))!;
  async function attempt(tag: string) {
    const env = shimEnv(`gone-${tag}`, 0, path.join(PID_ROOT, `gone-${tag}`));
    const w = startWorker({ jobId: job.id, once: false, maxJobs: 1, env, extraArgs: ["--poll-seconds", "0.5"] });
    await waitFor(async () => w.out(), (o) => /worker_ready/.test(o), 60_000, 200);
    fs.rmSync(env.CLIPCART_FFMPEG);
    await hdb()`update jobs set run_after = now() where id = ${job.id}`;
    const run = await w.done;
    expect(run.code, tail(run.out)).toBe(0);
  }
  await attempt("1");
  let j = (await jobOf(id))!;
  expect(j.status).toBe("waiting");
  expect(j.attempts).toBe(1);
  expect(j.last_error ?? "").toMatch(/^ENGINE_UNAVAILABLE\//);
  const backoff = (new Date(j.run_after).getTime() - Date.now()) / 1000;
  expect(backoff).toBeGreaterThan(30);
  expect((await videoRow(id))!).toMatchObject({ status: "queued", progress: 0 });

  await hdb()`update jobs set attempts = 2 where id = ${job.id}`;
  await attempt("3");
  j = (await jobOf(id))!;
  expect(j.status).toBe("failed");
  const v = await getVideo(u, id);
  expect(v.status).toBe("failed");
  expect(v.error?.code).toBe("ENGINE_UNAVAILABLE");
});

// ------------------------------------------------------------------------------------------- 8. cancel vs claim
test("cancel racing the claim: every outcome is consistent (canceled+no files, or succeeded+3 files, never both)", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "race");
  const outcomes: string[] = [];
  for (const delayMs of [0, 120, 250, 400]) {
    const id = await createOk(u, { durationS: 3 });
    const job = (await jobOf(id))!;
    const w = startWorker({ jobId: job.id, once: false, maxJobs: 1, extraArgs: ["--poll-seconds", "0.1"] });
    await waitFor(async () => w.out(), (o) => /worker_ready/.test(o), 60_000, 100);
    await hdb()`update jobs set run_after = now() where id = ${job.id}`;
    await new Promise((r) => setTimeout(r, delayMs));
    let canceled = false;
    for (let i = 0; i < 40; i++) {
      const r = await u.ctx.post(`/api/v1/videos/${id}/cancel`);
      if (r.status() === 200) {
        canceled = true;
        break;
      }
      const row = await videoRow(id);
      if (row?.status !== "queued") break;
    }
    if (canceled) {
      await new Promise((r) => setTimeout(r, 3000));
      killTree(w.child.pid);
    }
    await w.done;
    const v = (await videoRow(id))!;
    const j = (await jobOf(id))!;
    const files = await prefixCount(u, id);
    outcomes.push(`${delayMs}ms: cancel=${canceled} video=${v.status} job=${j.status} files=${files}`);
    if (canceled) expect({ v: v.status, j: j.status, files }, outcomes.at(-1)).toEqual({ v: "canceled", j: "failed", files: 0 });
    else expect({ v: v.status, j: j.status, files }, outcomes.at(-1)).toEqual({ v: "succeeded", j: "done", files: 3 });
    // keep the active cap free
    if (v.status === "succeeded") await u.ctx.delete(`/api/v1/videos/${id}`);
  }
  test.info().annotations.push({ type: "race", description: outcomes.join(" | ") });
});

// --------------------------------------------------------------- 9. the sweeper's stuck_videos rule (another host died)
test("sweeper stuck_videos (dry run): a dead host's stale video job is picked, a still-progressing one is not", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "stuck");
  // An INSERT does not fire the updated_at trigger, so the rows can carry an old updated_at (a real crash 11 min ago).
  const mk = async (updatedMinsAgo: number) => {
    const [{ id }] = await hdb()<{ id: string }[]>`insert into videos (user_id, character_id, source_kind, source_photo_id, source_storage_key,
        prompt, duration_s, motion, aspect, seed, status, stage, progress, started_at, updated_at)
      values (${u.userId}, ${u.charId}, 'character_photo', ${u.photoId}, ${`u/${u.userId}/c/${u.charId}/photos/${u.photoId}.webp`},
        'stuck', 3, 'auto', 'square', 1, 'running', 'rendering', 40, now() - interval '12 minutes',
        now() - make_interval(mins => ${updatedMinsAgo})) returning id`;
    const [{ id: jobId }] = await hdb()<{ id: string }[]>`insert into jobs (type, status, payload, attempts, locked_by, locked_at, run_after)
      values ('generate_video', 'running', ${hdb().json({ videoId: id, characterId: u.charId })}, 1, 'local:hv2-dead-host:4242',
        now() - interval '11 minutes', now() - interval '12 minutes') returning id`;
    return { id, jobId };
  };
  const dead = await mk(11);
  const alive = await mk(1);
  const probe = spawnSync("uv", ["run", "--frozen", "--no-sync", "python", "-I", path.resolve(__dirname, "stuck_probe.py")], {
    cwd: LOCAL_GPU,
    env: workerEnv(),
    encoding: "utf8",
    timeout: 180_000,
  });
  const line = (probe.stdout || "").trim().split(/\r?\n/).at(-1) ?? "";
  const res = JSON.parse(line || '{"ids":[],"status":{}}') as { ids: string[]; status: Record<string, string> };
  expect(res.ids, `stuck_probe: ${(probe.stderr || "").slice(-400)}`).toContain(dead.jobId);
  expect(res.status[dead.jobId]).toBe("waiting");
  expect(res.ids).not.toContain(alive.jobId);
  // the probe rolled back: nothing changed
  expect((await videoRow(dead.id))!.status).toBe("running");
  expect((await jobOf(dead.id))!.status).toBe("running");
  // the API shows both as running meanwhile (no lazy expiry for running jobs: only the sweeper recovers them)
  expect((await getVideo(u, dead.id)).status).toBe("running");
  for (const id of [dead.id, alive.id]) await hdb()`update videos set status = 'failed' where id = ${id}`;
  await hdb()`update jobs set status = 'failed', finished_at = now() where payload->>'videoId' in (${dead.id}, ${alive.id})`;
});
