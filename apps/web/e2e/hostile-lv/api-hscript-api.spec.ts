/**
 * Hostile round, story scripts (web half, API + DB): races on the one-script rule and on one Idempotency-Key, cast
 * key tricks, the 9th speaker, ownership of cast pictures (another user's, a deleted one, a scene keyframe), the
 * character-delete 409 (case of the ids, a running script), cancel of a running script, account erasure of a script
 * (rows, jobs, keyframes), the 30000-code-point story at the API, and where the full story may show (list and the
 * public share page must not). Needs GENERATION_ENABLED and VIDEO_ENABLED and a DB with 0021. Every created job (the
 * video's and its keyframes') is parked at once, so no live worker runs it.
 *
 * A test marked `test.fail` with "REAL BUG" states what SHOULD hold and fails on the code it was written against.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { cleanupVidUsers, newVidUser, parkJob, seedImage, vdb, type VidUser } from "../support/videos";

test.afterAll(cleanupVidUsers);

const EMOJI = "\u{1F600}";
const STORY = ["@ a small kitchen", "ANNA (a young woman): Good morning.", "BEN (an old man): Morning, Anna.", "Anna pours the coffee."].join("\n");

async function castOf(u: VidUser, opts: { upper?: boolean } = {}) {
  const img = await seedImage(u, "anna portrait");
  const id = (s: string) => (opts.upper ? s.toUpperCase() : s);
  return [
    { key: "anna", description: "a young woman", gender: "female", voice: "en_us_female", image: { kind: "generation_image", generationId: id(img.generationId), imageId: id(img.imageId) } },
    { key: "ben", description: "an old man", gender: "male", voice: "en_us_male", image: { kind: "character_photo", characterId: id(u.charId), photoId: id(u.photoId) } },
  ];
}

async function parkScript(videoId: string) {
  await parkJob(videoId);
  await vdb()`update jobs set run_after = now() + interval '1 day'
    where type = 'generate' and status = 'waiting'
      and payload->>'generationId' in (select id::text from generations where pack_id = ${videoId})`;
}

const postScript = (u: VidUser, data: Record<string, unknown>, headers: Record<string, string> = {}) =>
  u.ctx.post("/api/v1/videos/script", { data, headers });

async function createScript(u: VidUser, data: Record<string, unknown>, headers: Record<string, string> = {}): Promise<APIResponse> {
  const res = await postScript(u, data, headers);
  if (res.status() === 202 || res.status() === 200) await parkScript((await res.json()).id);
  return res;
}

const cancel = async (u: VidUser, id: string) => expect((await u.ctx.post(`/api/v1/videos/${id}/cancel`)).status()).toBe(200);

async function countsOf(userId: string) {
  const [r] = await vdb()<{ videos: number; frames: number; jobs: number }[]>`
    select (select count(*)::int from videos where user_id = ${userId} and kind = 'script') as videos,
           (select count(*)::int from generations where user_id = ${userId} and pack_name = 'video:scenes') as frames,
           (select count(*)::int from jobs where type = 'generate_story'
              and payload->>'videoId' in (select id::text from videos where user_id = ${userId})) as jobs`;
  return r;
}

// ------------------------------------------------------------------ races
test("race: three creates at once (different keys) make exactly one script; the losers leave no keyframes or jobs", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-race");
  const cast = await castOf(u);
  const res = await Promise.all([0, 1, 2].map(() => postScript(u, { story: STORY, cast }, { "Idempotency-Key": randomUUID() })));
  for (const r of res) if (r.status() === 202) await parkScript((await r.json()).id);
  const statuses = res.map((r) => r.status()).sort();
  expect(statuses, await Promise.all(res.map((r) => r.text())).then((t) => t.join("\n"))).toEqual([202, 429, 429]);
  for (const r of res) if (r.status() === 429) expect((await r.json()).code).toBe("USER_QUEUE_LIMIT");
  expect(await countsOf(u.userId)).toEqual({ videos: 1, frames: 3, jobs: 1 });
  const winner = await res.find((r) => r.status() === 202)!.json();
  await cancel(u, winner.id);
});

test("race: one Idempotency-Key sent twice at once makes one video and both answers name it", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-idem");
  const cast = await castOf(u);
  const key = randomUUID();
  const [a, b] = await Promise.all([postScript(u, { story: STORY, cast }, { "Idempotency-Key": key }), postScript(u, { story: STORY, cast }, { "Idempotency-Key": key })]);
  const ids: string[] = [];
  for (const r of [a, b]) {
    expect([200, 202], await r.text()).toContain(r.status());
    ids.push((await r.json()).id);
  }
  await parkScript(ids[0]);
  expect(ids[0]).toBe(ids[1]);
  expect([a.status(), b.status()].sort()).toEqual([200, 202]);
  expect(await countsOf(u.userId)).toEqual({ videos: 1, frames: 3, jobs: 1 });
  // A replay with another body (and another kind of video) still answers the first video, and makes nothing.
  const replay = await postScript(u, { story: "The sun rises.", narrator: { voice: "en_narrator" } }, { "Idempotency-Key": key });
  expect(replay.status()).toBe(200);
  expect((await replay.json()).id).toBe(ids[0]);
  expect(await countsOf(u.userId)).toEqual({ videos: 1, frames: 3, jobs: 1 });
  await cancel(u, ids[0]);
});

// ------------------------------------------------------------------ the cast rows
test("cast keys: case and spaces do not matter; the same character twice, an off-screen speaker or a stranger is 422", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-keys");
  const cast = await castOf(u);
  for (const bad of [
    [cast[0], { ...cast[0], key: "ANNA" }, cast[1]],
    [cast[0], { ...cast[1], key: "ben " }, { ...cast[1], key: "Ben" }],
    [cast[0], { ...cast[1], key: "carl" }],
    [cast[0], cast[1], { ...cast[0], key: "anna pours" }],
  ]) {
    const res = await postScript(u, { story: STORY, cast: bad });
    expect(res.status(), await res.text()).toBe(422);
  }
  expect((await countsOf(u.userId)).videos).toBe(0);

  const ok = await createScript(u, { story: STORY, cast: [{ ...cast[1], key: "  BEN " }, { ...cast[0], key: "Anna" }] });
  expect(ok.status(), await ok.text()).toBe(202);
  const v = await ok.json();
  // Stored in the story's cast order, named as the story writes them, whatever order the rows came in.
  expect(v.script.cast.map((c: { name: string; voice: string }) => [c.name, c.voice])).toEqual([
    ["Anna", "en_us_female"],
    ["Ben", "en_us_male"],
  ]);
  await cancel(u, v.id);
});

test("9 speakers: the 9th talks off screen (narrator forced on, a wide shot); a cast row for the 9th is 422", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-nine");
  const names = ["ANNA", "BEN", "CARL", "DORA", "EVE", "FRED", "GINA", "HUGO", "IVAN"];
  const story = names.map((n) => `${n}: Hello, I am ${n.toLowerCase()}.`).join("\n");
  const cast: { key: string; description: string; gender: string; voice: string; image: Record<string, string> }[] = [];
  for (const n of names.slice(0, 8)) {
    const img = await seedImage(u, n);
    cast.push({ key: n.toLowerCase(), description: "", gender: "neutral", voice: "en_us_female", image: { kind: "generation_image", ...img } });
  }
  const ninth = { ...cast[0], key: "ivan" };
  expect((await postScript(u, { story, cast: [...cast.slice(1), ninth] })).status()).toBe(422);
  expect((await postScript(u, { story, cast: [...cast, ninth] })).status()).toBe(422);

  const res = await createScript(u, { story, cast }); // narrator not asked for
  expect(res.status(), await res.text()).toBe(202);
  const v = await res.json();
  expect(v.script.narrator).toMatchObject({ voice: "en_narrator" });
  expect(v.script.cast).toHaveLength(8);
  const [row] = await vdb()<{ voice: string | null; scenes: { speaker: number | null; shot: string; text: string }[] }[]>`
    select voice, scenes from videos where id = ${v.id}`;
  expect(row.voice).toBe("en_narrator");
  expect(row.scenes).toHaveLength(9);
  expect(row.scenes[8]).toMatchObject({ speaker: null, shot: "wide", text: "Hello, I am ivan." });
  for (const s of row.scenes.slice(0, 8)) expect(s.shot).toBe("single");
  await cancel(u, v.id);
});

// ------------------------------------------------------------------ cast pictures
test("pictures: a deleted image, a still-queued portrait and a scene keyframe are never a cast picture", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-pics");
  const cast = await castOf(u);
  // A deleted generation (the user removed the portrait before pressing Generate).
  const gone = await seedImage(u, "deleted portrait");
  expect((await u.ctx.delete(`/api/v1/generations/${gone.generationId}`)).status()).toBe(204);
  await expectProblem(await postScript(u, { story: STORY, cast: [{ ...cast[0], image: { kind: "generation_image", ...gone } }, cast[1]] }), 404, "NOT_FOUND");

  // A portrait still being made has no image yet.
  const p = await u.ctx.post("/api/v1/videos/script/portraits", { data: { cast: [{ name: "Anna", description: "a young woman", gender: "female" }] } });
  expect(p.status(), await p.text()).toBe(202);
  const pack = (await p.json()) as { packId: string; generations: { id: string }[] };
  await vdb()`update jobs set run_after = now() + interval '1 day' where status = 'waiting'
    and payload->>'generationId' in (select id::text from generations where pack_id = ${pack.packId})`;
  const queued = await postScript(u, { story: STORY, cast: [{ ...cast[0], image: { kind: "generation_image", generationId: pack.generations[0].id, imageId: randomUUID() } }, cast[1]] });
  expect([404, 422], await queued.text()).toContain(queued.status());

  // A keyframe of a script (made to look finished, with an image row) is refused as somebody's face.
  const first = await createScript(u, { story: STORY, cast });
  expect(first.status(), await first.text()).toBe(202);
  const v = await first.json();
  const [kf] = await vdb()<{ id: string }[]>`select id from generations where pack_id = ${v.id} order by created_at limit 1`;
  const kfImage = randomUUID();
  await vdb()`update generations set status = 'succeeded', completed_at = now() where id = ${kf.id}`;
  await vdb()`insert into generation_images (id, generation_id, position, seed, storage_key, thumb_key, width, height, face_detected)
    values (${kfImage}, ${kf.id}, 0, 1, ${`u/${u.userId}/gen/${kf.id}/0.webp`}, ${`u/${u.userId}/gen/${kf.id}/0-thumb.webp`}, 768, 768, true)`;
  await cancel(u, v.id);
  await expectProblem(
    await postScript(u, { story: STORY, cast: [{ ...cast[0], image: { kind: "generation_image", generationId: kf.id, imageId: kfImage } }, cast[1]] }),
    404,
    "NOT_FOUND",
  );
  expect((await countsOf(u.userId)).videos).toBe(1);
});

// Was a real bug: upper-case UUIDs were stored as sent and the DELETE guard's exact jsonb match missed them (ids are
// lower-cased by createScriptSchema now).
test("a character cast with upper-case ids in a queued script still cannot be deleted (409)", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-upper");
  const res = await createScript(u, { story: STORY, cast: await castOf(u, { upper: true }) });
  expect(res.status(), await res.text()).toBe(202);
  const v = await res.json();
  const [row] = await vdb()<{ cast: string }[]>`select (settings->'script'->'cast')::text as cast from videos where id = ${v.id}`;
  expect(row.cast).toContain(u.charId.toLowerCase()); // ids stored lower-case
  expect(row.cast).not.toContain(u.charId.toUpperCase());
  const del = await u.ctx.delete(`/api/v1/characters/${u.charId}`);
  const status = del.status();
  if (status !== 204) await cancel(u, v.id);
  expect(status, await del.text()).toBe(409);
});

test("a running script also keeps its character (409), and cannot be cancelled (409, keyframes untouched)", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-running");
  const res = await createScript(u, { story: STORY, cast: await castOf(u) });
  expect(res.status(), await res.text()).toBe(202);
  const v = await res.json();
  await vdb()`update videos set status = 'running', stage = 'preparing', progress = 12, started_at = now(), engine = 'kenburns@1' where id = ${v.id}`;
  await vdb()`update jobs set status = 'running', attempts = 1, locked_at = now(), locked_by = 'hostile-test' where type = 'generate_story' and payload->>'videoId' = ${v.id}`;
  await expectProblem(await u.ctx.delete(`/api/v1/characters/${u.charId}`), 409, "CHARACTER_BUSY");
  expect((await u.ctx.post(`/api/v1/videos/${v.id}/cancel`)).status()).toBe(409);
  const frames = await vdb()<{ status: string }[]>`select status from generations where pack_id = ${v.id}`;
  expect(frames.map((f) => f.status)).toEqual(["queued", "queued", "queued"]);
  // A second script is still refused while this one runs.
  await expectProblem(await postScript(u, { story: STORY, cast: await castOf(u) }), 429, "USER_QUEUE_LIMIT");
  // Finish it as failed: now the character can go and the row stays readable.
  await vdb()`update jobs set status = 'failed', finished_at = now() where type = 'generate_story' and payload->>'videoId' = ${v.id}`;
  await vdb()`update videos set status = 'failed', error_code = 'INTERNAL', error_message = 'x', completed_at = now() where id = ${v.id}`;
  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}`)).status()).toBe(204);
  const after = await u.ctx.get(`/api/v1/videos/${v.id}`);
  expect(after.status(), await after.text()).toBe(200);
  expect((await u.ctx.delete(`/api/v1/videos/${v.id}`)).status()).toBe(204);
  expect(await countsOf(u.userId)).toMatchObject({ videos: 0, frames: 0 });
});

test("a cast picture generated of a character keeps that character (409) while the script is queued", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-genchar");
  const cast = await castOf(u);
  const ben = await seedImage(u, "ben portrait"); // a generation of u's character, as anna's picture is
  const res = await createScript(u, { story: STORY, cast: [cast[0], { ...cast[1], image: { kind: "generation_image", ...ben } }] });
  expect(res.status(), await res.text()).toBe(202);
  const v = await res.json();
  await expectProblem(await u.ctx.delete(`/api/v1/characters/${u.charId}`), 409, "CHARACTER_BUSY");
  await cancel(u, v.id);
  expect((await u.ctx.delete(`/api/v1/characters/${u.charId}`)).status()).toBe(204);
});

test("lazy expiry: a script queued over 30 minutes fails with its waiting keyframes (jobs and generations)", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-expire");
  const res = await createScript(u, { story: STORY, cast: await castOf(u) });
  expect(res.status(), await res.text()).toBe(202);
  const v = await res.json();
  await vdb()`update videos set created_at = now() - interval '31 minutes' where id = ${v.id}`;
  await vdb()`update jobs set run_after = now() - interval '31 minutes' where type = 'generate_story' and payload->>'videoId' = ${v.id}`;
  const got = await u.ctx.get(`/api/v1/videos/${v.id}`);
  expect(got.status(), await got.text()).toBe(200);
  expect((await got.json()).status).toBe("failed");
  const frames = await vdb()<{ status: string; error_code: string | null }[]>`select status, error_code from generations where pack_id = ${v.id}`;
  expect(frames).toEqual([1, 2, 3].map(() => ({ status: "failed", error_code: "TIMEOUT" })));
  const jobs = await vdb()<{ status: string }[]>`select status from jobs where type = 'generate'
    and payload->>'generationId' in (select id::text from generations where pack_id = ${v.id})`;
  expect(jobs.map((j) => j.status)).toEqual(["failed", "failed", "failed"]);
});

// ------------------------------------------------------------------ erasure and sizes
test("account erasure removes a queued script's row, its job, its keyframes and their jobs", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-erase");
  const res = await createScript(u, { story: STORY, cast: await castOf(u) });
  expect(res.status(), await res.text()).toBe(202);
  const v = await res.json();
  const frames = (await vdb()<{ id: string }[]>`select id::text from generations where pack_id = ${v.id}`).map((f) => f.id);
  expect(frames).toHaveLength(3);
  const del = await u.ctx.delete("/api/v1/account", { data: { confirmEmail: u.email, password: "password123" } });
  expect([200, 204], await del.text()).toContain(del.status());
  const sql = vdb();
  const [left] = await sql<{ videos: number; gens: number; vjobs: number; kjobs: number }[]>`
    select (select count(*)::int from videos where id = ${v.id}) as videos,
           (select count(*)::int from generations where pack_id = ${v.id}) as gens,
           (select count(*)::int from jobs where payload->>'videoId' = ${v.id}) as vjobs,
           (select count(*)::int from jobs where payload->>'generationId' in ${sql(frames)}) as kjobs`;
  expect(left).toEqual({ videos: 0, gens: 0, vjobs: 0, kjobs: 0 });
});

test("a 30000-code-point story with emoji is accepted and stored whole; 30001 is 422; a blank-after-normalising story is 422", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-size");
  const img = await seedImage(u, "anna");
  const cast = [{ key: "anna", description: "", gender: "female", voice: "en_us_female", image: { kind: "generation_image", ...img } }];
  const head = "ANNA: Hello there.\n";
  const story = head + EMOJI.repeat(30000 - [...head].length);
  expect([...story].length).toBe(30000);
  await expectProblem(await postScript(u, { story: story + "a", cast }), 422, "VALIDATION_FAILED");
  for (const blank of ["\u202E\u202C\r\n\u200E", `${EMOJI}\n${EMOJI}`, "\u0000\u0001"]) {
    const r = await postScript(u, { story: blank, cast: [] });
    expect(r.status(), `${JSON.stringify(blank)}: ${await r.text()}`).toBe(422);
  }
  const res = await createScript(u, { story, cast });
  expect(res.status(), await res.text()).toBe(202);
  const v = await res.json();
  const [row] = await vdb()<{ n: number }[]>`select char_length(prompt)::int as n from videos where id = ${v.id}`;
  expect(row.n).toBe(30000);
  expect(v.script.scenes).toBe(1);
  await cancel(u, v.id);
  expect((await countsOf(u.userId)).videos).toBe(1);
});

// ------------------------------------------------------------------ where the story shows
test("the full story shows only on the owner's detail: the list and the public share page show its start", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "hs-leak");
  const tail = "ZEBRAQUARTZSECRETENDING";
  const story = `${STORY}\n${"Anna looks out of the window at the quiet street below.\n".repeat(12)}Ben whispers ${tail}.`;
  const res = await createScript(u, { story, cast: await castOf(u) });
  expect(res.status(), await res.text()).toBe(202);
  const v = await res.json();
  const prefix = `u/${u.userId}/vid/${v.id}/`;
  await vdb()`update jobs set status = 'done', finished_at = now() where type = 'generate_story' and payload->>'videoId' = ${v.id}`;
  await vdb()`update videos set status = 'succeeded', stage = 'done', progress = 100, engine = 'kenburns@1', duration_ms = 20000,
      width = 1280, height = 720, fps = 25, frame_count = 500, size_bytes = 1000, storage_key = ${prefix + "video.mp4"},
      poster_key = ${prefix + "poster.webp"}, thumb_key = ${prefix + "poster-thumb.webp"}, started_at = now(), completed_at = now()
    where id = ${v.id}`;

  const detail = await (await u.ctx.get(`/api/v1/videos/${v.id}`)).json();
  expect(detail.prompt).toContain(tail);
  const list = await (await u.ctx.get("/api/v1/videos?limit=10")).json();
  const item = list.data.find((x: { id: string }) => x.id === v.id);
  expect(item.prompt).not.toContain(tail);

  const share = await u.ctx.post(`/api/v1/videos/${v.id}/share`);
  expect([200, 201], await share.text()).toContain(share.status());
  const token = new URL((await share.json()).shareUrl).pathname.split("/").pop()!;
  const anon = await playwright.request.newContext({ baseURL: baseURL! });
  const page = await anon.get(`/s/${token}`);
  expect(page.status()).toBe(200);
  const html = await page.text();
  expect(html).toContain("Good morning.");
  expect(html).not.toContain(tail);
  expect(html).not.toContain(u.email);
  await anon.dispose();
});
