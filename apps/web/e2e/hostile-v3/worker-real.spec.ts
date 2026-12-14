/**
 * Hostile V3 with the REAL placeholder worker (--once --job-id, test run: no heartbeat, no sweep; CPU only):
 * - the V2 -> V3 rollout: a pre-V3 worker (venv-gpu-v2 = clipcart-v2) claiming a V3 job, and a V3 worker on a V2 row;
 * - end-frame ownership at run time: deleted, another user's, another character's (tampered settings);
 * - tampered settings / seed rows: a final failure, never a crash loop;
 * - ffmpeg argument safety: an argv-logging ffmpeg shim (a script we wrote) records what the real worker passed;
 * - a real end-frame render: the last frame is the (red) end image, even from another aspect.
 * Not serial: one failure must not skip the rest.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  SCRATCH,
  cleanupUsers,
  createOk,
  getVideo,
  hdb,
  jobOf,
  newUser,
  runWorker,
  secondCharacter,
  seedImage,
  seedPhotoBytes,
  tail,
  tamperSettings,
  videoRow,
} from "./hv3";

test.afterAll(cleanupUsers);

const REAL_FFMPEG = (spawnSync("where", ["ffmpeg"], { encoding: "utf8" }).stdout || "").split(/\r?\n/)[0].trim();
const PY = path.join(process.env.LOCALAPPDATA!, "clipcart", "venv-gpu-v3", "Scripts", "python.exe");

/** A solid-colour PNG made by the real ffmpeg (lavfi), as bytes. */
function solidPng(color: string, w: number, h: number): Buffer {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const out = path.join(SCRATCH, `${color}-${w}x${h}.png`);
  if (!fs.existsSync(out)) {
    const r = spawnSync(REAL_FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=${w}x${h}`, "-frames:v", "1", out], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  }
  return fs.readFileSync(out);
}

/** Mean RGB of the frame at `-sseof` seconds from the end (or the first frame), decoded by the real ffmpeg. */
function meanRgb(mp4: string, at: "first" | "last"): [number, number, number] {
  const pos = at === "last" ? ["-sseof", "-0.05"] : [];
  const r = spawnSync(REAL_FFMPEG, ["-hide_banner", "-loglevel", "error", ...pos, "-i", mp4, "-frames:v", "1", "-s", "8x8", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 1 << 20 });
  expect(r.status, String(r.stderr)).toBe(0);
  const px = r.stdout as Buffer;
  const sum = [0, 0, 0];
  for (let i = 0; i < px.length; i += 3) for (let c = 0; c < 3; c++) sum[c] += px[i + c];
  const n = px.length / 3;
  return [sum[0] / n, sum[1] / n, sum[2] / n];
}

async function download(url: string, name: string): Promise<string> {
  const res = await fetch(url);
  expect(res.status).toBe(200);
  const p = path.join(SCRATCH, name);
  fs.writeFileSync(p, Buffer.from(await res.arrayBuffer()));
  return p;
}

// ------------------------------------------------------------------------------------------------- rollout
test("rollout: a PRE-V3 worker (clipcart-v2) claiming a V3 end-frame job - the documented hole, recorded", async ({ playwright, baseURL }) => {
  const v2venv = path.join(process.env.LOCALAPPDATA!, "clipcart", "venv-gpu-v2");
  test.skip(!fs.existsSync(v2venv), "no venv-gpu-v2 (the pre-V3 worker) on this machine");
  const u = await newUser(playwright, baseURL!, "rollout");
  const end = await seedImage(u, { bytes: undefined });
  const id = await createOk(u, { camera: "dolly_in", intensity: 90, durationS: 3, aspect: "square", endFrame: { kind: "generation_image", imageId: end.imageId } });
  const run = await runWorker((await jobOf(id))!.id, { venv: "venv-gpu-v2", cwd: "C:/Users/goyal/dev/clipcart-v2/ai_worker/local_gpu" });
  const row = await videoRow(id);
  test.info().annotations.push({ type: "rollout-v2-worker", description: `exit ${run.code}; status ${row.status}; engine ${row.engine}; motion ${row.motion}; error ${row.error_code}` });
  // By design (PLAN §4.6 / R-I5): the old worker renders the mapped legacy motion, drops the end frame, and the only
  // trace is the engine label. Anything else (a crash, a retry loop) would be a real problem.
  expect(["succeeded", "failed"], tail(run.out)).toContain(row.status);
  if (row.status === "succeeded") {
    expect(row.engine).toBe("kenburns@1");
    expect(row.motion).toBe("zoom_in");
  } else {
    expect((await jobOf(id))!.status).toBe("failed");
  }
});

test("rollout: a V3 worker renders a V2 row (settings {}) with its legacy motion", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "v2row");
  const id = await createOk(u, { motion: "pan_left", durationS: 3, aspect: "landscape" });
  await tamperSettings(id, {});
  const run = await runWorker((await jobOf(id))!.id);
  expect(run.code, tail(run.out)).toBe(0);
  const v = await getVideo(u, id);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect([v.engine, v.camera, v.intensity, v.endFrame]).toEqual(["kenburns@2", "pan_left", 50, null]);
});

// ----------------------------------------------------------------------------------- end frame at run time
test("end generation deleted before the worker: final SOURCE_MISSING with the end-image message", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "enddel");
  const end = await seedImage(u);
  const id = await createOk(u, { camera: "tilt_up", endFrame: { kind: "generation_image", imageId: end.imageId } });
  expect((await u.ctx.delete(`/api/v1/generations/${end.generationId}`)).status()).toBeLessThan(300);
  const run = await runWorker((await jobOf(id))!.id);
  expect(run.code, tail(run.out)).toBe(0);
  const row = await videoRow(id);
  expect([row.status, row.error_code], tail(run.out)).toEqual(["failed", "SOURCE_MISSING"]);
  expect(row.error_message).toMatch(/end image/i);
  expect(row.storage_key).toBeNull();
  expect((await jobOf(id))!.status).toBe("failed");
});

test("tampered settings.end pointing at another user's or another character's image is never rendered", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "tamper");
  const victim = await newUser(playwright, baseURL!, "victim");
  const vImg = await seedImage(victim, { bytes: solidPng("red", 512, 512) });
  const other = await secondCharacter(u);
  const oImg = await seedImage(u, { charId: other.charId, bytes: solidPng("red", 512, 512) });
  for (const [label, end] of [
    ["other user image", { kind: "generation_image", imageId: vImg.imageId, generationId: vImg.generationId }],
    ["other user photo", { kind: "character_photo", photoId: victim.photoId }],
    ["other character image", { kind: "generation_image", imageId: oImg.imageId }],
    ["other character photo", { kind: "character_photo", photoId: other.photoId }],
  ] as const) {
    const id = await createOk(u, { camera: "auto", durationS: 3 });
    await tamperSettings(id, { v: 1, camera: "auto", intensity: 50, end });
    const run = await runWorker((await jobOf(id))!.id);
    const row = await videoRow(id);
    expect([row.status, row.error_code], `${label}\n${tail(run.out)}`).toEqual(["failed", "SOURCE_MISSING"]);
    expect(row.storage_key, label).toBeNull();
    expect(run.out, label).not.toContain(victim.userId);
  }
});

const TAMPERED: [string, unknown][] = [
  ["camera spin", { v: 1, camera: "spin", intensity: 50 }],
  ["intensity string", { v: 1, camera: "auto", intensity: "80" }],
  ["intensity 1e6", { v: 1, camera: "auto", intensity: 1_000_000 }],
  ["end not an object", { v: 1, camera: "auto", intensity: 50, end: "x" }],
  ["settings an array", [1, 2]],
  ["end id with a trailing newline", { v: 1, camera: "auto", intensity: 50, end: { kind: "character_photo", photoId: "00000000-0000-4000-8000-000000000000\n" } }],
  ["end id SQL-ish", { v: 1, camera: "auto", intensity: 50, end: { kind: "character_photo", photoId: "00000000-0000-4000-8000-000000000000' or '1'='1" } }],
];
for (const [label, settings] of TAMPERED) {
  test(`tampered settings (${label}): one attempt, final VALIDATION_FAILED, no crash loop`, async ({ playwright, baseURL }) => {
    const u = await newUser(playwright, baseURL!, "bad");
    const id = await createOk(u, { durationS: 3 });
    await tamperSettings(id, settings);
    const run = await runWorker((await jobOf(id))!.id);
    const row = await videoRow(id);
    const job = (await jobOf(id))!;
    expect([row.status, job.status], `${row.error_code} ${job.last_error}\n${tail(run.out)}`).toEqual(["failed", "failed"]);
    expect(row.error_code, `${job.last_error}`).toBe("VALIDATION_FAILED");
    expect(job.attempts).toBe(1);
  });
}

test("a negative seed (bigint, no CHECK; V2 rendered it) ends cleanly, not in WORKER_CRASHED retries", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "seed");
  const id = await createOk(u, { camera: "handheld", durationS: 3 });
  await hdb()`update videos set seed = -5 where id = ${id}`;
  const run = await runWorker((await jobOf(id))!.id);
  const row = await videoRow(id);
  const job = (await jobOf(id))!;
  expect(job.status, `${row.status} ${row.error_code} ${job.last_error}\n${tail(run.out)}`).not.toBe("waiting");
  expect(row.error_code ?? "", `${job.last_error}`).not.toBe("WORKER_CRASHED");
  expect(["succeeded", "failed"]).toContain(row.status);
});

// ------------------------------------------------------------------------------------ ffmpeg argument safety
test("ffmpeg argv from a real end-frame render: fixed graph, paths as their own elements, no prompt anywhere", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "argv");
  const end = await seedImage(u, { bytes: solidPng("red", 512, 512) });
  const marker = "HV3MARK";
  const prompt = `${marker}';[0:v]drawtext=text=pwned:textfile=C\\:/Windows/win.ini[v];movie=x,' -y C:/hv3.mp4 $(calc) %PATH%`;
  const id = await createOk(u, { prompt, camera: "orbit_left", intensity: 100, durationS: 4, aspect: "portrait", endFrame: { kind: "generation_image", imageId: end.imageId } });
  await hdb()`update videos set settings = settings || ${hdb().json({ extra: `${marker}';movie=y`, filter_complex: `${marker}` } as never)} where id = ${id}`;
  fs.mkdirSync(SCRATCH, { recursive: true });
  const py = path.join(SCRATCH, "argv_ffmpeg.py");
  fs.writeFileSync(py, [
    "import json, os, subprocess, sys",
    "with open(os.environ['HV3_ARGV_LOG'], 'a', encoding='utf-8') as f: f.write(json.dumps(sys.argv[1:]) + '\\n')",
    "sys.exit(subprocess.call([os.environ['HV3_REAL_FFMPEG']] + sys.argv[1:]))",
    "",
  ].join("\n"));
  const cmd = path.join(SCRATCH, "argv-ffmpeg.cmd");
  fs.writeFileSync(cmd, `@"${PY}" -I "${py}" %*\r\n`);
  const log = path.join(SCRATCH, `argv-${Date.now()}.jsonl`);
  const run = await runWorker((await jobOf(id))!.id, { env: { CLIPCART_FFMPEG: cmd, HV3_REAL_FFMPEG: REAL_FFMPEG, HV3_ARGV_LOG: log } });
  expect(run.code, tail(run.out)).toBe(0);
  const v = await getVideo(u, id);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect(run.out).not.toContain(marker);
  expect(fs.existsSync("C:/hv3.mp4")).toBe(false);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  expect(JSON.stringify(calls)).not.toContain(marker);
  const enc = calls.find((a) => a.includes("-filter_complex"));
  expect(enc, JSON.stringify(calls).slice(0, 2000)).toBeTruthy();
  const graph = enc![enc!.indexOf("-filter_complex") + 1];
  expect(graph).toMatch(/^\[0:v\]zoompan=.*\[a\];\[1:v\]zoompan=.*\[b\];\[a\]\[b\]xfade=transition=fade:duration=1\.25:offset=2\.25,format=yuv420p\[v\]$/);
  expect(graph).toContain("perspective=");
  expect(graph).not.toMatch(/[A-Za-z]:[\\/]|video-tmp|\.png/);
  const inputs = enc!.flatMap((a, i) => (a === "-i" ? [enc![i + 1]] : []));
  expect(inputs.map((p) => path.basename(p))).toEqual(["src.png", "end.png"]);
  for (const p of inputs) expect(p).toMatch(/video-tmp/);
  expect(v.video!.durationMs).toBe(4000);
});

// ----------------------------------------------------------------------------------- real end-frame output
test("a tall red photo as the end of a landscape clip: planned size, last frame red, first frame not", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "red");
  const tall = await seedPhotoBytes(u, solidPng("red", 600, 1400), "image/png");
  const id = await createOk(u, { camera: "crash_zoom", intensity: 0, durationS: 5, aspect: "landscape", endFrame: { kind: "character_photo", photoId: tall } });
  const run = await runWorker((await jobOf(id))!.id);
  expect(run.code, tail(run.out)).toBe(0);
  const v = await getVideo(u, id);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect([v.video!.width, v.video!.height, v.video!.durationMs]).toEqual([1024, 576, 5000]);
  expect((await videoRow(id)).frame_count).toBe(120);
  const mp4 = await download((await (await u.ctx.get(`/api/v1/videos/${id}`)).json()).video.url, `red-${id}.mp4`);
  const last = meanRgb(mp4, "last");
  const first = meanRgb(mp4, "first");
  expect(last[0], `last ${last}`).toBeGreaterThan(200);
  expect(Math.max(last[1], last[2]), `last ${last}`).toBeLessThan(60);
  expect(first[0] > 200 && first[1] < 60 && first[2] < 60, `first ${first}`).toBe(false);
});
