/**
 * Story API (long story): POST /api/v1/videos/story joins 2-36 of the user's character images into one video of up to
 * 3 minutes, with an optional voiceover (up to 2500 characters), sequences (seq), places, a join per seam and a look.
 * The shape, the length rule, the body rules (seq steps, continue only inside a sequence), the stored defaults,
 * ownership (404) and images made without a character (422 at scenes.<i>.imageId), idempotency shared with the other
 * kinds, the caps (a story counts as one video), the job's 2 attempts, cancel, the list, character delete, legacy rows
 * and the coherency report. Needs a server with GENERATION_ENABLED and VIDEO_ENABLED on, and a DB with the long-story
 * migration (0020). Every created job is parked (support/videos.ts), so no live worker runs it.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { seedGeneration } from "../support/seed";
import { cleanupVidUsers, createVideo, jobOf, newVidUser, parkJob, seedImage, vdb, type VidUser } from "../support/videos";

test.afterAll(cleanupVidUsers);

type StoryScene = {
  generationId: string | null;
  imageId: string | null;
  motion: string;
  camera: string;
  thumbnailUrl: string | null;
  seq: number;
  join: string;
  place: string;
};
type ApiStoryVideo = {
  id: string;
  kind: string;
  status: string;
  prompt: string;
  durationS: number;
  source: { kind: string; generationId: string | null; imageId: string | null };
  talking: unknown;
  story: {
    scenes: StoryScene[];
    voice: string | null;
    voiceLabel: string | null;
    audioDurationMs: number | null;
    ttsEngine: string | null;
    coherency: { score: number | null; weak: number; scenes: { status: string }[] } | null;
  } | null;
};

async function images(u: VidUser, n: number) {
  const out: { generationId: string; imageId: string }[] = [];
  for (let i = 0; i < n; i++) out.push(await seedImage(u, `scene ${i + 1}`));
  return out;
}

const scenesOf = (imgs: { imageId: string }[]) => imgs.map((im, i) => ({ imageId: im.imageId, motion: `scene ${i + 1} moves` }));

function postStory(u: VidUser, data: Record<string, unknown>, headers: Record<string, string> = {}) {
  return u.ctx.post("/api/v1/videos/story", { data, headers });
}

/** POST a story and park its job at once (no live worker must run it). */
async function createStory(u: VidUser, data: Record<string, unknown>, headers: Record<string, string> = {}): Promise<APIResponse> {
  const res = await postStory(u, data, headers);
  if (res.status() === 202 || res.status() === 200) await parkJob((await res.json()).id);
  return res;
}

test("create without a voiceover: 202, the story shape, 10 s for 2 scenes and a parked generate_story job (2 attempts)", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-basic");
  const imgs = await images(u, 2);
  const res = await createStory(u, { scenes: [{ ...scenesOf(imgs)[0], camera: "dolly_in" }, scenesOf(imgs)[1]], aspect: "landscape" });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiStoryVideo;
  expect(res.headers()["location"]).toBe(`/api/v1/videos/${v.id}`);
  expect(v).toMatchObject({
    kind: "story",
    status: "queued",
    prompt: "",
    durationS: 10,
    talking: null,
    source: { kind: "generation_image", generationId: imgs[0].generationId, imageId: imgs[0].imageId },
    story: { voice: null, voiceLabel: null, audioDurationMs: null, ttsEngine: null, coherency: null },
  });
  expect(v.story!.scenes.map((s) => [s.generationId, s.imageId, s.motion, s.camera])).toEqual([
    [imgs[0].generationId, imgs[0].imageId, "scene 1 moves", "dolly_in"],
    [imgs[1].generationId, imgs[1].imageId, "scene 2 moves", "auto"],
  ]);
  for (const s of v.story!.scenes) expect(s.thumbnailUrl).toBeTruthy();

  expect(v.story!.scenes.map((s) => [s.seq, s.join, s.place])).toEqual([
    [0, "cut", ""],
    [0, "cut", ""],
  ]);

  const [job] = await vdb()<{ type: string; payload: unknown; max_attempts: number }[]>`
    select type, payload, max_attempts from jobs where id = ${(await jobOf(v.id))!.id}`;
  expect(job).toEqual({ type: "generate_story", payload: { videoId: v.id, characterId: u.charId }, max_attempts: 2 });
  const [row] = await vdb()<{ scenes: unknown; voice: string | null; kind: string; settings: unknown; coherency: unknown }[]>`
    select scenes, voice, kind, settings, coherency from videos where id = ${v.id}`;
  expect(row).toEqual({
    kind: "story",
    voice: null,
    // No look given: settings keep only v and scene 1's camera; the worker writes coherency, never the API.
    settings: { v: 1, camera: "dolly_in" },
    coherency: null,
    scenes: [
      { generationId: imgs[0].generationId, imageId: imgs[0].imageId, motion: "scene 1 moves", camera: "dolly_in", seq: 0, join: "cut", place: "" },
      { generationId: imgs[1].generationId, imageId: imgs[1].imageId, motion: "scene 2 moves", camera: "auto", seq: 0, join: "cut", place: "" },
    ],
  });
});

