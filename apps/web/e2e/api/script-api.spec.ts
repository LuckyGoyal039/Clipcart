/**
 * Story script API (kind "script"): POST /api/v1/videos/script turns a pasted story into a video plan (one scene per
 * line, a keyframe per camera setup, a voice per character) and POST /api/v1/videos/script/portraits makes AI cast
 * portraits. The shape, the stored plan and keyframes, the body and story rules (422 with the line), the cast rules
 * (every on-screen character, a picture each), ownership (404), idempotency, one script at a time (429), cancel (the
 * keyframes too), delete (the keyframes too), keyframes hidden from the generations list, the character-delete 409,
 * and the list's prompt preview. Needs GENERATION_ENABLED and VIDEO_ENABLED and a DB with 0021. Every created job
 * (the video's and its keyframes') is parked at once, so no live worker runs it.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { seedGeneration } from "../support/seed";
import { cleanupVidUsers, newVidUser, parkJob, seedImage, vdb, type VidUser } from "../support/videos";

test.afterAll(cleanupVidUsers);

type ApiScriptVideo = {
  id: string;
  kind: string;
  status: string;
  prompt: string;
  durationS: number;
  aspect: string;
  characterId: string | null;
  source: { kind: string; generationId: string | null; imageId: string | null; photoId: string | null };
  story: unknown;
  talking: unknown;
  script: {
    cast: { name: string; description: string; gender: string; voice: string; voiceLabel: string; characterId: string | null; thumbnailUrl: string | null }[];
    narrator: { voice: string; voiceLabel: string } | null;
    places: string[];
    scenes: number;
    setups: number;
    cut: { line: number; lines: number } | null;
    pictures: { done: number; total: number };
    voices: { done: number; total: number } | null;
    scenesDone: { done: number; total: number };
    lipsync: { synced: number; plain: number; none: number };
    score: number | null;
    weak: number;
  } | null;
};

const STORY = ["@ a small kitchen", "ANNA (a young woman): Good morning.", "BEN (an old man): Morning, Anna.", "Anna pours the coffee."].join("\n");

/** Anna: one of the user's generated images; Ben: the user's character's accepted photo. */
async function castOf(u: VidUser) {
  const img = await seedImage(u, "anna portrait");
  return [
    { key: "anna", description: "a young woman", gender: "female", voice: "en_us_female", image: { kind: "generation_image", ...img } },
    { key: "ben", description: "an old man", gender: "male", voice: "en_us_male", image: { kind: "character_photo", characterId: u.charId, photoId: u.photoId } },
  ];
}

/** Park a script video's job and its keyframe jobs (no live worker may run them). */
async function parkScript(videoId: string) {
  await parkJob(videoId);
  await vdb()`update jobs set run_after = now() + interval '1 day'
    where type = 'generate' and status = 'waiting'
      and payload->>'generationId' in (select id::text from generations where pack_id = ${videoId} and pack_name = 'video:scenes')`;
}

function postScript(u: VidUser, data: Record<string, unknown>, headers: Record<string, string> = {}) {
  return u.ctx.post("/api/v1/videos/script", { data, headers });
}

async function createScript(u: VidUser, data: Record<string, unknown>, headers: Record<string, string> = {}): Promise<APIResponse> {
  const res = await postScript(u, data, headers);
  if (res.status() === 202 || res.status() === 200) await parkScript((await res.json()).id);
  return res;
}

async function parkPack(packId: string) {
  await vdb()`update jobs set run_after = now() + interval '1 day'
    where type = 'generate' and status = 'waiting' and payload->>'generationId' in (select id::text from generations where pack_id = ${packId})`;
}

