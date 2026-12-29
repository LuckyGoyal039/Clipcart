/**
 * Video caps (2 active, 10 per UTC day), the kill-switch order, lazy expiry (in a ROLLED-BACK transaction, so a
 * live worker never sees the seeded rows) and that image and video caps are independent.
 * NOTE: a run that crosses 00:00 UTC can flake the daily-cap tests.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  EXPIRE_OVERDUE_VIDEOS_SQL,
  QUEUE_TIMEOUT_MIN,
  VIDEO_OVERDUE_PRECHECK_SQL,
  VIDEO_QUEUE_TIMEOUT_MESSAGE,
  expireVideoParams,
} from "../../src/server/overdue-sql";
import { expireOverdueVideosForUser } from "../../src/server/housekeeping";
import { expectProblem } from "../support/options-api";
import { cleanupVidUsers, createVideo, newVidUser, seedVideo, vdb } from "../support/videos";

test.afterAll(cleanupVidUsers);

const ROOT = path.resolve(__dirname, "../../../..");
class Rollback extends Error {}

test("2 queued -> the third is 429 USER_QUEUE_LIMIT with Retry-After; a replay at the cap is 200", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "q");
  const key = randomUUID();
  const a = await createVideo(u, {}, { "Idempotency-Key": key });
  const b = await createVideo(u);
  expect([a.status(), b.status()]).toEqual([202, 202]);
  const third = await createVideo(u);
  const body = await expectProblem(third, 429, "USER_QUEUE_LIMIT");
  expect(body.detail).toBe("You can have 2 videos queued or running at once.");
  expect(third.headers()["retry-after"]).toBe("60");
  const replay = await createVideo(u, {}, { "Idempotency-Key": key });
  expect(replay.status()).toBe(200);
  expect((await replay.json()).id).toBe((await a.json()).id);
});

test("running videos count toward the active cap; finished ones do not", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "qrun");
  await seedVideo(u, { status: "running" });
  await seedVideo(u, { status: "succeeded" });
  await seedVideo(u, { status: "failed" });
  await seedVideo(u, { status: "canceled" });
  expect((await createVideo(u)).status()).toBe(202);
  await expectProblem(await createVideo(u), 429, "USER_QUEUE_LIMIT");
});

test("10 succeeded today -> 429 USER_DAILY_LIMIT with Retry-After until 00:00 UTC", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "day");
  for (let i = 0; i < 10; i++) await seedVideo(u, { status: "succeeded" });
  const res = await createVideo(u);
  const body = await expectProblem(res, 429, "USER_DAILY_LIMIT");
  expect(body.detail).toBe("You have made 10 of 10 videos today. Resets at 00:00 UTC.");
  const now = new Date();
  const left = (Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000;
  expect(Math.abs(Number(res.headers()["retry-after"]) - left)).toBeLessThan(120);
});

test("failed, canceled and yesterday's videos do not count toward the daily cap", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "dayok");
  const yesterday = new Date(Date.now() - 26 * 3600_000);
  for (let i = 0; i < 9; i++) await seedVideo(u, { status: "succeeded" });
  for (let i = 0; i < 3; i++) await seedVideo(u, { status: "failed" });
  for (let i = 0; i < 3; i++) await seedVideo(u, { status: "canceled" });
  for (let i = 0; i < 5; i++) await seedVideo(u, { status: "succeeded", createdAt: yesterday });
  const ok = await createVideo(u);
  expect(ok.status(), await ok.text()).toBe(202); // the 10th of today
  await expectProblem(await createVideo(u), 429, "USER_DAILY_LIMIT"); // queued counts too
});

test("image caps and video caps do not affect each other", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "indep");
  // 50 images today (the image daily cap) and 3 active generations (the image queue cap)
  const sql = vdb();
  const settings = sql.json({ steps: 20, guidanceScale: 5, width: 768, height: 768, identityStrength: 0.8, loraStrength: 0.9 });
  for (let i = 0; i < 13; i++) {
    const status = i < 3 ? "queued" : "succeeded";
    await sql`insert into generations (user_id, character_id, base_model, face_method, prompt, num_images, seed, settings, status, stage, progress)
      values (${u.userId}, ${u.charId}, 'sdxl', 'instantid', 'cap', 4, 1, ${settings}, ${status}, ${status === "queued" ? "queued" : "done"}, 0)`;
  }
  expect((await createVideo(u)).status()).toBe(202);
  // and full video caps leave images alone: with 2 active videos the image route answers for its own reasons only
  expect((await createVideo(u)).status()).toBe(202);
  const img = await u.ctx.post("/api/v1/generations", { data: { characterId: u.charId, prompt: "x", settings: { steps: 1, width: 768, height: 768 } } });
  const body = await img.json();
  expect(img.status()).toBe(429);
  expect(body.code).toBe("USER_QUEUE_LIMIT");
  expect(body.detail).toContain("generations");
});

test("lazy expiry fails only this user's waiting video jobs older than 30 min, then rolls back", async () => {
  const outcome: Record<string, unknown> = {};
  loadOk();
  const sql = vdb();
  try {
    await sql.begin(async (tx) => {
      const uid = `e2e-vid-lazy-${randomUUID().slice(0, 8)}`;
      const other = `e2e-vid-lazy-o-${randomUUID().slice(0, 8)}`;
      for (const u of [uid, other]) {
        await tx`insert into "user" (id, name, email) values (${u}, 'lazy', ${`${u}@test.clipcart.local`})`;
      }
      const char = async (u: string) =>
        (await tx<{ id: string }[]>`insert into characters (user_id, name, consent_version, consent_accepted_at)
           values (${u}, 'lazy', 'v1', now()) returning id`)[0].id;
      const c = await char(uid);
      const oc = await char(other);
      const video = async (u: string, ch: string) =>
        (await tx<{ id: string }[]>`insert into videos (user_id, character_id, source_kind, source_storage_key, prompt, duration_s, motion, aspect, seed, status, created_at)
           values (${u}, ${ch}, 'character_photo', 'k', 'lazy', 3, 'auto', 'square', 1, 'queued', now() - interval '2 hours') returning id`)[0].id;
      const job = async (v: string, ch: string, minsAgo: number, type = "generate_video") =>
        (await tx<{ id: string }[]>`insert into jobs (type, status, payload, run_after)
           values (${type}, 'waiting', ${tx.json({ videoId: v, characterId: ch })}, now() - make_interval(mins => ${minsAgo})) returning id`)[0].id;
      const vOld = await video(uid, c);
      const vFresh = await video(uid, c);
      const vNoJob = await video(uid, c);
      const vOther = await video(other, oc);
      const jOld = await job(vOld, c, 31);
      const jFresh = await job(vFresh, c, 29);
      const jOther = await job(vOther, oc, 90);
      const [pre] = await tx.unsafe(VIDEO_OVERDUE_PRECHECK_SQL, [uid]);
      outcome.pre = pre.due;
      const rows = await tx.unsafe(EXPIRE_OVERDUE_VIDEOS_SQL, expireVideoParams(uid));
      outcome.failed = rows.map((r) => r.id);
      outcome.vOld = vOld;
      const st = async (table: "jobs" | "videos", id: string) =>
        (await tx<{ status: string }[]>`select status from ${tx(table)} where id = ${id}`)[0].status;
      outcome.jobs = { old: await st("jobs", jOld), fresh: await st("jobs", jFresh), other: await st("jobs", jOther) };
      outcome.videos = { old: await st("videos", vOld), fresh: await st("videos", vFresh), noJob: await st("videos", vNoJob), other: await st("videos", vOther) };
      outcome.job = (await tx<{ last_error: string; result: unknown }[]>`select last_error, result from jobs where id = ${jOld}`)[0];
      outcome.video = (await tx<{ error_code: string; error_message: string }[]>`select error_code, error_message from videos where id = ${vOld}`)[0];
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  expect(outcome.pre).toBe(true);
  expect(outcome.failed).toEqual([outcome.vOld]);
  expect(outcome.jobs).toEqual({ old: "failed", fresh: "waiting", other: "waiting" });
  expect(outcome.videos).toEqual({ old: "failed", fresh: "queued", noJob: "queued", other: "queued" });
  expect(outcome.job).toEqual({
    last_error: `TIMEOUT/queue_timeout: ${VIDEO_QUEUE_TIMEOUT_MESSAGE}`,
    result: { error: { code: "TIMEOUT", reason: "queue_timeout" } },
  });
  expect(outcome.video).toEqual({ error_code: "TIMEOUT", error_message: VIDEO_QUEUE_TIMEOUT_MESSAGE });
  expect(VIDEO_QUEUE_TIMEOUT_MESSAGE).toBe("No video worker picked this up within 30 minutes. Try again.");
  expect(EXPIRE_OVERDUE_VIDEOS_SQL).toContain(`run_after < now() - make_interval(mins => ${QUEUE_TIMEOUT_MIN})`);
});

function loadOk() {
  // keeps the import of expireOverdueVideosForUser used even when the wiring test below is filtered out
  expect(typeof expireOverdueVideosForUser).toBe("function");
}

test("expireOverdueVideosForUser runs its real client calls without an error", async () => {
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => void warnings.push(a.map(String).join(" "));
  try {
    expect(await expireOverdueVideosForUser(`e2e-vid-nobody-${randomUUID()}`)).toBe(0);
  } finally {
    console.warn = orig;
  }
  expect(warnings.filter((w) => w.includes("overdue_video_expiry_failed"))).toEqual([]);
});

test("the video routes run lazy expiry (list, detail, create), before the active cap", () => {
  const web = path.join(ROOT, "apps/web/src/app/api/v1/videos");
  const list = fs.readFileSync(path.join(web, "route.ts"), "utf8");
  const one = fs.readFileSync(path.join(web, "[videoId]/route.ts"), "utf8");
  const talking = fs.readFileSync(path.join(web, "talking/route.ts"), "utf8");
  const story = fs.readFileSync(path.join(web, "story/route.ts"), "utf8");
  // V4: both create routes (animate and talking) share server/queue-video.ts, which holds the create steps.
  const queue = fs.readFileSync(path.join(ROOT, "apps/web/src/server/queue-video.ts"), "utf8");
  expect(list.match(/expireOverdueVideosForUser\(/g)?.length).toBe(1); // GET (POST runs it inside queueVideo)
  expect(list).toContain("return queueVideo(");
  expect(talking).toContain("return queueVideo(");
  expect(story).toContain("return queueVideo(");
  expect(one).toContain("expireOverdueVideosForUser(");
  const expiry = queue.indexOf("await expireOverdueVideosForUser(userId, requestId);");
  expect(expiry).toBeGreaterThan(-1);
  expect(expiry).toBeLessThan(queue.indexOf("activeVideos(tx"));
  // cloud-first: videos run on the Modal media pool, so the shared create steps (animate AND talking) apply the
  // cloud gate (pause, daily + monthly budget) with a per-video reserve, after the caps, through the shared capacity
  // rule (no hand-rolled usage sums), and wake the worker after the enqueue
  expect(list + queue + talking + story).not.toContain("usageEvents");
  // Stage D: in-flight talking videos count at the talking reserve, this video at its own kind's reserve. Long story:
  // ONE story price (storyReserveUsd -> lib/capacity-rule.ts storyReserveUsdOf) for both a new story and every story
  // still in flight (scene count and voiceover read per row), so a running 36-scene story is not priced as 36 clips.
  // Story to video: a script still in flight counts at scriptReserveUsd (its scene and setup counts read per row), the
  // same price a new script pays, so every kind (animate, talking, story, script) is in the in-flight reserve.
  expect(queue).toContain("const inFlight = videoReserveUsd(e) * clips + talkingReserveUsd(e) * voices + stories + scripts;");
  expect(queue).toContain(".reduce((sum, r) => sum + Number(r.n) * scriptReserveUsd(Number(r.scenes), Number(r.setups), r.model), 0);");
  expect(queue).toContain("return scriptReserveUsdOf(env(), scenes, setups, model);");
  expect(queue).toContain(".reduce((sum, r) => sum + Number(r.n) * storyReserveUsd(Number(r.scenes), r.voiced === true), 0);");
  expect(queue).toContain("await assertCapacity(tx, new Date(), inFlight + (reserveUsd ?? reserveFor(jobType)) + trainings);");
  expect(queue).toContain("return storyReserveUsdOf(env(), scenes, voiced);");
  expect(queue).not.toContain("jsonb_array_length(scenes)) filter");
  // A queued video stays in flight while its JOB is due less than 30 minutes ago (jobs.run_after, the expiry's own
  // clock), not by the video's created_at: a queued retry would otherwise drop out of the reserve after 30 minutes.
  expect(queue).toContain("and j.run_after > now() - interval '30 minutes'))");
  expect(queue).not.toContain("created_at > now() - interval '30 minutes'");
  expect(story).toContain("reserveUsd: storyReserveUsd(body.scenes.length, body.script !== \"\"),");
  // A failed story re-renders every clip, so its job gets 2 attempts, not the column's 3.
  expect(story).toContain("maxAttempts: STORY_MAX_ATTEMPTS,");
  expect(queue).toContain("...(maxAttempts !== undefined ? { maxAttempts } : {}),");
  expect(queue).toContain('return jobType === "generate_talking" ? talkingReserveUsd(e) : videoReserveUsd(e);');
  expect(queue.indexOf("assertCapacity(tx")).toBeGreaterThan(queue.indexOf("activeVideos(tx"));
  expect(queue).toContain('scheduleQueueWake("video", created.video.id, requestId);');
});