test("create with a voiceover: the script is the prompt, the voice is kept, 6 scenes are 28 s, 3 are 14 s", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-voice");
  const imgs = await images(u, 3);
  const script = "Ada wakes early and walks to the park.";
  const res = await createStory(u, { scenes: scenesOf([...imgs, ...imgs]), script, voice: "en_us_male" });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiStoryVideo;
  expect(v).toMatchObject({ kind: "story", prompt: script, durationS: 28, story: { voice: "en_us_male", voiceLabel: "Male" } });
  expect(v.story!.scenes).toHaveLength(6);
  // An empty script is the same as none.
  const none = await createStory(u, { scenes: scenesOf(imgs), script: "" });
  expect(none.status(), await none.text()).toBe(202);
  expect((await none.json()) as ApiStoryVideo).toMatchObject({ prompt: "", durationS: 14, story: { voice: null } });
});

test("422: scene count, motion, camera, seq, join, place, look, voiceover rules and strictness; nothing is stored", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-bad");
  const imgs = await images(u, 2);
  const ok = scenesOf(imgs);
  const bad: [string, Record<string, unknown>][] = [
    ["no scenes", {}],
    ["one scene", { scenes: ok.slice(0, 1) }],
    ["37 scenes", { scenes: Array.from({ length: 37 }, (_, i) => ok[i % 2]) }],
    ["empty motion", { scenes: [{ ...ok[0], motion: "" }, ok[1]] }],
    ["blank motion", { scenes: [{ ...ok[0], motion: "   " }, ok[1]] }],
    ["201 code points", { scenes: [{ ...ok[0], motion: "a".repeat(201) }, ok[1]] }],
    ["control char", { scenes: [{ ...ok[0], motion: "a\u0001b" }, ok[1]] }],
    ["unknown camera", { scenes: [{ ...ok[0], camera: "spin" }, ok[1]] }],
    ["not a uuid", { scenes: [{ ...ok[0], imageId: "nope" }, ok[1]] }],
    ["extra scene field", { scenes: [{ ...ok[0], storageKey: "u/x" }, ok[1]] }],
    ["script without voice", { scenes: ok, script: "Hello there" }],
    ["voice without script", { scenes: ok, voice: "en_us_female" }],
    ["non-English script", { scenes: ok, script: "مرحبا", voice: "en_us_female" }],
    ["2501 code points", { scenes: ok, script: "a".repeat(2501), voice: "en_us_female" }],
    ["first seq not 0", { scenes: [{ ...ok[0], seq: 1 }, ok[1]] }],
    ["seq jumps by 2", { scenes: [{ ...ok[0], seq: 0 }, { ...ok[1], seq: 2 }] }],
    ["seq goes back", { scenes: [{ ...ok[0], seq: 0 }, { ...ok[1], seq: 1 }, { ...ok[0], seq: 0 }] }],
    ["seq not an integer", { scenes: [ok[0], { ...ok[1], seq: 0.5 }] }],
    ["seq a string", { scenes: [ok[0], { ...ok[1], seq: "1" }] }],
    ["unknown join", { scenes: [ok[0], { ...ok[1], join: "wipe" }] }],
    ["first scene dissolve", { scenes: [{ ...ok[0], join: "dissolve" }, ok[1]] }],
    ["continue across sequences", { scenes: [ok[0], { ...ok[1], seq: 1, join: "continue" }] }],
    ["201-char place", { scenes: [{ ...ok[0], place: "p".repeat(201) }, ok[1]] }],
    ["control char in place", { scenes: [{ ...ok[0], place: "a\u0001b" }, ok[1]] }],
    ["201-char style", { scenes: ok, look: { style: "s".repeat(201) } }],
    ["unknown look key", { scenes: ok, look: { mood: "sad" } }],
    ["unknown voice", { scenes: ok, script: "Hello", voice: "zira" }],
    ["animate field", { scenes: ok, prompt: "x" }],
    ["animate field", { scenes: ok, durationS: 4 }],
  ];
  for (const [label, data] of bad) {
    const res = await postStory(u, data);
    expect(res.status(), `${label}: ${await res.text()}`).toBe(422);
  }
  const body = await expectProblem(await postStory(u, { scenes: [ok[0], { ...ok[1], motion: "" }] }), 422, "VALIDATION_FAILED");
  expect(body.errors).toContainEqual(expect.objectContaining({ path: "scenes.1.motion" }));
  const seq = await expectProblem(await postStory(u, { scenes: [ok[0], { ...ok[1], seq: 2 }] }), 422, "VALIDATION_FAILED");
  expect(seq.errors).toContainEqual(expect.objectContaining({ path: "scenes.1.seq" }));
  const cont = await expectProblem(await postStory(u, { scenes: [ok[0], { ...ok[1], seq: 1, join: "continue" }] }), 422, "VALIDATION_FAILED");
  expect(cont.errors).toContainEqual({ path: "scenes.1.join", message: "Continue only works inside one sequence." });
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  expect(n).toBe(0);
});