test("create: 202, no character, the plan, a keyframe per setup and a generate_story job (3 attempts)", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "script-basic");
  const cast = await castOf(u);
  const res = await createScript(u, { story: STORY, cast, narrator: { voice: "en_narrator" }, style: " cinematic " });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiScriptVideo;
  expect(res.headers()["location"]).toBe(`/api/v1/videos/${v.id}`);
  expect(v).toMatchObject({ kind: "script", status: "queued", characterId: null, prompt: STORY, durationS: 14, aspect: "landscape", story: null, talking: null });
  expect(v.source).toMatchObject({ kind: "generation_image", imageId: null, photoId: null });
  expect(v.script).toMatchObject({
    narrator: { voice: "en_narrator", voiceLabel: "Narrator" },
    places: ["a small kitchen"],
    scenes: 3,
    setups: 3,
    cut: null,
    pictures: { done: 0, total: 3 },
    voices: null,
    scenesDone: { done: 0, total: 3 },
    lipsync: { synced: 0, plain: 0, none: 0 },
    score: null,
  });
  expect(v.script!.cast.map((c) => [c.name, c.gender, c.voice, c.characterId])).toEqual([
    ["Anna", "female", "en_us_female", null],
    ["Ben", "male", "en_us_male", u.charId],
  ]);
  for (const c of v.script!.cast) expect(c.thumbnailUrl).toBeTruthy();

  const [row] = await vdb()<{ character_id: string | null; source_storage_key: string | null; source_generation_id: string; voice: string | null; scenes: unknown; settings: { script: Record<string, unknown> } }[]>`
    select character_id, source_storage_key, source_generation_id, voice, scenes, settings from videos where id = ${v.id}`;
  expect(row).toMatchObject({ character_id: null, source_storage_key: null, voice: "en_narrator" });
  expect(row.scenes).toEqual([
    { line: 2, kind: "dialogue", speaker: 0, text: "Good morning.", direction: "", place: 0, shot: "single", setup: 0, cast: [0] },
    { line: 3, kind: "dialogue", speaker: 1, text: "Morning, Anna.", direction: "", place: 0, shot: "single", setup: 1, cast: [1] },
    { line: 4, kind: "action", speaker: null, text: "Anna pours the coffee.", direction: "", place: 0, shot: "wide", setup: 2, cast: [0] },
  ]);
  const s = row.settings.script as { setups: { generationId: string; shot: string; place: number; cast: number[] }[]; style: string; plannedCut: unknown; cast: unknown[] };
  expect(s).toMatchObject({ v: 1, aspect: "landscape", style: "cinematic", places: ["a small kitchen"], narrator: { voice: "en_narrator" }, plannedCut: null });
  expect(s.cast).toEqual([
    { name: "Anna", description: "a young woman", gender: "female", voice: "en_us_female", image: cast[0].image },
    { name: "Ben", description: "an old man", gender: "male", voice: "en_us_male", image: cast[1].image },
  ]);
  expect(s.setups.map((x) => [x.shot, x.place, x.cast])).toEqual([
    ["single", 0, [0]],
    ["single", 0, [1]],
    ["wide", 0, [0]],
  ]);
  expect(row.source_generation_id).toBe(s.setups[0].generationId);

  // The keyframes: pack_id = the video, InstantID from a picked image (referenceImageId) or from the character, prompt_only for the wide.
  const frames = await vdb()<{ id: string; character_id: string | null; face_method: string; pack_name: string; prompt: string; settings: { referenceImageId?: string; width: number; height: number } }[]>`
    select id, character_id, face_method, pack_name, prompt, settings from generations where pack_id = ${v.id} order by created_at, id`;
  expect(frames.map((f) => f.id)).toEqual(s.setups.map((x) => x.generationId));
  expect(frames.map((f) => [f.character_id, f.face_method, f.pack_name])).toEqual([
    [null, "instantid", "video:scenes"],
    [u.charId, "instantid", "video:scenes"],
    [null, "prompt_only", "video:scenes"],
  ]);
  expect(frames[0].settings.referenceImageId).toBe((cast[0].image as { imageId: string }).imageId);
  expect(frames[0].settings).toMatchObject({ width: 1216, height: 768 });
  expect(frames[0].prompt).toContain("a young woman");
  expect(frames[0].prompt).toContain("a small kitchen");
  expect(frames[2].prompt).toContain("Anna pours the coffee.");
  expect(frames[2].prompt).toContain("cinematic");
  const kfJobs = await vdb()<{ status: string; due_s: number }[]>`
    select status, extract(epoch from (run_after - created_at))::int as due_s from jobs
     where type = 'generate' and payload->>'generationId' in (select id::text from generations where pack_id = ${v.id})`;
  expect(kfJobs).toHaveLength(3);

  const [job] = await vdb()<{ type: string; payload: unknown; max_attempts: number }[]>`
    select type, payload, max_attempts from jobs where type = 'generate_story' and payload->>'videoId' = ${v.id}`;
  expect(job).toEqual({ type: "generate_story", payload: { videoId: v.id, characterId: null }, max_attempts: 3 });

  // Keyframes never show in the user's generations (feed, gallery, pickers, character page) and never use the image cap.
  const list = await (await u.ctx.get("/api/v1/generations?limit=50")).json();
  expect(list.data.map((g: { id: string }) => g.id)).not.toEqual(expect.arrayContaining([frames[0].id]));
  const byChar = await (await u.ctx.get(`/api/v1/generations?limit=50&characterId=${u.charId}`)).json();
  expect(byChar.data.some((g: { id: string }) => frames.some((f) => f.id === g.id))).toBe(false);

  expect((await u.ctx.post(`/api/v1/videos/${v.id}/cancel`)).status()).toBe(200);
});

