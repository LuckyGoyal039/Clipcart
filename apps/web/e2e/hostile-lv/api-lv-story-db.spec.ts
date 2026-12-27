/**
 * Hostile round, long story (web half, server + DB): the 0020 CHECKs against everything the Python worker writes
 * (clipcart_local.story_job: the empty live report at job start, the per-scene report, the final one with its score,
 * duration_s = the real length rounded up and clamped to 2..180, the voiceover in `prompt`), astral characters at
 * every limit through the API and into Postgres (code points everywhere), and tampered rows that must never 500.
 * Needs GENERATION_ENABLED and VIDEO_ENABLED and a DB with 0020. Every created job is parked; no worker runs.
 */
import { expect, test, type APIResponse } from "@playwright/test";
import { cleanupVidUsers, newVidUser, parkJob, seedImage, seedVideo, vdb, type VidUser } from "../support/videos";

test.afterAll(cleanupVidUsers);

const EMOJI = "\u{1F600}";

type ApiStory = {
  id: string;
  status: string;
  prompt: string;
  durationS: number;
  story: {
    scenes: { generationId: string | null; imageId: string | null; motion: string; camera: string; seq: number; join: string; place: string }[];
    coherency: { v: number; score: number | null; identity: number | null; weak: number; scenes: Record<string, unknown>[] } | null;
  } | null;
};

async function twoImages(u: VidUser) {
  return [await seedImage(u, "scene 1"), await seedImage(u, "scene 2")];
}

async function createStory(u: VidUser, data: Record<string, unknown>): Promise<APIResponse> {
  const res = await u.ctx.post("/api/v1/videos/story", { data });
  if (res.status() === 202 || res.status() === 200) await parkJob((await res.json()).id);
  return res;
}

async function getStory(u: VidUser, id: string): Promise<ApiStory> {
  const res = await u.ctx.get(`/api/v1/videos/${id}`);
  expect(res.status(), await res.text()).toBe(200);
  return res.json();
}

/** One scene of the report exactly as coherency.SceneResult.to_json writes it. */
const scene = (i: number, status = "ok") => ({
  status,
  tries: status === "fallback" ? 3 : 1,
  face: status === "fallback" ? null : 0.512,
  flicker: 0.013,
  frozen: false,
  black: false,
  join: i === 0 ? "cut" : i % 12 === 0 ? "dissolve" : i % 3 === 0 ? "continue" : "cut",
  seam: i === 0 ? null : 4.125,
});

