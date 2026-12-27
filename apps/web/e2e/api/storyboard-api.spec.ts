/**
 * Storyboard (long story): POST /api/v1/packs/storyboard (docs/api/openapi.yaml CreateStoryboardRequest). One keyframe
 * generation per scene, in scene order, as a pack named "Storyboard": prompts composed as [line, place, outfit, style],
 * one seed per sequence, staggered run_after on the jobs, the shared pack rules (replay, one active pack, the daily
 * image cap, ownership), the 2..36 limits, and the ?packId= list. No worker: the generations stay queued and are
 * cancelled at the end. NOTE: a run that crosses 00:00 UTC can flake the daily-cap test.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse } from "@playwright/test";
import { PACK_NEGATIVE_PROMPT } from "../../src/lib/ui-config/photo-packs";
import { cancel, cleanupUsers, db, expect422, expectProblem, me, newUser, seedRows, usage, type User } from "../support/options-api";

test.afterAll(cleanupUsers);

type Gen = { id: string; status: string; prompt: string; seed: number; negativePrompt: string | null; settings: { width: number; height: number }; pack: { id: string; name: string } | null };
type PackBody = { packId: string; generations: Gen[] };

function postBoard(u: User, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return u.ctx.post("/api/v1/packs/storyboard", {
    data: { characterId: u.charId, scenes: [{ line: "she opens the door" }, { line: "she smiles" }], ...data },
    headers,
  });
}

async function accepted(res: APIResponse, status = 202): Promise<PackBody> {
  expect(res.status(), await res.text()).toBe(status);
  return res.json();
}

async function cancelAll(u: User, p: PackBody) {
  for (const g of p.generations) await cancel(u, g.id);
}

test("one POST queues one keyframe per scene in order: composed prompts, one seed per sequence, staggered jobs", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "sbfour");
  const p = await accepted(
    await postBoard(u, {
      layout: "landscape",
      look: { style: "cinematic, natural light", outfit: "red coat" },
      scenes: [
        { line: "she pours coffee", place: "a small kitchen", seq: 0 },
        { line: "she reads a letter", place: "a small kitchen", seq: 0 },
        { line: "she runs in the rain", place: "a rainy street", seq: 1 },
        { line: "she laughs", seq: 1 },
      ],
    }),
  );
  expect(p.generations.map((g) => g.prompt)).toEqual([
    "she pours coffee, a small kitchen, red coat, cinematic, natural light",
    "she reads a letter, a small kitchen, red coat, cinematic, natural light",
    "she runs in the rain, a rainy street, red coat, cinematic, natural light",
    "she laughs, red coat, cinematic, natural light",
  ]);
  for (const g of p.generations) {
    expect(g).toMatchObject({ status: "queued", pack: { id: p.packId, name: "Storyboard" }, negativePrompt: PACK_NEGATIVE_PROMPT });
    expect(g.settings).toMatchObject({ width: 1152, height: 896 });
  }
  const seeds = p.generations.map((g) => g.seed);
  expect(seeds[0]).toBe(seeds[1]);
  expect(seeds[2]).toBe(seeds[3]);
  expect(seeds[0]).not.toBe(seeds[2]);

  // run_after: job i is i x 20 s after job 0 (the queue timeout counts from run_after).
  const sql = db();
  const ids = p.generations.map((g) => g.id);
  const jobs = await sql<{ gid: string; s: number }[]>`
    select payload->>'generationId' as gid, extract(epoch from run_after - min(run_after) over ())::float8 as s
      from jobs where type = 'generate' and payload->>'generationId' in ${sql(ids)}`;
  const offset = new Map(jobs.map((j) => [j.gid, Math.round(j.s)]));
  expect(ids.map((id) => offset.get(id))).toEqual([0, 20, 40, 60]);

  // The list filter returns the storyboard in scene order.
  const list = await (await u.ctx.get(`/api/v1/generations?packId=${p.packId}&limit=50`)).json();
  expect(list.data.map((g: { id: string }) => g.id)).toEqual(ids);
  expect((await me(u)).usageToday.images).toBe(4);
  await cancelAll(u, p);
});

test("validation: 1 or 37 scenes, empty or long lines, bad seq, long place or look, extra fields are 422; nothing queued", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "sbval");
  await expect422(await postBoard(u, { scenes: [{ line: "one" }] }), "scenes");
  await expect422(await postBoard(u, { scenes: Array.from({ length: 37 }, (_, i) => ({ line: `scene ${i}` })) }), "scenes");
  await expect422(await postBoard(u, { scenes: [{ line: "" }, { line: "b" }] }), "scenes.0.line");
  await expect422(await postBoard(u, { scenes: [{ line: "   " }, { line: "b" }] }), "scenes.0.line");
  await expect422(await postBoard(u, { scenes: [{ line: "a".repeat(201) }, { line: "b" }] }), "scenes.0.line");
  await expect422(await postBoard(u, { scenes: [{ line: "a", place: "p".repeat(201) }, { line: "b" }] }), "scenes.0.place");
  await expect422(await postBoard(u, { scenes: [{ line: "a", seq: 1 }, { line: "b" }] }), "scenes.0.seq");
  await expect422(await postBoard(u, { scenes: [{ line: "a" }, { line: "b", seq: 2 }] }), "scenes.1.seq");
  await expect422(await postBoard(u, { look: { style: "s".repeat(201) } }), "look.style");
  await expect422(await postBoard(u, { look: { mood: "sad" } }), "look");
  await expect422(await postBoard(u, { layout: "huge" }), "layout");
  await expect422(await postBoard(u, { packId: "travel" }), "");
  await expect422(await u.ctx.post("/api/v1/packs/storyboard", { data: { scenes: [{ line: "a" }, { line: "b" }] } }), "characterId");
  const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from generations where user_id = ${u.userId}`;
  expect(n).toBe(0);
});

test("36 scenes are 202; signed out 401; another user's character 404", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "sbmax");
  const p = await accepted(await postBoard(u, { scenes: Array.from({ length: 36 }, (_, i) => ({ line: `scene ${i + 1}`, seq: Math.floor(i / 12) })) }));
  expect(p.generations).toHaveLength(36);
  expect(new Set(p.generations.map((g) => g.seed)).size).toBe(3);
  await cancelAll(u, p);

  const anon = await playwright.request.newContext({ baseURL });
  await expectProblem(await anon.post("/api/v1/packs/storyboard", { data: { characterId: randomUUID(), scenes: [{ line: "a" }, { line: "b" }] } }), 401, "UNAUTHENTICATED");
  await anon.dispose();
  const other = await newUser(playwright, baseURL!, "sbother");
  await expectProblem(await postBoard(u, { characterId: other.charId }), 404, "NOT_FOUND");
});

test("shared pack rules: replay is 200, one active pack (a storyboard blocks a photoshoot pack), daily cap counts every keyframe", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "sbrules");
  const key = randomUUID();
  const first = await accepted(await postBoard(u, {}, { "Idempotency-Key": key }));
  const again = await accepted(await postBoard(u, { scenes: [{ line: "x" }, { line: "y" }, { line: "z" }] }, { "Idempotency-Key": key }), 200);
  expect(again.packId).toBe(first.packId);
  const busy = await expectProblem(await postBoard(u), 429, "USER_QUEUE_LIMIT");
  expect(busy.detail).toContain("1 storyboard or photoshoot pack");
  await expectProblem(await u.ctx.post("/api/v1/packs", { data: { characterId: u.charId, packId: "travel" } }), 429, "USER_QUEUE_LIMIT");
  await cancelAll(u, first);

  const v = await newUser(playwright, baseURL!, "sbcap");
  await seedRows(v, usage(47));
  const body = await expectProblem(await postBoard(v, { scenes: [{ line: "a" }, { line: "b" }, { line: "c" }, { line: "d" }] }), 429, "USER_DAILY_LIMIT");
  expect(body.detail).toBe("You have used 47 of 50 images today. This needs 4. Resets at 00:00 UTC.");
  const ok = await accepted(await postBoard(v, { scenes: [{ line: "a" }, { line: "b" }, { line: "c" }] }));
  expect((await me(v)).usageToday.images).toBe(50);
  await cancelAll(v, ok);
});