test("no narrator: action lines stay silent; a portrait aspect picks a tall keyframe", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "script-plain");
  const res = await createScript(u, { story: STORY, cast: await castOf(u), aspect: "portrait" });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiScriptVideo;
  expect(v).toMatchObject({ aspect: "portrait", script: { narrator: null } });
  const [row] = await vdb()<{ voice: string | null }[]>`select voice from videos where id = ${v.id}`;
  expect(row.voice).toBeNull();
  const [f] = await vdb()<{ settings: { width: number; height: number } }[]>`select settings from generations where pack_id = ${v.id} limit 1`;
  expect(f.settings).toMatchObject({ width: 768, height: 1216 });
  expect((await u.ctx.post(`/api/v1/videos/${v.id}/cancel`)).status()).toBe(200);
});

test("422: story problems carry their line; the cast must name exactly the on-screen characters, each with a picture", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "script-bad");
  const cast = await castOf(u);
  const nonEnglish = await expectProblem(await postScript(u, { story: "ANNA: Hello.\nBEN: Привет.", cast }), 422, "VALIDATION_FAILED");
  expect(nonEnglish.errors).toEqual([{ path: "story", message: "Line 2: English only for now: the voices cannot read this line." }]);
  const missing = await expectProblem(await postScript(u, { story: STORY, cast: cast.slice(0, 1) }), 422, "VALIDATION_FAILED");
  expect(missing.errors).toEqual([{ path: "cast", message: "Add Ben to the cast." }]);
  const unknown = await expectProblem(await postScript(u, { story: STORY, cast: [...cast, { ...cast[0], key: "zed" }] }), 422, "VALIDATION_FAILED");
  expect(unknown.errors).toContainEqual({ path: "cast.2.key", message: "This character is not in the story." });
  const noPic = await expectProblem(await postScript(u, { story: STORY, cast: [cast[0], { ...cast[1], image: null }] }), 422, "VALIDATION_FAILED");
  expect(noPic.errors).toEqual([{ path: "cast.1.image", message: "Make or pick a picture for Ben first." }]);
  const bad: [string, Record<string, unknown>][] = [
    ["no story", { cast }],
    ["empty story", { story: "", cast }],
    ["30001 code points", { story: "a".repeat(30001) }],
    ["unknown voice", { story: STORY, cast: [{ ...cast[0], voice: "zira" }, cast[1]] }],
    ["unknown gender", { story: STORY, cast: [{ ...cast[0], gender: "x" }, cast[1]] }],
    ["source aspect", { story: STORY, cast, aspect: "source" }],
    ["201-char description", { story: STORY, cast: [{ ...cast[0], description: "d".repeat(201) }, cast[1]] }],
    ["201-char style", { story: STORY, cast, style: "s".repeat(201) }],
    ["bad image ref", { story: STORY, cast: [{ ...cast[0], image: { kind: "generation_image", imageId: randomUUID() } }, cast[1]] }],
    ["extra field", { story: STORY, cast, scenes: [] }],
    ["blank story", { story: "  \n\n " }],
  ];
  for (const [label, data] of bad) {
    const res = await postScript(u, data);
    expect(res.status(), `${label}: ${await res.text()}`).toBe(422);
  }
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  expect(n).toBe(0);
  const [{ g }] = await vdb()<{ g: number }[]>`select count(*)::int as g from generations where user_id = ${u.userId} and pack_name = 'video:scenes'`;
  expect(g).toBe(0);
});

