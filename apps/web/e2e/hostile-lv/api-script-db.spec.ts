/**
 * Hostile round, story scripts (web half, server + DB): the 0021 CHECKs at every edge the worker can write (720 s,
 * 720000 ms of audio, a 200 MiB mp4, a 30000-code-point story, the coherency report), the old kinds' limits unchanged
 * (a story stays 180 s / 50 MiB, an animate row still needs its character), and tampered script rows that must never
 * 500. Needs GENERATION_ENABLED and VIDEO_ENABLED and a DB with 0021. Every created job is parked; no worker runs.
 */
import { expect, test, type APIResponse } from "@playwright/test";
import { cleanupVidUsers, newVidUser, parkJob, seedImage, seedVideo, vdb, type VidUser } from "../support/videos";

test.afterAll(cleanupVidUsers);

const EMOJI = "\u{1F600}";

async function createScript(u: VidUser, data: Record<string, unknown>): Promise<APIResponse> {
  const res = await u.ctx.post("/api/v1/videos/script", { data });
  if (res.status() === 202 || res.status() === 200) {
    const id = (await res.json()).id as string;
    await parkJob(id);
    await vdb()`update jobs set run_after = now() + interval '1 day'
      where type = 'generate' and status = 'waiting'
        and payload->>'generationId' in (select id::text from generations where pack_id = ${id})`;
  }
  return res;
}

async function oneScript(u: VidUser): Promise<string> {
  const img = await seedImage(u, "anna");
  const res = await createScript(u, {
    story: "ANNA (a woman): Hello there.\n\nAnna waves.",
    cast: [{ key: "anna", description: "a woman", gender: "female", voice: "en_us_female", image: { kind: "generation_image", ...img } }],
    narrator: { voice: "en_narrator" },
  });
  expect(res.status(), await res.text()).toBe(202);
  return (await res.json()).id as string;
}

/** The worker's report as clipcart_local.script_job writes it (CONTRACT: videos.coherency for a script row). */
const report = (n: number, score: number | null) => ({
  kind: "script",
  v: 1,
  pictures: { done: 2, total: 2 },
  voices: { done: 2, total: 2 },
  scenes: Array.from({ length: n }, (_, i) => ({ index: i, ok: i !== 1, fallback: i === 1, lipsync: i === 0 ? "synced" : i === 1 ? "plain" : "none", segments: 2, face: i === 1 ? null : 0.61 })),
  score,
  identity: 0.58,
  weak: 1,
  cut: score === null ? null : { line: 2, lines: 2 },
});