test("0020 CHECKs accept every report and length the worker writes, and refuse the out-of-range ones", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "lvh-checks");
  const imgs = await twoImages(u);
  const res = await createStory(u, { scenes: imgs.map((im, i) => ({ imageId: im.imageId, motion: `scene ${i + 1}` })) });
  expect(res.status(), await res.text()).toBe(202);
  const id = ((await res.json()) as ApiStory).id;
  const sql = vdb();

  // Job start (story_job: coherency_json([], None, final=False)), before any scene is checked.
  const start = { v: 1, score: null, identity: null, weak: 0, scenes: [] };
  await sql`update videos set coherency = ${sql.json(start)} where id = ${id}`;
  // The API must not 500 and must pass the empty report through (scene 1 of n while it renders).
  expect((await getStory(u, id)).story!.coherency).toEqual(start);

  // The live report after 35 scenes, then the final one for 36 scenes (weak counts every non-ok scene).
  const live = { v: 1, score: null, identity: 0.734, weak: 2, scenes: Array.from({ length: 35 }, (_, i) => scene(i, i === 7 ? "weak" : i === 20 ? "fallback" : "ok")) };
  await sql`update videos set coherency = ${sql.json(live)} where id = ${id}`;
  const fin = { ...live, score: 0, identity: -0.25, scenes: [...live.scenes, scene(35)] };
  await sql`update videos set coherency = ${sql.json(fin)} where id = ${id}`;
  const fin100 = { ...fin, score: 100, identity: null };
  await sql`update videos set coherency = ${sql.json(fin100)} where id = ${id}`;
  // The finish SQL casts a json string (FINISH_STORY_SQL: %(coherency)s::jsonb): the same text form must cast.
  // ::text first, as psycopg sends the worker's json.dumps string: postgres.js would JSON-encode a bare string again.
  await sql`update videos set coherency = ${JSON.stringify(fin)}::text::jsonb where id = ${id}`;
  expect((await getStory(u, id)).story!.coherency!.scenes).toHaveLength(36);

  // Python's json.dumps writes NaN / Infinity for a non-finite float: jsonb refuses them (the finish would fail).
  // A pin for the worker side: no NaN may ever reach the report.
  await expect(sql`update videos set coherency = '{"v":1,"score":null,"identity":NaN,"weak":0,"scenes":[]}'::jsonb where id = ${id}`).rejects.toThrow();

  // duration_s: the worker writes ceil(real seconds) clamped to 2..180 (4309 frames = 179.5 s -> 180).
  await sql`update videos set duration_s = 180, duration_ms = 179542 where id = ${id}`;
  await sql`update videos set duration_s = 2 where id = ${id}`;
  await expect(sql`update videos set duration_s = 181 where id = ${id}`).rejects.toThrow(/videos_duration_s_check/);
  await expect(sql`update videos set duration_s = 1 where id = ${id}`).rejects.toThrow(/videos_duration_s_check/);

  // prompt (the voiceover): 0..2500 code points, counted like the API counts them (emoji = 1).
  const vo = "Hi " + EMOJI.repeat(2497);
  await sql`update videos set prompt = ${vo}, voice = 'en_us_female' where id = ${id}`;
  const [{ cp, units }] = await sql<{ cp: number; units: number }[]>`
    select char_length(prompt)::int as cp, (octet_length(convert_to(prompt, 'UTF8')))::int as units from videos where id = ${id}`;
  expect(cp).toBe(2500);
  expect(units).toBeGreaterThan(2500);
  await expect(sql`update videos set prompt = ${vo + EMOJI} where id = ${id}`).rejects.toThrow(/videos_prompt_check/);
  // A voiced story needs a voice; an unvoiced one an empty prompt (0017 kind_fields, unchanged by 0020).
  await expect(sql`update videos set voice = null where id = ${id}`).rejects.toThrow(/videos_kind_fields_check/);
  await sql`update videos set prompt = '', voice = null where id = ${id}`;

  // coherency only on story rows, and always an object.
  await expect(sql`update videos set coherency = '"text"'::jsonb where id = ${id}`).rejects.toThrow(/videos_coherency_check/);
  await expect(sql`update videos set coherency = 'null'::jsonb where id = ${id}`).rejects.toThrow(/videos_coherency_check/);
  const animate = await seedVideo(u, { status: "succeeded" });
  await expect(sql`update videos set coherency = '{}'::jsonb where id = ${animate}`).rejects.toThrow(/videos_coherency_check/);
  // An animate row keeps its old 1..10 s rule.
  await expect(sql`update videos set duration_s = 11 where id = ${animate}`).rejects.toThrow(/videos_duration_s_check/);

  expect((await u.ctx.post(`/api/v1/videos/${id}/cancel`)).status()).toBe(200);
});