test("ownership: another user's image or photo is 404, a photo not accepted is 422, signed out is 401", async ({ playwright, baseURL }) => {
  const a = await newVidUser(playwright, baseURL!, "script-own-a");
  const b = await newVidUser(playwright, baseURL!, "script-own-b");
  const cast = await castOf(b);
  const theirs = await seedImage(a, "not yours");
  await expectProblem(await postScript(b, { story: STORY, cast: [{ ...cast[0], image: { kind: "generation_image", ...theirs } }, cast[1]] }), 404, "NOT_FOUND");
  await expectProblem(
    await postScript(b, { story: STORY, cast: [cast[0], { ...cast[1], image: { kind: "character_photo", characterId: a.charId, photoId: a.photoId } }] }),
    404,
    "NOT_FOUND",
  );
  // A generation id that is not the image's own is 404 too.
  const other = await seedImage(b, "other");
  await expectProblem(
    await postScript(b, { story: STORY, cast: [{ ...cast[0], image: { kind: "generation_image", generationId: other.generationId, imageId: (cast[0].image as { imageId: string }).imageId } }, cast[1]] }),
    404,
    "NOT_FOUND",
  );
  const pending = randomUUID();
  await vdb()`insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status)
    values (${pending}, ${b.charId}, ${`u/${b.userId}/c/${b.charId}/photos/${pending}.webp`}, 'image/webp', 100, 'analyzing')`;
  const notReady = await expectProblem(
    await postScript(b, { story: STORY, cast: [cast[0], { ...cast[1], image: { kind: "character_photo", characterId: b.charId, photoId: pending } }] }),
    422,
    "VALIDATION_FAILED",
  );
  expect(notReady.errors).toEqual([{ path: "cast.1.image", message: expect.stringContaining("Ben") }]);
  const anon = await playwright.request.newContext({ baseURL: baseURL!, extraHTTPHeaders: { Origin: baseURL! } });
  expect((await anon.post("/api/v1/videos/script", { data: { story: STORY } })).status()).toBe(401);
  expect((await anon.post("/api/v1/videos/script/portraits", { data: { cast: [{ name: "Anna", gender: "female" }] } })).status()).toBe(401);
  await anon.dispose();
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${b.userId}`;
  expect(n).toBe(0);
});

test("idempotency, one script at a time (429), cancel takes the keyframes, delete removes them", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "script-flow");
  const cast = await castOf(u);
  const key = randomUUID();
  const first = await createScript(u, { story: STORY, cast }, { "Idempotency-Key": key });
  expect(first.status(), await first.text()).toBe(202);
  const v = (await first.json()) as ApiScriptVideo;
  const again = await postScript(u, { story: "ANNA: Something else.", cast: cast.slice(0, 1) }, { "Idempotency-Key": key });
  expect(again.status()).toBe(200);
  expect(((await again.json()) as ApiScriptVideo).id).toBe(v.id);
  const [{ kf }] = await vdb()<{ kf: number }[]>`select count(*)::int as kf from generations where pack_id = ${v.id}`;
  expect(kf).toBe(3);

  // A second script while one is queued: 429 (an animate video is still fine).
  const second = await expectProblem(await postScript(u, { story: STORY, cast }), 429, "USER_QUEUE_LIMIT");
  expect(second.detail).toContain("story video");

  // Cancel: the video and its waiting keyframes.
  const c = await u.ctx.post(`/api/v1/videos/${v.id}/cancel`);
  expect(c.status(), await c.text()).toBe(200);
  const frames = await vdb()<{ status: string }[]>`select status from generations where pack_id = ${v.id}`;
  expect(frames.map((f) => f.status)).toEqual(["canceled", "canceled", "canceled"]);
  const jobs = await vdb()<{ status: string; last_error: string }[]>`
    select status, last_error from jobs where type = 'generate' and payload->>'generationId' in (select id::text from generations where pack_id = ${v.id})`;
  expect(jobs.every((j) => j.status === "failed" && j.last_error === "video canceled")).toBe(true);

  // Now a new one is allowed; delete the canceled one: its keyframes go too.
  const next = await createScript(u, { story: STORY, cast });
  expect(next.status(), await next.text()).toBe(202);
  expect((await u.ctx.delete(`/api/v1/videos/${v.id}`)).status()).toBe(204);
  const [{ left }] = await vdb()<{ left: number }[]>`select count(*)::int as left from generations where pack_id = ${v.id}`;
  expect(left).toBe(0);
  expect((await u.ctx.post(`/api/v1/videos/${((await next.json()) as ApiScriptVideo).id}/cancel`)).status()).toBe(200);
});

test("a character cast in a queued script cannot be deleted (409); the list shows the story's start", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "script-char");
  const cast = await castOf(u);
  const long = `${STORY}\n${"Anna looks out of the window at the quiet street below.\n".repeat(10)}`;
  const res = await createScript(u, { story: long, cast });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiScriptVideo;
  expect(v.prompt).toBe(long.trimEnd());
  await expectProblem(await u.ctx.delete(`/api/v1/characters/${u.charId}`), 409, "CHARACTER_BUSY");

  const list = await (await u.ctx.get("/api/v1/videos?limit=10")).json();
  const item = list.data.find((x: ApiScriptVideo) => x.id === v.id) as ApiScriptVideo;
  expect([...item.prompt].length).toBeLessThanOrEqual(301);
  expect(item.prompt.endsWith("…")).toBe(true);
  expect(item.script!.cast).toHaveLength(2);

  expect((await u.ctx.post(`/api/v1/videos/${v.id}/cancel`)).status()).toBe(200);
  // Once canceled the character can go; the script row stays (no character to cascade from).
  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}`)).status()).toBe(204);
  const after = (await (await u.ctx.get(`/api/v1/videos/${v.id}`)).json()) as ApiScriptVideo;
  expect(after.script!.cast[1]).toMatchObject({ name: "Ben", characterId: u.charId, thumbnailUrl: null });
});