test("ownership and characters: another user's image is 404, an image without a character is 422, signed out is 401", async ({ playwright, baseURL }) => {
  const a = await newVidUser(playwright, baseURL!, "story-own-a");
  const b = await newVidUser(playwright, baseURL!, "story-own-b");
  const [mine] = await images(b, 1);
  const [theirs] = await images(a, 1);
  await expectProblem(await postStory(b, { scenes: scenesOf([mine, theirs]) }), 404, "NOT_FOUND");

  const plain = await seedGeneration(b.userId, null, { status: "succeeded", images: [{ position: 0, arcface: null }], faceMethod: "prompt_only" });
  const [img] = await vdb()<{ id: string }[]>`select id from generation_images where generation_id = ${plain.id}`;
  const body = await expectProblem(await postStory(b, { scenes: scenesOf([mine, { imageId: img.id }]) }), 422, "VALIDATION_FAILED");
  expect(body.errors).toEqual([{ path: "scenes.1.imageId", message: expect.stringContaining("without a character") }]);

  const anon = await playwright.request.newContext({ baseURL: baseURL!, extraHTTPHeaders: { Origin: baseURL! } });
  expect((await anon.post("/api/v1/videos/story", { data: { scenes: scenesOf([mine, mine]) } })).status()).toBe(401);
  await anon.dispose();
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${b.userId}`;
  expect(n).toBe(0);
});

test("idempotency: a replay is 200 with the same story, and one key space is shared with animate", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-idem");
  const imgs = await images(u, 2);
  const key = randomUUID();
  const first = await createStory(u, { scenes: scenesOf(imgs) }, { "Idempotency-Key": key });
  expect(first.status(), await first.text()).toBe(202);
  const again = await postStory(u, { scenes: scenesOf([imgs[1], imgs[0]]) }, { "Idempotency-Key": key });
  expect(again.status()).toBe(200);
  expect(((await again.json()) as ApiStoryVideo).id).toBe(((await first.json()) as ApiStoryVideo).id);

  const animateKey = randomUUID();
  const anim = await createVideo(u, {}, { "Idempotency-Key": animateKey });
  expect(anim.status(), await anim.text()).toBe(202);
  const replay = await postStory(u, { scenes: scenesOf(imgs) }, { "Idempotency-Key": animateKey });
  expect(replay.status()).toBe(200);
  expect((await replay.json()) as ApiStoryVideo).toMatchObject({ id: (await anim.json()).id, kind: "animate", story: null });
});

test("a 6-scene story counts as one video: story + animate fill the 2 active slots, the next is 429", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-caps");
  const imgs = await images(u, 2);
  const six = scenesOf([...imgs, ...imgs, ...imgs]);
  expect((await createStory(u, { scenes: six })).status()).toBe(202);
  expect((await createVideo(u)).status()).toBe(202);
  await expectProblem(await postStory(u, { scenes: six }), 429, "USER_QUEUE_LIMIT");
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  expect(n).toBe(2);
});

test("cancel a queued story, see it in the list, character delete retires a waiting generate_story job", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-life");
  const imgs = await images(u, 2);
  const s = (await (await createStory(u, { scenes: scenesOf(imgs) })).json()) as ApiStoryVideo;
  const c = await u.ctx.post(`/api/v1/videos/${s.id}/cancel`);
  expect(c.status(), await c.text()).toBe(200);
  expect(await jobOf(s.id)).toMatchObject({ status: "failed", last_error: "canceled by user" });
  const list = (await (await u.ctx.get("/api/v1/videos")).json()) as { data: ApiStoryVideo[] };
  expect(list.data.find((v) => v.id === s.id)).toMatchObject({ kind: "story", status: "canceled", story: { voice: null } });

  const t = (await (await createStory(u, { scenes: scenesOf(imgs) })).json()) as ApiStoryVideo;
  const job = (await jobOf(t.id))!;
  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}`)).status()).toBe(204);
  const [j] = await vdb()<{ status: string; last_error: string }[]>`select status, last_error from jobs where id = ${job.id}`;
  expect(j).toEqual({ status: "failed", last_error: "character deleted" });
});

