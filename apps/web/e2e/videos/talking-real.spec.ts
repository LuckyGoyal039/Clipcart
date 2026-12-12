/**
 * The REAL talking worker end to end (project `videos-real`): create -> `clipcart-local-worker --once --job-id
 * --types generate_talking` with the CPU placeholders (the `tones` voice, the `audiopulse` engine) -> a real mp4
 * with an AAC track in the bucket, cleaned up by delete. Needs ffmpeg/ffprobe, the venv-v4 environment
 * (support/talking.ts) and a DB with 0008_talking_videos. Never SAPI, never a Modal engine.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { countPrefix } from "../support/account-seed";
import { cleanupTalkUsers, createTalking, newTalkUser, runTalkingWorker, type ApiTalkingVideo } from "../support/talking";
import { jobOf, vdb, waitForVideo } from "../support/videos";

test.afterAll(cleanupTalkUsers);
test.describe.configure({ mode: "serial" });

function ffprobe(file: string): { streams: { codec_type: string; codec_name: string; sample_rate?: string; channels?: number; duration?: string }[] } {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,sample_rate,channels,duration", "-of", "json", file]);
  return JSON.parse(out.toString("utf8"));
}

test("photo -> tones + audiopulse -> an mp4 with a mono 48 kHz AAC track as long as the speech", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "real");
  const res = await createTalking(u, { script: "Hello there! This is a short talking test.", aspect: "square" });
  expect(res.status(), await res.text()).toBe(202);
  const id = (await res.json()).id as string;
  const run = await runTalkingWorker((await jobOf(id))!.id);
  expect(run.code, run.tail).toBe(0);

  const v = (await waitForVideo(u, id, ["succeeded", "failed"])) as ApiTalkingVideo;
  expect(v.status, JSON.stringify(v.error)).toBe("succeeded");
  expect(v).toMatchObject({ kind: "talking", stage: "done", progress: 100, engine: "audiopulse@1", error: null });
  expect(v.talking).toMatchObject({ voice: "en_us_female", ttsEngine: "tones@1" });
  const audioMs = v.talking!.audioDurationMs!;
  expect(audioMs).toBeGreaterThan(300);
  expect(v.durationS).toBe(Math.ceil(audioMs / 1000));
  expect(v.video).toMatchObject({ width: 576, height: 576, fps: 25, contentType: "video/mp4" });

  const mp4 = Buffer.from(await (await fetch(v.video!.url)).arrayBuffer());
  const tmp = path.join(os.tmpdir(), `talk-${id}.mp4`);
  fs.writeFileSync(tmp, mp4);
  try {
    const streams = ffprobe(tmp).streams;
    const video = streams.find((s) => s.codec_type === "video");
    const audio = streams.find((s) => s.codec_type === "audio");
    expect(video?.codec_name).toBe("h264");
    expect(audio).toMatchObject({ codec_name: "aac", sample_rate: "48000", channels: 1 });
    expect(Math.abs(Number(audio!.duration) * 1000 - audioMs)).toBeLessThanOrEqual(100);
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  const prefix = `u/${u.userId}/c/${u.charId}/vid/${id}/`;
  expect(await countPrefix(prefix)).toBe(3); // video.mp4, poster.webp, poster-thumb.webp; the wav is not stored
  expect((await u.ctx.delete(`/api/v1/videos/${id}`)).status()).toBe(204);
  expect(await countPrefix(prefix)).toBe(0);
});

test("a markup script is spoken as text: the audio stays short", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "markup");
  const res = await createTalking(u, { script: '<silence msec="60000"/>Hello there' });
  const id = (await res.json()).id as string;
  const run = await runTalkingWorker((await jobOf(id))!.id);
  expect(run.code, run.tail).toBe(0);
  const v = (await waitForVideo(u, id, ["succeeded", "failed"])) as ApiTalkingVideo;
  expect(v.status).toBe("succeeded");
  expect(v.talking!.audioDurationMs).toBeLessThan(10_000);
});

test("separated digits over 3 minutes of speech fail SCRIPT_TOO_LONG on the first attempt", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "long");
  const res = await createTalking(u, { script: "9 ".repeat(1000).trim() });
  const id = (await res.json()).id as string;
  const job = (await jobOf(id))!;
  const run = await runTalkingWorker(job.id);
  expect(run.code, run.tail).toBe(0);
  const v = (await waitForVideo(u, id, ["failed", "succeeded"])) as ApiTalkingVideo;
  expect(v).toMatchObject({ status: "failed", error: { code: "SCRIPT_TOO_LONG", retryable: false } });
  const [j] = await vdb()<{ status: string; attempts: number }[]>`select status, attempts from jobs where id = ${job.id}`;
  expect(j).toEqual({ status: "failed", attempts: 1 });
});

test("an unknown voice engine: the explicit talking worker exits 3 and the job stays waiting", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "noeng");
  const id = ((await (await createTalking(u)).json()) as ApiTalkingVideo).id;
  const job = (await jobOf(id))!;
  const run = await runTalkingWorker(job.id, ["--tts-engine", "nope"]);
  expect(run.code, run.tail).toBe(3);
  expect(run.tail).toContain("talking_engine_unavailable");
  expect(await jobOf(id)).toMatchObject({ status: "waiting" });
  const v = (await (await u.ctx.get(`/api/v1/videos/${id}`)).json()) as ApiTalkingVideo;
  expect(v.status).toBe("queued");
});