test("a story with no names is all narration on wide shots; a 12-minute story is cut with no warning", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "script-cut");
  const plain = await createScript(u, { story: "The sun rises over the hills.\nBirds sing.", narrator: { voice: "en_narrator" } });
  expect(plain.status(), await plain.text()).toBe(202);
  const p = (await plain.json()) as ApiScriptVideo;
  expect(p.script).toMatchObject({ cast: [], scenes: 2, setups: 2, cut: null });
  expect((await u.ctx.post(`/api/v1/videos/${p.id}/cancel`)).status()).toBe(200);

  // One speaker, 60 long lines of about 19 s each: the plan stops before 720 s.
  const img = await seedImage(u, "anna");
  const line = `ANNA: ${"Word ".repeat(50).trim()}.`;
  const story = Array.from({ length: 60 }, () => line).join("\n");
  const res = await createScript(u, {
    story,
    cast: [{ key: "anna", description: "", gender: "neutral", voice: "en_us_female", image: { kind: "generation_image", ...img } }],
  });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiScriptVideo;
  expect(v.durationS).toBeLessThanOrEqual(720);
  expect(v.durationS).toBeGreaterThan(700);
  expect(v.script!.cut).toEqual({ line: v.script!.scenes + 1, lines: 60 });
  // One speaker in one place: a single setup, reused by every scene.
  expect(v.script!.setups).toBe(1);
  expect((await u.ctx.post(`/api/v1/videos/${v.id}/cancel`)).status()).toBe(200);
});