test("astral characters at every limit go through the API and into Postgres unchanged (code points, not UTF-16)", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "lvh-emoji");
  const imgs = await twoImages(u);
  const motion = EMOJI.repeat(200);
  const place = EMOJI.repeat(200);
  const style = EMOJI.repeat(200);
  const script = "Hi " + EMOJI.repeat(2497);
  const res = await createStory(u, {
    scenes: [
      { imageId: imgs[0].imageId, motion, place },
      { imageId: imgs[1].imageId, motion: "she smiles", seq: 0, join: "continue" },
    ],
    look: { style },
    script,
    voice: "en_us_female",
  });
  expect(res.status(), await res.text()).toBe(202);
  const v = (await res.json()) as ApiStory;
  expect(v.prompt).toBe(script);
  expect(v.story!.scenes[0]).toMatchObject({ motion, place, seq: 0, join: "cut" });
  expect(v.story!.scenes[1]).toMatchObject({ seq: 0, join: "continue", place: "" });
  const [row] = await vdb()<{ cp: number; scenes: { motion: string; place: string }[]; settings: { look?: { style?: string } } }[]>`
    select char_length(prompt)::int as cp, scenes, settings from videos where id = ${v.id}`;
  expect(row.cp).toBe(2500);
  expect(row.scenes[0].motion).toBe(motion);
  expect(row.scenes[0].place).toBe(place);
  expect(row.settings.look?.style).toBe(style);
  expect((await u.ctx.post(`/api/v1/videos/${v.id}/cancel`)).status()).toBe(200);

  // One more code point anywhere is a 422 at that field.
  for (const [path, data] of [
    ["scenes.0.motion", { scenes: [{ imageId: imgs[0].imageId, motion: motion + EMOJI }, { imageId: imgs[1].imageId, motion: "b" }] }],
    ["scenes.0.place", { scenes: [{ imageId: imgs[0].imageId, motion: "a", place: place + EMOJI }, { imageId: imgs[1].imageId, motion: "b" }] }],
    ["look.style", { scenes: [{ imageId: imgs[0].imageId, motion: "a" }, { imageId: imgs[1].imageId, motion: "b" }], look: { style: style + EMOJI } }],
    ["script", { scenes: [{ imageId: imgs[0].imageId, motion: "a" }, { imageId: imgs[1].imageId, motion: "b" }], script: script + EMOJI, voice: "en_us_female" }],
  ] as [string, Record<string, unknown>][]) {
    const bad = await createStory(u, data);
    expect(bad.status(), `${path}: ${await bad.text()}`).toBe(422);
    const body = await bad.json();
    expect(body.errors.map((e: { path: string }) => e.path), path).toContain(path);
  }
});

test("tampered story rows (junk scenes, junk report) read without a 500 and with safe defaults", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "lvh-junk");
  const imgs = await twoImages(u);
  const res = await createStory(u, { scenes: imgs.map((im, i) => ({ imageId: im.imageId, motion: `scene ${i + 1}` })) });
  expect(res.status(), await res.text()).toBe(202);
  const id = ((await res.json()) as ApiStory).id;
  const sql = vdb();
  const scenes = [
    null,
    5,
    "scene",
    { motion: 7 },
    { generationId: imgs[0].generationId, imageId: imgs[0].imageId, motion: "m1", camera: "spin", seq: -1, join: "teleport", place: 5 },
    { generationId: imgs[1].generationId, imageId: imgs[1].imageId.toUpperCase(), motion: "m2", seq: 2.5, join: "continue", place: "p" },
    { generationId: "not-a-uuid", imageId: { a: 1 }, motion: "m3", seq: 1, join: "dissolve" },
  ];
  await sql`update videos set scenes = ${sql.json(scenes as never)} where id = ${id}`;
  for (const coherency of [
    { v: 1, score: "high", identity: "x", weak: null, scenes: [null, 3, { status: "ok" }, { status: 9 }] },
    { scenes: "x" },
    { v: 1 },
    { v: 1, score: 1e308, identity: 2, weak: -1, scenes: [] },
  ]) {
    await sql`update videos set coherency = ${sql.json(coherency as never)} where id = ${id}`;
    const v = await getStory(u, id);
    expect(v.story!.scenes.map((s) => [s.motion, s.camera, s.seq, s.join, s.place])).toEqual([
      ["m1", "auto", 0, "cut", ""],
      ["m2", "auto", 0, "continue", "p"],
      ["m3", "auto", 1, "dissolve", ""],
    ]);
    // An image id in upper case is still the user's own image (ids compare lower-cased).
    expect(v.story!.scenes[1].imageId?.toLowerCase()).toBe(imgs[1].imageId.toLowerCase());
    expect(v.story!.scenes[2]).toMatchObject({ generationId: null, imageId: null });
    const c = v.story!.coherency;
    if (Array.isArray((coherency as { scenes?: unknown }).scenes)) {
      expect(c).not.toBeNull();
      expect(c!.score === null || (typeof c!.score === "number" && Number.isFinite(c!.score))).toBe(true);
      for (const s of c!.scenes) expect(typeof s.status).toBe("string");
    } else {
      expect(c).toBeNull();
    }
  }
  // The list endpoint reads the same rows.
  const list = await u.ctx.get("/api/v1/videos?limit=50");
  expect(list.status(), await list.text()).toBe(200);
  expect((await u.ctx.post(`/api/v1/videos/${id}/cancel`)).status()).toBe(200);
});
