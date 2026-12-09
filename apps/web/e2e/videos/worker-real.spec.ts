/**
 * The REAL placeholder worker end to end (project `videos-real`): create -> `clipcart-local-worker --once --job-id`
 * with the Ken Burns engine -> a real mp4 in the bucket, served with Range support, downloadable, and cleaned up
 * by every delete path. Needs ffmpeg and the venv-gpu-v2 environment (support/videos.ts runVideoWorker); takes
 * seconds. Not under e2e/api/, so `pnpm test:e2e` never needs ffmpeg.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { countPrefix } from "../support/account-seed";
import { expectProblem } from "../support/options-api";
import {
  type ApiVideo,
  V3_EMAIL_LIKE,
  addPhoto,
  cleanupVidUsers,
  createVideo,
  jobOf,
  newVidUser,
  runVideoWorker,
  seedImage,
  seedVideo,
  vdb,
  waitForVideo,
} from "../support/videos";

test.afterAll(cleanupVidUsers);
test.describe.configure({ mode: "serial" });

async function boxes(buf: Buffer): Promise<string[]> {
  const out: string[] = [];
  let pos = 0;
  while (pos + 8 <= buf.length && out.length < 20) {
    let size = buf.readUInt32BE(pos);
    const kind = buf.subarray(pos + 4, pos + 8).toString("latin1");
    if (size === 1) size = Number(buf.readBigUInt64BE(pos + 8));
    out.push(kind);
    if (size < 8) break;
    pos += size;
  }
  return out;
}

test("image -> real worker -> a playable, rangeable, downloadable mp4", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "real");
  const { generationId, imageId } = await seedImage(u);
  const res = await createVideo(u, { source: { kind: "generation_image", imageId }, durationS: 3, aspect: "square", motion: "zoom_in" });
  expect(res.status(), await res.text()).toBe(202);
  const id = (await res.json()).id as string;
  const job = await jobOf(id);
  const run = await runVideoWorker(job!.id);
  expect(run.code, run.tail).toBe(0);

  const v = await waitForVideo(u, id, ["succeeded", "failed"]);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect(v).toMatchObject({ stage: "done", progress: 100, engine: "kenburns@2", error: null });
  expect(v.video).toMatchObject({ width: 768, height: 768, fps: 24, contentType: "video/mp4" });
  expect(Math.abs(v.video!.durationMs - 3000)).toBeLessThanOrEqual(50);
  expect(await jobOf(id)).toMatchObject({ status: "done" });

  // the mp4 itself: 200 video/mp4, ftyp first, moov before mdat (faststart)
  const mp4 = await fetch(v.video!.url);
  expect(mp4.status).toBe(200);
  expect(mp4.headers.get("content-type")).toBe("video/mp4");
  const buf = Buffer.from(await mp4.arrayBuffer());
  expect(buf.length).toBe(v.video!.sizeBytes);
  const order = await boxes(buf);
  expect(order[0]).toBe("ftyp");
  expect(order.indexOf("moov")).toBeGreaterThan(-1);
  expect(order.indexOf("moov")).toBeLessThan(order.indexOf("mdat"));

  // Range requests work on the presigned URL (Safari needs 206; Chrome needs it to seek)
  const ranged = await fetch(v.video!.url, { headers: { Range: "bytes=0-1023" } });
  expect(ranged.status).toBe(206);
  expect(ranged.headers.get("content-range")).toMatch(/^bytes 0-1023\/\d+$/);
  expect((await ranged.arrayBuffer()).byteLength).toBe(1024);

  for (const url of [v.video!.posterUrl, v.video!.thumbnailUrl]) {
    const p = await fetch(url);
    expect(p.status).toBe(200);
    expect(p.headers.get("content-type")).toBe("image/webp");
  }

  // download: the route redirects to an attachment URL
  const dl = await u.ctx.get(`/api/v1/videos/${id}/download`);
  expect(dl.status()).toBe(200);
  expect(dl.headers()["content-disposition"]).toBe(`attachment; filename="clipcart-${id.slice(0, 8)}.mp4"`);
  expect((await dl.body()).length).toBe(v.video!.sizeBytes);

  // deleting the source generation AFTER success: the video stays, its source link goes null
  expect((await u.ctx.delete(`/api/v1/generations/${generationId}`)).status()).toBe(204);
  const after = (await (await u.ctx.get(`/api/v1/videos/${id}`)).json()) as ApiVideo;
  expect(after.status).toBe("succeeded");
  expect(after.source).toMatchObject({ generationId: null, imageId: null, thumbnailUrl: null });
  expect((await fetch(after.video!.url)).status).toBe(200);

  // video delete removes every file
  const prefix = `u/${u.userId}/c/${u.charId}/vid/${id}/`;
  expect(await countPrefix(prefix)).toBe(3);
  expect((await u.ctx.delete(`/api/v1/videos/${id}`)).status()).toBe(204);
  expect(await countPrefix(prefix)).toBe(0);
});

test("a photo source in every motion and aspect renders the planned size", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "sizes");
  const cases = [
    { aspect: "landscape", motion: "pan_left", durationS: 4, w: 1024, h: 576 },
    { aspect: "portrait", motion: "pan_right", durationS: 5, w: 576, h: 1024 },
  ];
  for (const c of cases) {
    const res = await createVideo(u, { aspect: c.aspect, motion: c.motion, durationS: c.durationS });
    expect(res.status(), await res.text()).toBe(202);
    const id = (await res.json()).id as string;
    const run = await runVideoWorker((await jobOf(id))!.id);
    expect(run.code, run.tail).toBe(0);
    const v = await waitForVideo(u, id, ["succeeded", "failed"]);
    expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
    expect([v.video!.width, v.video!.height]).toEqual([c.w, c.h]);
    expect(Math.abs(v.video!.durationMs - c.durationS * 1000)).toBeLessThanOrEqual(50);
  }
});

test("deleting the source generation BEFORE the worker runs fails the video SOURCE_MISSING (final)", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "srcgone");
  const { generationId, imageId } = await seedImage(u);
  const id = (await (await createVideo(u, { source: { kind: "generation_image", imageId } })).json()).id as string;
  expect((await u.ctx.delete(`/api/v1/generations/${generationId}`)).status()).toBe(204);
  const run = await runVideoWorker((await jobOf(id))!.id);
  expect(run.code, run.tail).toBe(0);
  const v = await waitForVideo(u, id, ["failed", "succeeded"]);
  expect(v.status).toBe("failed");
  expect(v.error).toEqual({ code: "SOURCE_MISSING", message: "The source image was deleted before the video started.", retryable: false });
  expect(await jobOf(id)).toMatchObject({ status: "failed" });
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${id}/`)).toBe(0);
});

test("character delete: a running video -> 409 CHARACTER_BUSY; a queued one -> job retired and files gone", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "chardel");
  const running = await seedVideo(u, { status: "running" });
  await expectProblem(await u.ctx.delete(`/api/v1/characters/${u.charId}`), 409, "CHARACTER_BUSY");
  await vdb()`update videos set status = 'failed', completed_at = now() where id = ${running}`;

  // one finished video with real files, one queued with a (parked) waiting job
  const done = (await (await createVideo(u, { durationS: 3 })).json()).id as string;
  expect((await runVideoWorker((await jobOf(done))!.id)).code).toBe(0);
  expect((await waitForVideo(u, done, ["succeeded", "failed"])).status).toBe("succeeded");
  const queued = (await (await createVideo(u)).json()).id as string;
  const qjob = (await jobOf(queued))!;
  expect(qjob.status).toBe("waiting");
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/`)).toBe(3);

  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}`)).status()).toBe(204);
  const [j] = await vdb()<{ status: string; last_error: string }[]>`select status, last_error from jobs where id = ${qjob.id}`;
  expect(j).toEqual({ status: "failed", last_error: "character deleted" });
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where character_id = ${u.charId}`;
  expect(n).toBe(0);
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/`)).toBe(0);
  // a worker run for the retired job claims nothing
  const again = await runVideoWorker(qjob.id);
  expect(again.code, again.tail).toBe(0);
});

// ------------------------------------------------------------------ V3: camera presets and end frames (e2e-v3-* users)
const V3 = { prefix: "e2e-v3" };
const RED = fs.readFileSync(path.join(__dirname, "..", "fixtures", "end-frame-red.webp"));

/** Mean RGB of the first or last frame of an mp4, decoded to 8x8 by the local ffmpeg. */
function meanRgb(file: string, last: boolean): [number, number, number] {
  const r = spawnSync(
    "ffmpeg",
    ["-v", "error", ...(last ? ["-sseof", "-0.05"] : []), "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "8x8", "pipe:1"],
    { windowsHide: true, maxBuffer: 1 << 20 },
  );
  expect(r.status, String(r.stderr)).toBe(0);
  const px = r.stdout as Buffer;
  expect(px.length).toBe(8 * 8 * 3);
  const sum = [0, 0, 0];
  for (let i = 0; i < px.length; i++) sum[i % 3] += px[i];
  return sum.map((s) => s / 64) as [number, number, number];
}

async function runV3(id: string) {
  const run = await runVideoWorker((await jobOf(id))!.id, V3_EMAIL_LIKE);
  expect(run.code, run.tail).toBe(0);
}

test("V3 end frame: dolly in at 70 from a photo into a red image -> the last frame is red, the first is not", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "endred", V3);
  const end = await seedImage(u, "red end", { bytes: RED });
  const res = await createVideo(u, {
    camera: "dolly_in",
    intensity: 70,
    endFrame: { kind: "generation_image", imageId: end.imageId },
    aspect: "square",
    durationS: 3,
  });
  expect(res.status(), await res.text()).toBe(202);
  const id = (await res.json()).id as string;
  await runV3(id);
  const v = await waitForVideo(u, id, ["succeeded", "failed"]);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect(v).toMatchObject({ engine: "kenburns@2", camera: "dolly_in", intensity: 70, endFrame: { imageId: end.imageId } });
  expect([v.video!.width, v.video!.height]).toEqual([768, 768]);
  const [row] = await vdb()<{ frame_count: number }[]>`select frame_count from videos where id = ${id}`;
  expect(row.frame_count).toBe(72);

  const file = path.join(os.tmpdir(), `v3-end-${id}.mp4`);
  fs.writeFileSync(file, Buffer.from(await (await fetch(v.video!.url)).arrayBuffer()));
  try {
    const [r, g, b] = meanRgb(file, true);
    expect(r > 200 && g < 60 && b < 60, `last frame ${[r, g, b]}`).toBe(true);
    const [r0, g0, b0] = meanRgb(file, false);
    expect(r0 > 200 && g0 < 60 && b0 < 60, `first frame ${[r0, g0, b0]}`).toBe(false);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("V3 end frame deleted BEFORE the worker runs: failed SOURCE_MISSING with the end image message, no files", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "endgone", V3);
  const end = await seedImage(u, "end");
  const id = (await (await createVideo(u, { endFrame: { kind: "generation_image", imageId: end.imageId } })).json()).id as string;
  expect((await u.ctx.delete(`/api/v1/generations/${end.generationId}`)).status()).toBe(204);
  await runV3(id);
  const v = await waitForVideo(u, id, ["failed", "succeeded"]);
  expect(v.status).toBe("failed");
  expect(v.error).toEqual({ code: "SOURCE_MISSING", message: "The end image was deleted before the video started.", retryable: false });
  expect(await countPrefix(`u/${u.userId}/c/${u.charId}/vid/${id}/`)).toBe(0);
});