test("portraits: one prompt_only image per member in a video:cast pack, no character, outside the one-pack rule", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "script-portraits");
  const res = await u.ctx.post("/api/v1/videos/script/portraits", {
    data: {
      cast: [
        { name: "Anna", description: "a young woman with red hair", gender: "female" },
        { name: "Zed", gender: "neutral" },
      ],
      style: "cinematic",
    },
  });
  expect(res.status(), await res.text()).toBe(202);
  const body = (await res.json()) as { packId: string; generations: { id: string; prompt: string; characterId: string | null }[] };
  await parkPack(body.packId);
  expect(body.generations.map((g) => g.prompt)).toEqual([
    "portrait photo of a young woman with red hair, woman, head and shoulders, neutral expression, looking at camera, soft plain background, cinematic",
    "portrait photo of a person, person, head and shoulders, neutral expression, looking at camera, soft plain background, cinematic",
  ]);
  const rows = await vdb()<{ character_id: string | null; face_method: string; pack_name: string }[]>`
    select character_id, face_method, pack_name from generations where pack_id = ${body.packId}`;
  expect(rows).toEqual([
    { character_id: null, face_method: "prompt_only", pack_name: "video:cast" },
    { character_id: null, face_method: "prompt_only", pack_name: "video:cast" },
  ]);
  // A re-roll while the first set is still queued: never 429 on the one-pack rule.
  const reroll = await u.ctx.post("/api/v1/videos/script/portraits", { data: { cast: [{ name: "Anna", description: "a young woman", gender: "female" }] } });
  expect(reroll.status(), await reroll.text()).toBe(202);
  await parkPack(((await reroll.json()) as { packId: string }).packId);
  // ...and a storyboard pack is still allowed next to them (cast portraits never hold the one-pack slot).
  const board = await u.ctx.post("/api/v1/packs/storyboard", {
    data: { characterId: u.charId, scenes: [{ line: "she smiles" }, { line: "she waves" }] },
  });
  expect(board.status(), await board.text()).toBe(202);
  await parkPack(((await board.json()) as { packId: string }).packId);
  for (const bad of [{ cast: [] }, { cast: [{ name: "", gender: "female" }] }, { cast: [{ name: "A", gender: "x" }] }, { cast: Array.from({ length: 9 }, () => ({ name: "A", gender: "male" })) }]) {
    expect((await u.ctx.post("/api/v1/videos/script/portraits", { data: bad })).status()).toBe(422);
  }
  // A characterless generated image is a valid cast picture.
  const plainGen = await seedGeneration(u.userId, null, { status: "succeeded", images: [{ position: 0, arcface: null }], faceMethod: "prompt_only" });
  const [img] = await vdb()<{ id: string }[]>`select id from generation_images where generation_id = ${plainGen.id}`;
  const v = await createScript(u, {
    story: "ANNA: Hi.",
    cast: [{ key: "anna", description: "", gender: "female", voice: "en_us_female", image: { kind: "generation_image", generationId: plainGen.id, imageId: img.id } }],
  });
  expect(v.status(), await v.text()).toBe(202);
  expect((await u.ctx.post(`/api/v1/videos/${((await v.json()) as ApiScriptVideo).id}/cancel`)).status()).toBe(200);
});
