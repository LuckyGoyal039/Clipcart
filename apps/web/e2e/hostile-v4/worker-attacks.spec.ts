/**
 * Hostile V4 worker round: the REAL placeholder worker (tones + audiopulse, CPU, idle priority) under attack.
 * Sync and length of the output, playback headers, source deleted, worker killed and restarted, account deleted
 * mid-job, V2-only / animate-only workers, wrong-kind rows, scripts and voices that bypass the API, engines
 * missing, schema_too_old. Never SAPI, never Modal (CLIPCART_REAL_MODELS=0).
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { deleteObject, countPrefix } from "../../src/server/storage";
import { parkJob, seedImage, vdb } from "../support/videos";
import {
  HV4_EMAIL_LIKE, cleanupHv4Users, createTalk, jobFor, killTree, newHv4User, runHv4Worker, startHv4Worker, videoRow, waitFor, waitTalk, type TalkVideo,
} from "./support";

test.afterAll(cleanupHv4Users);


const FFPROBE = "ffprobe";
type Probe = { streams: { codec_type: string; codec_name: string; sample_rate?: string; channels?: number; duration?: string; start_time?: string; nb_frames?: string; r_frame_rate?: string }[]; format: { duration: string } };
function probe(file: string): Probe {
  const out = execFileSync(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type,codec_name,sample_rate,channels,duration,start_time,nb_frames,r_frame_rate:format=duration", "-of", "json", file]);
  return JSON.parse(out.toString("utf8"));
}
function volume(file: string): number {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
  const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(String(r.stderr));
  return m ? Number(m[1]) : -999;
}

const LONG = "hello 12 ".repeat(55).trim(); // ~57 s of tones speech, 494 code points

test("happy path: sync, durations, faststart, playback headers (Range 206), download disposition, logs never hold the script", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "happy");
  const sentinel = `Sentinel words zqxjv hello there friends`;
  const res = await createTalk(u, { script: sentinel, aspect: "landscape", voice: "en_us_male" });
  expect(res.status(), await res.text()).toBe(202);
  const id = (await res.json()).id as string;
  const run = await runHv4Worker((await jobFor(id)).id);
  expect(run.code, run.tail).toBe(0);
  expect(run.out).not.toContain("zqxjv");
  const v = await waitTalk(u, id, ["succeeded", "failed"]);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect(v.talking).toMatchObject({ voice: "en_us_male", ttsEngine: "tones@1" });
  expect(v.engine).toBe("audiopulse@1");
  const audioMs = v.talking!.audioDurationMs!;
  expect(v.durationS).toBe(Math.max(1, Math.ceil(audioMs / 1000)));
  expect(v.video!.fps).toBe(25);
  expect(v.video!.width).toBeGreaterThan(v.video!.height);
  expect(v.video!.width % 16).toBe(0);
  expect(v.video!.height % 16).toBe(0);
  const frames = Math.ceil((audioMs * 25) / 1000);
  expect(Math.abs(v.video!.durationMs - (frames * 1000) / 25)).toBeLessThanOrEqual(1);

  // Playback: presigned GET with Range.
  const head = await fetch(v.video!.url, { headers: { Range: "bytes=0-99" } });
  expect(head.status).toBe(206);
  expect(head.headers.get("content-type")).toBe("video/mp4");
  expect(head.headers.get("content-range")).toMatch(/^bytes 0-99\/\d+$/);
  expect((await head.arrayBuffer()).byteLength).toBe(100);
  const tail = await fetch(v.video!.url, { headers: { Range: "bytes=-64" } });
  expect(tail.status).toBe(206);
  expect((await tail.arrayBuffer()).byteLength).toBe(64);
  const dl = await u.ctx.get(`/api/v1/videos/${id}/download`, { maxRedirects: 0 });
  expect(dl.status()).toBe(302);
  const loc = dl.headers()["location"];
  const disp = decodeURIComponent(new URL(loc).searchParams.get("response-content-disposition") ?? "");
  expect(disp).toMatch(/attachment/);
  expect(disp).toContain(`clipcart-${id.slice(0, 8)}.mp4`);
  const poster = await fetch(v.video!.posterUrl);
  expect(poster.headers.get("content-type")).toBe("image/webp");

  // Sync and length of the mp4.
  const mp4 = Buffer.from(await (await fetch(v.video!.url)).arrayBuffer());
  expect(mp4.length).toBe(v.video!.sizeBytes);
  const moov = mp4.indexOf("moov"), mdat = mp4.indexOf("mdat");
  expect(moov).toBeGreaterThan(0);
  expect(moov).toBeLessThan(mdat);
  const tmp = path.join(os.tmpdir(), `hv4-${id}.mp4`);
  fs.writeFileSync(tmp, mp4);
  try {
    const p = probe(tmp);
    const vs = p.streams.find((s) => s.codec_type === "video")!;
    const as = p.streams.find((s) => s.codec_type === "audio")!;
    expect(vs.codec_name).toBe("h264");
    expect(as).toMatchObject({ codec_name: "aac", sample_rate: "48000", channels: 1 });
    expect(Number(vs.nb_frames)).toBe(frames);
    const vd = Number(vs.duration), ad = Number(as.duration), fd = Number(p.format.duration);
    expect(Math.abs(vd - ad), `video ${vd} audio ${ad}`).toBeLessThanOrEqual(0.1);
    expect(Math.abs(fd - vd)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(ad * 1000 - audioMs)).toBeLessThanOrEqual(100);
    expect(Math.abs(Number(vs.start_time ?? 0) - Number(as.start_time ?? 0)), "stream start offset").toBeLessThanOrEqual(0.05);
    expect(volume(tmp)).toBeGreaterThan(-45);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${id}/`)).toBe(3);
});

test("'9 ' x 600 (1200 code points, over 180 s) -> final SCRIPT_TOO_LONG on attempt 1, nothing stored", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "long9");
  const res = await createTalk(u, { script: "9 ".repeat(600) });
  expect(res.status()).toBe(202);
  const id = (await res.json()).id as string;
  const run = await runHv4Worker((await jobFor(id)).id);
  expect(run.code, run.tail).toBe(0);
  const v = await waitTalk(u, id, ["failed", "succeeded"]);
  expect(v.status).toBe("failed");
  expect(v.error).toMatchObject({ code: "SCRIPT_TOO_LONG", retryable: false });
  const j = await jobFor(id);
  expect(j).toMatchObject({ status: "failed", attempts: 1 });
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${id}/`)).toBe(0);
});

test("scripts the API accepts but no voice can say ('½ ¼', lone combining marks) fail NO_SPEECH cleanly", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "nosp");
  const res = await createTalk(u, { script: "½ ¼ ¾" });
  expect(res.status(), "API accepts vulgar fractions (category No, Latin-1)").toBe(202);
  const id = (await res.json()).id as string;
  const run = await runHv4Worker((await jobFor(id)).id);
  expect(run.code, run.tail).toBe(0);
  const v = await waitTalk(u, id, ["failed", "succeeded"]);
  expect(v.status).toBe("failed");
  expect(v.error?.code).toBe("NO_SPEECH");
  expect((await jobFor(id)).attempts).toBe(1);
});

test("markup scripts are spoken as text: <silence msec=3600000/> stays short", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "markup");
  const res = await createTalk(u, { script: '<silence msec="3600000"/><volume level="0">Hello there</volume> [[x]]' });
  const id = (await res.json()).id as string;
  const run = await runHv4Worker((await jobFor(id)).id);
  expect(run.code, run.tail).toBe(0);
  const v = await waitTalk(u, id, ["failed", "succeeded"]);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect(v.talking!.audioDurationMs!).toBeLessThan(10_000);
});

test("bypassing the API: a DB voice outside the catalogue -> VOICE_UNAVAILABLE; a Hindi/control script -> final VALIDATION; no retries", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "bypass");
  const r1 = await createTalk(u);
  const id1 = (await r1.json()).id as string;
  await vdb()`update videos set voice = 'en_gb_female' where id = ${id1}`;
  const run1 = await runHv4Worker((await jobFor(id1)).id);
  expect(run1.code, run1.tail).toBe(0);
  const v1 = await waitTalk(u, id1, ["failed", "succeeded"]);
  expect(v1.status).toBe("failed");
  expect(v1.error?.code).toBe("VOICE_UNAVAILABLE");
  expect(v1.error?.retryable).toBe(false);

  const r2 = await createTalk(u);
  const id2 = (await r2.json()).id as string;
  await vdb()`update videos set prompt = ${"नमस्ते \u0007 hi"} where id = ${id2}`;
  const run2 = await runHv4Worker((await jobFor(id2)).id);
  expect(run2.code, run2.tail).toBe(0);
  const v2 = await waitTalk(u, id2, ["failed", "succeeded"]);
  expect(v2.status).toBe("failed");
  expect(v2.error?.retryable).toBe(false);
  expect((await jobFor(id2)).attempts).toBe(1);
  expect(run2.out).not.toContain("नमस्ते");
});

test("wrong kind: a talking row on a generate_video job and an animate row on a generate_talking job are failed, never rendered", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "kind");
  // A talking row whose job is generate_video (forged).
  const r1 = await createTalk(u);
  const id1 = (await r1.json()).id as string;
  const j1 = await jobFor(id1);
  await vdb()`update jobs set type = 'generate_video' where id = ${j1.id}`;
  const run1 = await runHv4Worker(j1.id, { types: "generate_video" });
  expect(run1.code, run1.tail).toBe(0);
  const v1 = await waitTalk(u, id1, ["failed", "succeeded"]);
  expect(v1.status).toBe("failed");
  expect(v1.error?.retryable).toBe(false);
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${id1}/`)).toBe(0);
  // An animate row whose job is generate_talking (forged).
  const a = await u.ctx.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId: u.photoId }, prompt: "slow push in" } });
  expect(a.status()).toBe(202);
  const id2 = (await a.json()).id as string;
  await parkJob(id2);
  const j2 = await jobFor(id2);
  await vdb()`update jobs set type = 'generate_talking' where id = ${j2.id}`;
  const run2 = await runHv4Worker(j2.id);
  expect(run2.code, run2.tail).toBe(0);
  const v2 = await waitTalk(u, id2, ["failed", "succeeded"]);
  expect(v2.status).toBe("failed");
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${id2}/`)).toBe(0);
});

test("type isolation: a V4 animate-only worker and the V2 checkout's worker never claim a talking job; V2 rejects --types generate_talking", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "iso");
  const r = await createTalk(u);
  const id = (await r.json()).id as string;
  const j = await jobFor(id);
  await vdb()`update jobs set run_after = now() where id = ${j.id}`;
  // V4 worker with --types generate_video.
  const v4 = await startHv4Worker({ types: "generate_video", jobId: j.id }).done;
  expect(v4.code, v4.out.slice(-1500)).toBe(0);
  expect((await jobFor(id)).status).toBe("waiting");
  // The V2 checkout (venv-gpu-v2 -> C:\Users\goyal\dev\clipcart-v2).
  const v2exe = path.join(process.env.LOCALAPPDATA!, "clipcart", "venv-gpu-v2", "Scripts", "clipcart-local-worker.exe");
  test.skip(!fs.existsSync(v2exe), "no V2 venv");
  const runV2 = (types: string) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const env = { ...process.env, CLIPCART_REAL_MODELS: "0", PYTHONIOENCODING: "utf-8" };
      const c = spawn(v2exe, ["--types", types, "--once", "--no-wait-tables", "--job-id", j.id, "--user-email-like", HV4_EMAIL_LIKE], {
        cwd: path.resolve(__dirname, "../../../../ai_worker/local_gpu"), env, windowsHide: true,
      });
      let out = "";
      c.stdout.on("data", (d: Buffer) => (out += String(d)));
      c.stderr.on("data", (d: Buffer) => (out += String(d)));
      const t = setTimeout(() => killTree(c), 120_000);
      c.on("close", (code: number | null) => {
        clearTimeout(t);
        resolve({ code, out });
      });
    });
  const a = await runV2("generate_video");
  expect(a.code, a.out.slice(-1500)).toBe(0);
  expect((await jobFor(id)).status).toBe("waiting");
  expect((await videoRow(id))!.status).toBe("queued");
  const b = await runV2("generate_talking");
  expect(b.code, b.out.slice(-800)).not.toBe(0);
  expect((await jobFor(id)).status).toBe("waiting");
  await parkJob(id);
  expect((await u.ctx.post(`/api/v1/videos/${id}/cancel`)).status()).toBe(200);
});

test("engines missing: unknown TTS, Modal engines without opt-in, ffmpeg missing -> exit 3, job stays waiting, video queued", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "miss");
  const r = await createTalk(u);
  const id = (await r.json()).id as string;
  const j = await jobFor(id);
  const pathNoFfmpeg = (process.env.PATH ?? "").split(";").filter((p) => !/ffmpeg/i.test(p)).join(";");
  const cases: [string, Record<string, string | undefined>, RegExp][] = [
    ["tts nope", { CLIPCART_TTS_ENGINE: "nope" }, /talking_engine_unavailable/],
    ["kokoro_modal no opt-in", { CLIPCART_TTS_ENGINE: "kokoro_modal" }, /real_models_disabled/],
    ["ditto_modal no opt-in", { CLIPCART_TALKING_ENGINE: "ditto_modal" }, /real_models_disabled/],
    ["talking nope", { CLIPCART_TALKING_ENGINE: "nope" }, /talking_engine_unavailable/],
    ["ffmpeg path wrong", { CLIPCART_FFMPEG: "C:\\nope\\ffmpeg.exe", CLIPCART_FFPROBE: "C:\\nope\\ffprobe.exe" }, /ffmpeg_missing/],
    ["ffmpeg not on PATH", { PATH: pathNoFfmpeg, Path: pathNoFfmpeg, CLIPCART_FFMPEG: undefined, CLIPCART_FFPROBE: undefined }, /ffmpeg_missing/],
  ];
  const fails: string[] = [];
  for (const [name, env, want] of cases) {
    await vdb()`update jobs set run_after = now() where id = ${j.id}`;
    const res = await startHv4Worker({ jobId: j.id, env }).done;
    if (res.code !== 3) fails.push(`${name}: exit ${res.code} ${res.out.slice(-600)}`);
    if (!want.test(res.out)) fails.push(`${name}: log lacks ${want}: ${res.out.slice(-600)}`);
    const jj = await jobFor(id);
    if (jj.status !== "waiting" || jj.attempts !== 0) fails.push(`${name}: job ${jj.status} attempts ${jj.attempts}`);
    if ((await videoRow(id))!.status !== "queued") fails.push(`${name}: video not queued`);
  }
  await parkJob(id);
  expect(fails, fails.join("\n")).toEqual([]);
});

test("ffmpeg fails mid-render (encode shim exits 1 after the startup checks pass) -> retry/fail with no files, never succeeded", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "ffbad");
  const r = await createTalk(u);
  const id = (await r.json()).id as string;
  const j = await jobFor(id);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv4-shim-"));
  const real = execFileSync("where", ["ffmpeg"]).toString().split(/\r?\n/)[0].trim();
  const shim = path.join(dir, "ffmpeg.cmd");
  // Startup probes (-version, -filters, -encoders, -hide_banner) pass through; any real encode fails.
  fs.writeFileSync(shim, `@echo off\r\necho %* | findstr /C:"-filter_complex" >nul && exit /b 1\r\n"${real}" %*\r\n`);
  try {
    const res = await runHv4Worker(j.id, { env: { CLIPCART_FFMPEG: shim } });
    const v = await waitTalk(u, id, ["failed", "succeeded", "queued"]);
    expect(v.status, res.tail).not.toBe("succeeded");
    expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${id}/`)).toBe(0);
    const jj = await jobFor(id);
    expect(["waiting", "failed"]).toContain(jj.status);
    { const d = `exit ${res.code}, video ${v.status} ${JSON.stringify(v.error)}, job ${jj.status}`; test.info().annotations.push({ type: "result", description: d }); console.log("HV4-NOTE result:", d); }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await parkJob(id);
  }
});

test("source deleted before the run: photo row deleted -> SOURCE_MISSING; source object gone -> SOURCE_MISSING; generation deleted -> SOURCE_MISSING", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "srcdel");
  // (a) the source object only.
  const r1 = await createTalk(u);
  const id1 = (await r1.json()).id as string;
  const key = (await videoRow(id1))!.source_storage_key as string;
  // Copy-free: remove the object, keep the row.
  await deleteObject(key);
  const run1 = await runHv4Worker((await jobFor(id1)).id);
  expect(run1.code, run1.tail).toBe(0);
  const v1 = await waitTalk(u, id1, ["failed", "succeeded"]);
  expect(v1.error?.code).toBe("SOURCE_MISSING");
  // (b) a generation image source whose generation is deleted.
  const { generationId, imageId } = await seedImage(u);
  const r2 = await createTalk(u, { source: { kind: "generation_image", imageId } });
  expect(r2.status(), await r2.text()).toBe(202);
  const id2 = (await r2.json()).id as string;
  const del = await u.ctx.delete(`/api/v1/generations/${generationId}`);
  expect([200, 204]).toContain(del.status());
  expect((await videoRow(id2))!.source_image_id).toBeNull();
  const run2 = await runHv4Worker((await jobFor(id2)).id);
  expect(run2.code, run2.tail).toBe(0);
  const v2 = await waitTalk(u, id2, ["failed", "succeeded"]);
  expect(v2.error?.code).toBe("SOURCE_MISSING");
  expect(v2.error?.retryable).toBe(false);
  // The detail and list still render the orphaned row.
  expect((await u.ctx.get("/api/v1/videos")).status()).toBe(200);
});

test("source deleted MID-JOB (photo row removed while rendering): the job ends cleanly, files match the final state", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "srcmid");
  const { imageId, generationId } = await seedImage(u);
  const r = await createTalk(u, { script: LONG, source: { kind: "generation_image", imageId } });
  const id = (await r.json()).id as string;
  const j = await jobFor(id);
  await vdb()`update jobs set run_after = now() where id = ${j.id}`;
  const w = startHv4Worker({ jobId: j.id });
  await waitFor(async () => ((await videoRow(id))!.status === "running" && ["rendering", "loading_model", "speaking"].includes(String((await videoRow(id))!.stage))) || null, 120_000, 100);
  const del = await u.ctx.delete(`/api/v1/generations/${generationId}`);
  expect([200, 204, 409]).toContain(del.status());
  const res = await w.done;
  expect(res.code, res.out.slice(-1500)).toBe(0);
  const v = await waitTalk(u, id, ["failed", "succeeded"]);
  const n = await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${id}/`);
  { const d = `generation delete ${del.status()}, video ${v.status} ${JSON.stringify(v.error)}, objects ${n}`; test.info().annotations.push({ type: "result", description: d }); console.log("HV4-NOTE result:", d); }
  if (v.status === "succeeded") expect(n).toBe(3);
  else expect(n).toBe(0);
});

test("worker killed mid-render, then restarted: video not stuck forever; stuck sweep would pick it; restart after 10 min finishes it", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "kill");
  const r = await createTalk(u, { script: LONG });
  const id = (await r.json()).id as string;
  const j = await jobFor(id);
  await vdb()`update jobs set run_after = now() where id = ${j.id}`;
  const w = startHv4Worker({ jobId: j.id });
  await waitFor(async () => ((await videoRow(id))!.stage === "rendering") || null, 120_000, 100);
  // Find this worker's python processes and any ffmpeg under them, then kill ONLY the python (a crash, not a tree kill).
  const tree = JSON.parse(
    execFileSync("powershell.exe", ["-NoProfile", "-Command", `$all = Get-CimInstance Win32_Process; $ids=@(${w.child.pid}); for($i=0;$i -lt 4;$i++){ $ids += ($all | Where-Object { $ids -contains $_.ParentProcessId }).ProcessId; $ids = $ids | Select-Object -Unique }; $all | Where-Object { $ids -contains $_.ProcessId } | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress`]).toString() || "[]",
  ) as { ProcessId: number; ParentProcessId: number; Name: string }[] | { ProcessId: number; ParentProcessId: number; Name: string };
  const procs = Array.isArray(tree) ? tree : [tree];
  const ffmpegs = procs.filter((p) => /ffmpeg/i.test(p.Name)).map((p) => p.ProcessId);
  const pythons = procs.filter((p) => /python|clipcart-local-worker/i.test(p.Name)).map((p) => p.ProcessId);
  for (const pid of pythons) {
    try { execFileSync("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore" }); } catch { /* gone */ }
  }
  await w.done;
  await new Promise((r2) => setTimeout(r2, 1500));
  const orphanAlive = ffmpegs.filter((pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  });
  { const d = `ffmpeg under worker: ${ffmpegs.join(",") || "none"}; alive after crash: ${orphanAlive.join(",") || "none"}`; test.info().annotations.push({ type: "orphans", description: d }); console.log("HV4-NOTE orphans:", d); }
  for (const pid of orphanAlive) {
    try { execFileSync("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore" }); } catch { /* gone */ }
  }
  const row = await videoRow(id);
  expect(row!.status).toBe("running");
  expect((await jobFor(id)).status).toBe("running");
  // The UI can neither cancel nor delete it now.
  expect((await u.ctx.post(`/api/v1/videos/${id}/cancel`)).status()).toBe(409);
  // Age the lock and progress by 11 minutes: the stuck sweep (rolled-back probe) must select it.
  await vdb()`update jobs set locked_at = now() - interval '11 minutes' where id = ${j.id}`;
  await vdb()`update videos set updated_at = now() - interval '11 minutes' where id = ${id}`;
  const py = path.join(process.env.LOCALAPPDATA!, "clipcart", "venv-v4", "Scripts", "python.exe");
  const probeOut = execFileSync(py, [path.resolve("C:/Users/goyal/AppData/Local/Temp/claude/949a845a777f3f40/a586cb89-3de8-463d-8f36-bf9a92300652/scratchpad/hv4/stuck_probe.py"), j.id], {
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  }).toString();
  const probeRes = JSON.parse(probeOut.trim().split(/\r?\n/).pop()!);
  const [diag] = await vdb()`select j.status, j.locked_by, extract(epoch from now()-j.locked_at)::int lock_age, extract(epoch from now()-v.updated_at)::int vid_age,
      (select count(*)::int from worker_heartbeats h where h.worker_id = j.locked_by) hb
    from jobs j join videos v on v.id::text = j.payload->>'videoId' where j.id = ${j.id}`;
  expect(probeRes.found, probeOut + JSON.stringify(diag)).toBe(true);
  expect(probeRes.status).toBe("waiting");
  // Restart (same host, lock older than 10 min): reset_stale requeues, the same run claims it and finishes.
  const again = await runHv4Worker(j.id, { unpark: false });
  expect(again.code, again.tail).toBe(0);
  const v = await waitTalk(u, id, ["succeeded", "failed"], 60_000);
  expect(v.status, JSON.stringify(v.error) + again.tail).toBe("succeeded");
  expect((await jobFor(id)).attempts).toBe(2);
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${id}/`)).toBe(3);
});

test("two workers race for one talking job: exactly one runs it", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "race");
  const r = await createTalk(u);
  const id = (await r.json()).id as string;
  const j = await jobFor(id);
  await vdb()`update jobs set run_after = now() where id = ${j.id}`;
  const [a, b] = await Promise.all([startHv4Worker({ jobId: j.id }).done, startHv4Worker({ jobId: j.id }).done]);
  expect([a.code, b.code]).toEqual([0, 0]);
  const v = await waitTalk(u, id, ["succeeded", "failed"]);
  expect(v.status).toBe("succeeded");
  expect((await jobFor(id)).attempts).toBe(1);
  const succ = [a.out, b.out].filter((o) => /job_succeeded/.test(o)).length;
  expect(succ).toBe(1);
});

test("account deleted MID-JOB: rows, jobs and every object under u/{id}/ are gone, the worker uploads nothing after", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "acctmid");
  // Also one finished talking video with files.
  const r0 = await createTalk(u);
  const id0 = (await r0.json()).id as string;
  expect((await runHv4Worker((await jobFor(id0)).id)).code).toBe(0);
  expect((await waitTalk(u, id0, ["succeeded", "failed"])).status).toBe("succeeded");
  const r = await createTalk(u, { script: LONG });
  const id = (await r.json()).id as string;
  const j = await jobFor(id);
  await vdb()`update jobs set run_after = now() where id = ${j.id}`;
  const w = startHv4Worker({ jobId: j.id });
  await waitFor(async () => ((await videoRow(id))?.stage === "rendering") || null, 120_000, 100);
  const del = await u.ctx.delete("/api/v1/account", { data: { confirmEmail: u.email, password: "password123" } });
  expect([200, 202, 204], await del.text()).toContain(del.status());
  const res = await w.done;
  { const d = `exit ${res.code}`; test.info().annotations.push({ type: "worker", description: d }); console.log("HV4-NOTE worker:", d); }
  expect(res.out).toMatch(/lost|LostLock|job_lost|skipped|canceled|erased/i);
  await new Promise((r2) => setTimeout(r2, 2000));
  expect(await videoRow(id)).toBeUndefined();
  expect(await videoRow(id0)).toBeUndefined();
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from jobs where payload->>'characterId' = ${u.charId}`;
  expect(n).toBe(0);
  expect(await countPrefix(`u/${u.userId}/`)).toBe(0);
});