test("V3 end photo deleted AFTER success: the video still plays; endFrame.photoId reads null", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "endafter", V3);
  const p = await addPhoto(u);
  const id = (await (await createVideo(u, { camera: "crane_down", endFrame: { kind: "character_photo", photoId: p }, durationS: 3 })).json()).id as string;
  await runV3(id);
  expect((await waitForVideo(u, id, ["succeeded", "failed"])).status).toBe("succeeded");
  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}/photos/${p}`)).status()).toBe(204);
  const after = (await (await u.ctx.get(`/api/v1/videos/${id}`)).json()) as ApiVideo;
  expect(after.status).toBe("succeeded");
  expect(after.endFrame).toEqual({ kind: "character_photo", generationId: null, imageId: null, photoId: null, thumbnailUrl: null });
  expect((await fetch(after.video!.url)).status).toBe(200);
});

test("V3 presets at the extremes: handheld at 100 and whip pan at 0 render the planned size and duration", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "extremes", V3);
  for (const c of [
    { camera: "handheld", intensity: 100, aspect: "landscape", durationS: 4, w: 1024, h: 576 },
    { camera: "whip_pan", intensity: 0, aspect: "portrait", durationS: 3, w: 576, h: 1024 },
  ]) {
    const res = await createVideo(u, { camera: c.camera, intensity: c.intensity, aspect: c.aspect, durationS: c.durationS });
    expect(res.status(), await res.text()).toBe(202);
    const id = (await res.json()).id as string;
    await runV3(id);
    const v = await waitForVideo(u, id, ["succeeded", "failed"]);
    expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
    expect([v.video!.width, v.video!.height]).toEqual([c.w, c.h]);
    expect(Math.abs(v.video!.durationMs - c.durationS * 1000)).toBeLessThanOrEqual(50);
  }
});

test("V3 worker renders a seeded V2 row (settings {}, motion pan_left) as before, on kenburns@2", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "v2row", V3);
  const id = await seedVideo(u, { status: "queued", motion: "pan_left" });
  const [job] = await vdb()<{ id: string }[]>`insert into jobs (type, status, payload, run_after)
    values ('generate_video', 'waiting', ${vdb().json({ videoId: id, characterId: u.charId })}, now() + interval '1 day') returning id`;
  const run = await runVideoWorker(job.id, V3_EMAIL_LIKE);
  expect(run.code, run.tail).toBe(0);
  const v = await waitForVideo(u, id, ["succeeded", "failed"]);
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect(v).toMatchObject({ engine: "kenburns@2", motion: "pan_left", camera: "pan_left", intensity: 50, endFrame: null });
  expect([v.video!.width, v.video!.height]).toEqual([768, 768]);
});

test("account deletion after a real video: no rows, no files, no video jobs (response shape unchanged)", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "acct");
  const id = (await (await createVideo(u, { durationS: 3 })).json()).id as string;
  expect((await runVideoWorker((await jobOf(id))!.id)).code).toBe(0);
  expect((await waitForVideo(u, id, ["succeeded", "failed"])).status).toBe("succeeded");
  const queued = (await (await createVideo(u)).json()).id as string;
  expect(await countPrefix(`u/${u.userId}/`)).toBeGreaterThanOrEqual(4); // photo + 3 video files

  const res = await u.ctx.delete("/api/v1/account", { data: { confirmEmail: u.email, password: "password123" } });
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json();
  expect(Object.keys(body.deleted).sort()).toEqual(["characters", "generations", "images", "jobs", "objects", "photos"]);
  const [{ v }] = await vdb()<{ v: number }[]>`select count(*)::int as v from videos where user_id = ${u.userId}`;
  expect(v).toBe(0);
  const [{ j }] = await vdb()<{ j: number }[]>`select count(*)::int as j from jobs where payload->>'videoId' in (${id}, ${queued})`;
  expect(j).toBe(0);
  expect(await countPrefix(`u/${u.userId}/`)).toBe(0);
});
