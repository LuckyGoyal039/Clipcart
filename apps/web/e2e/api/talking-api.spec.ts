/**
 * Talking video API (V4): create from an image or a photo, the script rules (English only for now), markup kept as
 * data, ownership, idempotency shared with animate, the caps both kinds share, cancel, the list and lazy expiry.
 * Needs a server with GENERATION_ENABLED, VIDEO_ENABLED and TALKING_ENABLED on, and a DB with 0008_talking_videos.
 * Every created job is parked (support/talking.ts), so no live worker runs it.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { SCRIPT, cleanupTalkUsers, createTalking, newTalkUser, postTalking, type ApiTalkingVideo } from "../support/talking";
import { createVideo, jobOf, seedImage, vdb } from "../support/videos";

test.afterAll(cleanupTalkUsers);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("create from a photo: 202, the talking shape, the estimate and a parked generate_talking job", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "photo");
  const res = await createTalking(u, { voice: "en_us_male", aspect: "square" });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiTalkingVideo;
  expect(res.headers()["location"]).toBe(`/api/v1/videos/${v.id}`);
  expect(v.id).toMatch(UUID);
  expect(v).toMatchObject({
    kind: "talking",
    status: "queued",
    stage: "queued",
    prompt: SCRIPT,
    motion: "auto",
    aspect: "square",
    durationS: Math.ceil([...SCRIPT].length / 14),
    talking: { voice: "en_us_male", voiceLabel: "Male", audioDurationMs: null, ttsEngine: null },
    video: null,
  });
  expect(v.queuePosition).toBeGreaterThanOrEqual(1);
  const [job] = await vdb()<{ type: string; payload: unknown }[]>`select type, payload from jobs where id = ${(await jobOf(v.id))!.id}`;
  expect(job).toEqual({ type: "generate_talking", payload: { videoId: v.id, characterId: u.charId } });
});

test("create from a generation image", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "img");
  const { imageId } = await seedImage(u);
  const res = await createTalking(u, { source: { kind: "generation_image", imageId } });
  expect(res.status(), await res.text()).toBe(202);
  expect(((await res.json()) as ApiTalkingVideo).source.imageId).toBe(imageId);
});

test("422: the script rules, the voice and strictness", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "bad");
  const bad: [string, Record<string, unknown>][] = [
    ["empty", { script: "" }],
    ["whitespace", { script: "   \n " }],
    ["2501 code points", { script: "a".repeat(2501) }],
    ["emoji only", { script: "\u{1F600}\u{1F600}" }],
    ["punctuation only", { script: "?!..." }],
    ["C0", { script: "hi\u0001there" }],
    ["C1", { script: "hi\u0085there" }],
    ["bidi override", { script: "abc‮dcba" }],
    ["lone surrogate", { script: "hi \uD800 there" }],
    ["Arabic", { script: "مرحبا" }],
    ["Hindi", { script: "नमस्ते" }],
    ["unknown voice", { voice: "zira" }],
    ["voice in upper case", { voice: "EN_US_FEMALE" }],
    ["animate field", { motion: "auto" }],
    ["animate field", { durationS: 4 }],
    ["a number", { script: 42 }],
    ["1 MB", { script: "a".repeat(1_000_000) }],
  ];
  for (const [label, data] of bad) {
    const res = await postTalking(u, data);
    expect(res.status(), `${label}: ${await res.text()}`).toBe(422);
  }
  const arabic = await postTalking(u, { script: "Hello مرحبا" });
  expect(JSON.stringify(await arabic.json())).toContain("English only for now with this voice");
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  expect(n).toBe(0);
});

test("accepted as plain data: markup, NFD, a ZWJ family with words, 2499 emoji + a; stored byte for byte", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "data");
  const cases = [
    '<speak><audio src="http://127.0.0.1/x"/></speak> hi',
    "Café au lait",
    "Meet the family \u{1F468}‍\u{1F469}‍\u{1F467} today",
    "\u{1F600}".repeat(2499) + "a",
  ];
  for (const script of cases) {
    const res = await createTalking(u, { script });
    expect(res.status(), await res.text()).toBe(202);
    const v = (await res.json()) as ApiTalkingVideo;
    expect(v.prompt).toBe(script);
    const [row] = await vdb()<{ prompt: string; n: number }[]>`select prompt, char_length(prompt)::int as n from videos where id = ${v.id}`;
    expect(row.prompt).toBe(script);
    expect(row.n).toBe([...script].length);
    // keep under the active cap: retire it at once
    await vdb()`update videos set status = 'canceled', completed_at = now() where id = ${v.id}`;
    await vdb()`update jobs set status = 'failed', finished_at = now() where payload->>'videoId' = ${v.id}`;
  }
});

test("ownership: another user's photo is 404; signed out is 401", async ({ playwright, baseURL }) => {
  const a = await newTalkUser(playwright, baseURL!, "own-a");
  const b = await newTalkUser(playwright, baseURL!, "own-b");
  await expectProblem(await postTalking(b, { source: { kind: "character_photo", photoId: a.photoId } }), 404, "NOT_FOUND");
  const anon = await playwright.request.newContext({ baseURL: baseURL!, extraHTTPHeaders: { Origin: baseURL! } });
  const res = await anon.post("/api/v1/videos/talking", { data: { source: { kind: "character_photo", photoId: a.photoId }, script: SCRIPT, voice: "en_us_female" } });
  expect(res.status()).toBe(401);
  await anon.dispose();
});

test("idempotency: a replay is 200 with the same id, and one key space is shared with animate", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "idem");
  const key = randomUUID();
  const first = await createTalking(u, {}, { "Idempotency-Key": key });
  expect(first.status()).toBe(202);
  const again = await createTalking(u, { script: "something else" }, { "Idempotency-Key": key });
  expect(again.status()).toBe(200);
  expect((await again.json()).id).toBe((await first.json()).id);

  const animateKey = randomUUID();
  const anim = await createVideo(u, {}, { "Idempotency-Key": animateKey });
  expect(anim.status(), await anim.text()).toBe(202);
  const replay = await postTalking(u, {}, { "Idempotency-Key": animateKey });
  expect(replay.status()).toBe(200);
  const r = (await replay.json()) as ApiTalkingVideo;
  expect(r).toMatchObject({ id: (await anim.json()).id, kind: "animate", talking: null });
});

test("caps are shared: 1 animate + 1 talking active -> the next of either kind is 429 USER_QUEUE_LIMIT", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "caps");
  expect((await createVideo(u)).status()).toBe(202);
  expect((await createTalking(u)).status()).toBe(202);
  await expectProblem(await postTalking(u), 429, "USER_QUEUE_LIMIT");
  await expectProblem(await createVideo(u), 429, "USER_QUEUE_LIMIT");
});

test("cancel a queued talking video, see both kinds in the list, then delete", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "life");
  const t = (await (await createTalking(u)).json()) as ApiTalkingVideo;
  const c = await u.ctx.post(`/api/v1/videos/${t.id}/cancel`);
  expect(c.status(), await c.text()).toBe(200);
  expect(await jobOf(t.id)).toMatchObject({ status: "failed", last_error: "canceled by user" });
  const a = (await (await createVideo(u)).json()) as ApiTalkingVideo;
  const list = (await (await u.ctx.get("/api/v1/videos")).json()) as { data: ApiTalkingVideo[] };
  const byId = new Map(list.data.map((v) => [v.id, v]));
  expect(byId.get(t.id)).toMatchObject({ kind: "talking", status: "canceled" });
  expect(byId.get(a.id)).toMatchObject({ kind: "animate", talking: null });
  expect((await u.ctx.delete(`/api/v1/videos/${t.id}`)).status()).toBe(204);
  expect((await u.ctx.get(`/api/v1/videos/${t.id}`)).status()).toBe(404);
});

test("lazy expiry fails a talking job that waited over 30 minutes", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "expire");
  const t = (await (await createTalking(u)).json()) as ApiTalkingVideo;
  await vdb()`update jobs set run_after = now() - interval '31 minutes' where payload->>'videoId' = ${t.id}`;
  await vdb()`update videos set created_at = now() - interval '31 minutes' where id = ${t.id}`;
  const v = (await (await u.ctx.get(`/api/v1/videos/${t.id}`)).json()) as ApiTalkingVideo;
  expect(v).toMatchObject({ status: "failed", error: { code: "TIMEOUT" } });
});

test("character delete retires a waiting generate_talking job", async ({ playwright, baseURL }) => {
  const u = await newTalkUser(playwright, baseURL!, "chardel");
  const t = (await (await createTalking(u)).json()) as ApiTalkingVideo;
  const job = (await jobOf(t.id))!;
  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}`)).status()).toBe(204);
  const [j] = await vdb()<{ status: string; last_error: string }[]>`select status, last_error from jobs where id = ${job.id}`;
  expect(j).toEqual({ status: "failed", last_error: "character deleted" });
});