test("schema_too_old: a V4 video worker on a schema without the talking columns exits 3 before any claim", async () => {
  const schema = `hv4_old_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const sql = vdb();
  await sql.unsafe(`create schema "${schema}"`);
  try {
    for (const t of ["jobs", "generations", "generation_images", "characters", "character_photos"]) {
      await sql.unsafe(`create table "${schema}"."${t}" (like public."${t}" including defaults)`);
    }
    await sql.unsafe(`create table "${schema}".videos (like public.videos including defaults)`);
    await sql.unsafe(`alter table "${schema}".videos drop column kind, drop column voice, drop column audio_duration_ms, drop column tts_engine`);
    const jid = randomUUID();
    await sql.unsafe(`insert into "${schema}".jobs (id, type, status, payload) values ('${jid}', 'generate_video', 'waiting', '{"videoId":"${randomUUID()}","characterId":"${randomUUID()}"}')`);
    for (const types of ["generate_video", "generate_talking", "generate_video,generate_talking"]) {
      // DIRECT (non-pooler) endpoint: SET search_path on a transaction-mode pooler leaks to other clients' queries.
      const direct = new URL(process.env.DATABASE_URL!);
      direct.hostname = direct.hostname.replace("-pooler", "");
      const res = await startHv4Worker({ types, jobId: null, args: ["--schema", schema], env: { DATABASE_URL: direct.toString() } }).done;
      expect(res.code, `${types}: ${res.out.slice(-800)}`).toBe(3);
      expect(res.out).toContain("schema_too_old");
      const [row] = await sql.unsafe(`select status, attempts from "${schema}".jobs where id = '${jid}'`);
      expect(row).toMatchObject({ status: "waiting", attempts: 0 });
    }
  } finally {
    await sql.unsafe(`drop schema "${schema}" cascade`);
  }
});