test("a deleted scene image reads null ids and no thumbnail; the rest stay", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-gone");
  const imgs = await images(u, 2);
  const s = (await (await createStory(u, { scenes: scenesOf(imgs) })).json()) as ApiStoryVideo;
  await vdb()`delete from generation_images where id = ${imgs[1].imageId}`;
  const v = (await (await u.ctx.get(`/api/v1/videos/${s.id}`)).json()) as ApiStoryVideo;
  expect(v.story!.scenes[0]).toMatchObject({ imageId: imgs[0].imageId, generationId: imgs[0].generationId });
  expect(v.story!.scenes[1]).toEqual({ generationId: null, imageId: null, motion: "scene 2 moves", camera: "auto", thumbnailUrl: null, seq: 0, join: "cut", place: "" });
});

test("long story: 36 scenes and a 2500-character voiceover are 202 (163 s); sequences, places, joins and the look are stored", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-long");
  const imgs = await images(u, 2);
  // 3 sequences of 12; the 2nd sequence's scenes continue inside it, the 3rd picks nothing (defaults).
  const scenes = Array.from({ length: 36 }, (_, i) => {
    const seq = Math.floor(i / 12);
    const base = { imageId: imgs[i % 2].imageId, motion: `scene ${i + 1} moves`, seq, place: ["a kitchen", "a rainy street", ""][seq] };
    return seq === 1 && i % 12 !== 0 ? { ...base, join: "continue" } : base;
  });
  const script = "Ada walks on. ".repeat(179).slice(0, 2500).padEnd(2500, "a");
  const res = await createStory(u, { scenes, script, voice: "en_us_female", look: { style: "  cinematic, natural light  ", outfit: "" } });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiStoryVideo;
  expect(v).toMatchObject({ durationS: 163, prompt: script, story: { coherency: null } });
  expect(v.story!.scenes).toHaveLength(36);
  const joins = v.story!.scenes.map((s) => s.join);
  // Scene 1 cut; inside sequence 0 the default cut; a new sequence dissolves by default; sequence 1 continues.
  expect(joins.slice(0, 13)).toEqual([...Array(12).fill("cut"), "dissolve"]);
  expect(joins.slice(13, 24)).toEqual(Array(11).fill("continue"));
  expect(joins.slice(24)).toEqual(["dissolve", ...Array(11).fill("cut")]);
  expect(v.story!.scenes.map((s) => s.place)).toEqual([...Array(12).fill("a kitchen"), ...Array(12).fill("a rainy street"), ...Array(12).fill("")]);
  const [row] = await vdb()<{ settings: unknown; duration_s: number }[]>`select settings, duration_s from videos where id = ${v.id}`;
  // The look is trimmed and blank keys are dropped.
  expect(row).toEqual({ settings: { v: 1, camera: "auto", look: { style: "cinematic, natural light" } }, duration_s: 163 });
  // Free the reserve at once (no worker runs it).
  expect((await u.ctx.post(`/api/v1/videos/${v.id}/cancel`)).status()).toBe(200);
});

test("legacy rows read seq 0 and dissolves; a stored coherency report passes through", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-legacy");
  const imgs = await images(u, 2);
  const s = (await (await createStory(u, { scenes: scenesOf([...imgs, imgs[0]]) })).json()) as ApiStoryVideo;
  // A row the old web wrote: no seq, join or place.
  const old = [...imgs, imgs[0]].map((im, i) => ({ generationId: im.generationId, imageId: im.imageId, motion: `m${i}`, camera: "auto" }));
  const coherency = {
    v: 1,
    score: 82,
    identity: 0.71,
    weak: 1,
    scenes: [
      { status: "ok", tries: 1, face: 0.62, flicker: 0.02, frozen: false, black: false, join: "cut", seam: null },
      { status: "weak", tries: 2, face: 0.41, flicker: 0.04, frozen: false, black: false, join: "dissolve", seam: 6.4 },
      { status: "ok", tries: 1, face: null, flicker: 0, frozen: false, black: false, join: "dissolve", seam: 3.1 },
    ],
  };
  await vdb()`update videos set scenes = ${vdb().json(old)}, coherency = ${vdb().json(coherency)} where id = ${s.id}`;
  const v = (await (await u.ctx.get(`/api/v1/videos/${s.id}`)).json()) as ApiStoryVideo;
  expect(v.story!.scenes.map((x) => [x.seq, x.join, x.place])).toEqual([
    [0, "cut", ""],
    [0, "dissolve", ""],
    [0, "dissolve", ""],
  ]);
  expect(v.story!.coherency).toEqual(coherency);
  // The CHECK: coherency only on story rows, and always an object.
  await expect(vdb()`update videos set coherency = '[]'::jsonb where id = ${s.id}`).rejects.toThrow(/videos_coherency_check/);
});
