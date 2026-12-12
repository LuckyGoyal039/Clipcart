/**
 * Story API (story mode): POST /api/v1/videos/story joins 2-6 of the user's character images into one video, with
 * an optional voiceover. The shape, the length rule, the body rules, ownership (404) and images made without a
 * character (422 at scenes.<i>.imageId), idempotency shared with the other kinds, the caps (a story counts as one
 * video), cancel, the list and character delete. Needs a server with GENERATION_ENABLED and VIDEO_ENABLED on, and a
 * DB with the story migration. Every created job is parked (support/videos.ts), so no live worker runs it.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { seedGeneration } from "../support/seed";
import { cleanupVidUsers, createVideo, jobOf, newVidUser, parkJob, seedImage, vdb, type VidUser } from "../support/videos";

test.afterAll(cleanupVidUsers);

type StoryScene = { generationId: string | null; imageId: string | null; motion: string; camera: string; thumbnailUrl: string | null };
type ApiStoryVideo = {
  id: string;
  kind: string;
  status: string;
  prompt: string;
  durationS: number;
  source: { kind: string; generationId: string | null; imageId: string | null };
  talking: unknown;
  story: { scenes: StoryScene[]; voice: string | null; voiceLabel: string | null; audioDurationMs: number | null; ttsEngine: string | null } | null;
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

test("create without a voiceover: 202, the story shape, 8 s for 2 scenes and a parked generate_story job", async ({ playwright, baseURL }) => {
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
    durationS: 8,
    talking: null,
    source: { kind: "generation_image", generationId: imgs[0].generationId, imageId: imgs[0].imageId },
    story: { voice: null, voiceLabel: null, audioDurationMs: null, ttsEngine: null },
  });
  expect(v.story!.scenes.map((s) => [s.generationId, s.imageId, s.motion, s.camera])).toEqual([
    [imgs[0].generationId, imgs[0].imageId, "scene 1 moves", "dolly_in"],
    [imgs[1].generationId, imgs[1].imageId, "scene 2 moves", "auto"],
  ]);
  for (const s of v.story!.scenes) expect(s.thumbnailUrl).toBeTruthy();

  const [job] = await vdb()<{ type: string; payload: unknown }[]>`select type, payload from jobs where id = ${(await jobOf(v.id))!.id}`;
  expect(job).toEqual({ type: "generate_story", payload: { videoId: v.id, characterId: u.charId } });
  const [row] = await vdb()<{ scenes: unknown; voice: string | null; kind: string }[]>`select scenes, voice, kind from videos where id = ${v.id}`;
  expect(row).toEqual({
    kind: "story",
    voice: null,
    scenes: [
      { generationId: imgs[0].generationId, imageId: imgs[0].imageId, motion: "scene 1 moves", camera: "dolly_in" },
      { generationId: imgs[1].generationId, imageId: imgs[1].imageId, motion: "scene 2 moves", camera: "auto" },
    ],
  });
});

test("create with a voiceover: the script is the prompt, the voice is kept, 6 scenes are 22 s", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-voice");
  const imgs = await images(u, 3);
  const script = "Ada wakes early and walks to the park.";
  const res = await createStory(u, { scenes: scenesOf([...imgs, ...imgs]), script, voice: "en_us_male" });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiStoryVideo;
  expect(v).toMatchObject({ kind: "story", prompt: script, durationS: 22, story: { voice: "en_us_male", voiceLabel: "Male" } });
  expect(v.story!.scenes).toHaveLength(6);
  // An empty script is the same as none.
  const none = await createStory(u, { scenes: scenesOf(imgs), script: "" });
  expect(none.status(), await none.text()).toBe(202);
  expect((await none.json()) as ApiStoryVideo).toMatchObject({ prompt: "", durationS: 12, story: { voice: null } });
});

test("422: scene count, motion, camera, voiceover rules and strictness; nothing is stored", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "story-bad");
  const imgs = await images(u, 2);
  const ok = scenesOf(imgs);
  const bad: [string, Record<string, unknown>][] = [
    ["no scenes", {}],
    ["one scene", { scenes: ok.slice(0, 1) }],
    ["seven scenes", { scenes: [...ok, ...ok, ...ok, ok[0]] }],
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
    ["501 code points", { scenes: ok, script: "a".repeat(501), voice: "en_us_female" }],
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
  expect(v.story!.scenes[1]).toEqual({ generationId: null, imageId: null, motion: "scene 2 moves", camera: "auto", thumbnailUrl: null });
});