test("0021 CHECKs: a script row runs to 720 s, 720000 ms and 200 MiB; one past each is refused; the old kinds keep their limits", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "sch-checks");
  const id = await oneScript(u);
  const sql = vdb();
  const [row] = await sql<{ character_id: string | null; source_storage_key: string | null }[]>`
    select character_id, source_storage_key from videos where id = ${id}`;
  expect(row).toEqual({ character_id: null, source_storage_key: null });

  await sql`update videos set duration_s = 720 where id = ${id}`;
  await expect(sql`update videos set duration_s = 721 where id = ${id}`).rejects.toThrow(/videos_duration_s_check/);
  await expect(sql`update videos set duration_s = 1 where id = ${id}`).rejects.toThrow(/videos_duration_s_check/);
  await sql`update videos set audio_duration_ms = 720000 where id = ${id}`;
  await expect(sql`update videos set audio_duration_ms = 720001 where id = ${id}`).rejects.toThrow(/videos_audio_duration_ms_check/);
  await sql`update videos set size_bytes = 209715200 where id = ${id}`;
  await expect(sql`update videos set size_bytes = 209715201 where id = ${id}`).rejects.toThrow(/videos_size_bytes_check/);

  // The story: 1..30000 code points (emoji = 1), never empty; scenes required; the narrator's voice may be null.
  const story = "Hi " + EMOJI.repeat(29997);
  await sql`update videos set prompt = ${story} where id = ${id}`;
  await expect(sql`update videos set prompt = ${story + EMOJI} where id = ${id}`).rejects.toThrow(/videos_prompt_check/);
  await expect(sql`update videos set prompt = '' where id = ${id}`).rejects.toThrow(/videos_prompt_check/);
  await sql`update videos set voice = null where id = ${id}`;
  await expect(sql`update videos set scenes = null where id = ${id}`).rejects.toThrow(/videos_kind_fields_check/);
  await expect(sql`update videos set scenes = '{}'::jsonb where id = ${id}`).rejects.toThrow(/videos_scenes_check/);

  // The worker's report: live, then final; always an object.
  await sql`update videos set coherency = ${sql.json(report(1, null) as never)} where id = ${id}`;
  await sql`update videos set coherency = ${JSON.stringify(report(2, 77))}::text::jsonb where id = ${id}`;
  await expect(sql`update videos set coherency = '[]'::jsonb where id = ${id}`).rejects.toThrow(/videos_coherency_check/);

  // Only a script row may lose its character or source key.
  const animate = await seedVideo(u, { status: "succeeded" });
  await expect(sql`update videos set character_id = null where id = ${animate}`).rejects.toThrow(/videos_character_required_check/);
  await expect(sql`update videos set source_storage_key = null where id = ${animate}`).rejects.toThrow(/videos_character_required_check/);
  // An animate row keeps 1..10 s and 50 MiB.
  await expect(sql`update videos set duration_s = 11 where id = ${animate}`).rejects.toThrow(/videos_duration_s_check/);
  await expect(sql`update videos set size_bytes = 52428801 where id = ${animate}`).rejects.toThrow(/videos_size_bytes_check/);
  // An unknown kind is refused. Postgres runs CHECKs in name order, so a per-kind CHECK (duration_s) may name it
  // first; videos_kind_check itself lists the four kinds.
  await expect(sql`update videos set kind = 'nope' where id = ${animate}`).rejects.toThrow(/violates check constraint "videos_\w+_check"/);
  const [kindCheck] = await sql<{ def: string }[]>`
    select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'videos_kind_check'`;
  expect(kindCheck.def.match(/'(\w+)'/g)).toEqual(["'animate'", "'talking'", "'story'", "'script'"]);

  // A story row still stops at 180 s and 50 MiB, and cannot claim 720000 ms of audio.
  const [img1, img2] = [await seedImage(u, "s1"), await seedImage(u, "s2")];
  const st = await u.ctx.post("/api/v1/videos/story", { data: { scenes: [img1, img2].map((im, i) => ({ imageId: im.imageId, motion: `scene ${i}` })) } });
  expect(st.status(), await st.text()).toBe(202);
  const storyId = (await st.json()).id as string;
  await parkJob(storyId);
  await sql`update videos set duration_s = 180 where id = ${storyId}`;
  await expect(sql`update videos set duration_s = 181 where id = ${storyId}`).rejects.toThrow(/videos_duration_s_check/);
  await expect(sql`update videos set size_bytes = 52428801 where id = ${storyId}`).rejects.toThrow(/videos_size_bytes_check/);
  await expect(sql`update videos set audio_duration_ms = 180001 where id = ${storyId}`).rejects.toThrow(/videos_audio_duration_ms_check/);
  expect((await u.ctx.post(`/api/v1/videos/${storyId}/cancel`)).status()).toBe(200);

  // A finished script row at its limits reads fine.
  await sql`update videos set status = 'succeeded', stage = 'done', progress = 100, duration_s = 720, duration_ms = 720000,
    audio_duration_ms = 720000, size_bytes = 209715200, storage_key = ${`u/${u.userId}/vid/${id}/video.mp4`},
    poster_key = ${`u/${u.userId}/vid/${id}/poster.webp`}, thumb_key = ${`u/${u.userId}/vid/${id}/poster-thumb.webp`},
    completed_at = now() where id = ${id}`;
  const v = await (await u.ctx.get(`/api/v1/videos/${id}`)).json();
  expect(v).toMatchObject({ status: "succeeded", durationS: 720, video: { sizeBytes: 209715200, durationMs: 720000 } });
  expect(v.script).toMatchObject({ scenesDone: { done: 2, total: 2 }, lipsync: { synced: 1, plain: 1, none: 0 }, score: 77, weak: 1, cut: { line: 2, lines: 2 } });
});

test("tampered script rows (junk settings, scenes and report) read without a 500 and with safe defaults", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "sch-junk");
  const id = await oneScript(u);
  const sql = vdb();
  for (const settings of [
    {},
    { script: null },
    { script: "x" },
    { script: { cast: "x", setups: 5, places: null, narrator: "loud", plannedCut: 3 } },
    { script: { cast: [null, 3, { name: 5, image: { kind: "generation_image", imageId: "not-a-uuid" } }, { name: "Z", voice: "zira", gender: "x", image: { kind: "character_photo", photoId: 7 } }] } },
  ]) {
    await sql`update videos set settings = ${sql.json(settings as never)} where id = ${id}`;
    for (const coherency of [null, { kind: "script" }, { kind: "script", scenes: [null, 1, { lipsync: "magic" }], pictures: "x", voices: { done: "1" }, score: "high", cut: "x" }]) {
      await sql`update videos set coherency = ${coherency === null ? null : sql.json(coherency as never)} where id = ${id}`;
      const res = await u.ctx.get(`/api/v1/videos/${id}`);
      expect(res.status(), await res.text()).toBe(200);
      const v = await res.json();
      expect(v.kind).toBe("script");
      expect(Array.isArray(v.script.cast)).toBe(true);
      for (const c of v.script.cast) expect(typeof c.name).toBe("string");
      expect(v.script.score === null || typeof v.script.score === "number").toBe(true);
    }
  }
  await sql`update videos set scenes = ${sql.json([null, "x", { line: "a" }] as never)} where id = ${id}`;
  expect((await u.ctx.get(`/api/v1/videos/${id}`)).status()).toBe(200);
  const list = await u.ctx.get("/api/v1/videos?limit=50");
  expect(list.status(), await list.text()).toBe(200);
  expect((await u.ctx.post(`/api/v1/videos/${id}/cancel`)).status()).toBe(200);
});
