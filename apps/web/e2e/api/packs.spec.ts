/**
 * Photoshoot packs: POST /api/v1/packs (docs/api/openapi.yaml). Validation against the pack config, ownership, the
 * character's photo, 5 generations + 5 jobs in one go (shared pack id and name, scene prompts in order), the
 * Idempotency-Key replay, one active pack per user (outside Create's 3 / 8 slots), the daily image cap (a pack is 5
 * images), the ?packId= list filter. No worker: the generations stay queued and are cancelled at the end.
 * NOTE: a run that crosses 00:00 UTC can flake the daily-cap test.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse } from "@playwright/test";
import { PACK_USER_NEGATIVE_MAX } from "../../src/lib/pack-schemas";
import { PACK_NEGATIVE_PROMPT, PHOTO_PACKS } from "../../src/lib/ui-config/photo-packs";
import { cancel, cleanupUsers, db, expect422, expectProblem, gen, me, newUser, seedRows, usage, type User } from "../support/options-api";

test.afterAll(cleanupUsers);

type PackBody = { packId: string; generations: { id: string; status: string; numImages: number; prompt: string; negativePrompt: string | null; faceMethod: string; characterId: string; settings: { width: number; height: number }; pack: { id: string; name: string } | null }[] };

const TRAVEL = PHOTO_PACKS.find((p) => p.id === "travel")!;

function postPack(u: User, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return u.ctx.post("/api/v1/packs", { data: { characterId: u.charId, packId: "travel", ...data }, headers });
}

async function accepted(res: APIResponse, status = 202): Promise<PackBody> {
  expect(res.status(), await res.text()).toBe(status);
  return res.json();
}

async function cancelPack(u: User, p: PackBody) {
  for (const g of p.generations) await cancel(u, g.id);
}

test("validation: unknown pack, bad layout, missing or bad characterId, extra fields, bad JSON are 422", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "pval");
  await expect422(await postPack(u, { packId: "moon" }), "packId");
  await expect422(await postPack(u, { packId: 5 }), "packId");
  await expect422(await postPack(u, { layout: "huge" }), "layout");
  await expect422(await u.ctx.post("/api/v1/packs", { data: { packId: "travel" } }), "characterId");
  await expect422(await postPack(u, { characterId: "not-a-uuid" }), "characterId");
  await expect422(await postPack(u, { numImages: 4 }), "");
  await expect422(await postPack(u, { negativePrompt: "x".repeat(PACK_USER_NEGATIVE_MAX + 1) }), "negativePrompt");
  const bad = await u.ctx.post("/api/v1/packs", { headers: { "content-type": "application/json" }, data: "{nope" });
  await expectProblem(bad, 422, "VALIDATION_FAILED");
  // Nothing was queued.
  const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from generations where user_id = ${u.userId}`;
  expect(n).toBe(0);
});

test("signed out is 401; another user's character is 404; a character without an accepted photo is 409", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL });
  await expectProblem(await anon.post("/api/v1/packs", { data: { characterId: randomUUID(), packId: "travel" } }), 401, "UNAUTHENTICATED");
  await anon.dispose();

  const a = await newUser(playwright, baseURL!, "powna");
  const b = await newUser(playwright, baseURL!, "pownb");
  await expectProblem(await postPack(a, { characterId: b.charId }), 404, "NOT_FOUND");
  await expectProblem(await postPack(a, { characterId: randomUUID() }), 404, "NOT_FOUND");

  const nophoto = await newUser(playwright, baseURL!, "pnophoto", { photo: false });
  const res = await postPack(nophoto);
  expect(res.status(), await res.text()).toBe(409);
  for (const u of [a, b, nophoto]) {
    const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from generations where user_id = ${u.userId}`;
    expect(n).toBe(0);
  }
});

test("one POST queues 5 one-image generations and 5 generate jobs, sharing the pack id and name, scenes in order", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "pfive");
  const p = await accepted(await postPack(u, { layout: "portrait", negativePrompt: "  freckles " }));
  expect(p.packId).toMatch(/^[0-9a-f-]{36}$/);
  expect(p.generations).toHaveLength(5);
  expect(p.generations.map((g) => g.prompt)).toEqual(TRAVEL.scenes.map((s) => s.prompt));
  for (const g of p.generations) {
    expect(g).toMatchObject({ status: "queued", numImages: 1, faceMethod: "instantid", characterId: u.charId, pack: { id: p.packId, name: "Travel" } });
    expect(g.negativePrompt).toBe(`${PACK_NEGATIVE_PROMPT}, freckles`);
    expect(g.settings).toMatchObject({ width: 896, height: 1152 });
  }
  const ids = p.generations.map((g) => g.id);
  expect(new Set(ids).size).toBe(5);

  const sql = db();
  const rows = await sql<{ id: string; pack_id: string; pack_name: string; idempotency_key: string | null }[]>`
    select id, pack_id, pack_name, idempotency_key from generations where user_id = ${u.userId}`;
  expect(rows).toHaveLength(5);
  expect(new Set(rows.map((r) => r.pack_id))).toEqual(new Set([p.packId]));
  expect(new Set(rows.map((r) => r.pack_name))).toEqual(new Set(["Travel"]));
  const jobs = await sql<{ type: string; status: string; gid: string }[]>`
    select type, status, payload->>'generationId' as gid from jobs where payload->>'generationId' in ${sql(ids)}`;
  expect(jobs).toHaveLength(5);
  expect(new Set(jobs.map((j) => j.gid))).toEqual(new Set(ids));
  for (const j of jobs) expect(j).toMatchObject({ type: "generate", status: "waiting" });

  // The list filter returns exactly the pack, in scene order (newest first); a normal list shows the chip data.
  const list = await (await u.ctx.get(`/api/v1/generations?packId=${p.packId}`)).json();
  expect(list.data.map((g: { id: string }) => g.id)).toEqual(ids);
  const one = await (await u.ctx.get(`/api/v1/generations/${ids[2]}`)).json();
  expect(one.pack).toEqual({ id: p.packId, name: "Travel" });
  // The pack counts 5 images today.
  expect((await me(u)).usageToday.images).toBe(5);
  await cancelPack(u, p);
});

test("Idempotency-Key: the same key returns the first pack (200) and queues nothing new", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "pidem");
  const key = randomUUID();
  const first = await accepted(await postPack(u, {}, { "Idempotency-Key": key }));
  const again = await accepted(await postPack(u, { packId: "festive", layout: "wide" }, { "Idempotency-Key": key }), 200);
  expect(again.packId).toBe(first.packId);
  expect(again.generations.map((g) => g.id)).toEqual(first.generations.map((g) => g.id));
  // Parallel replays all land on the same pack.
  const many = await Promise.all([1, 2, 3].map(() => postPack(u, {}, { "Idempotency-Key": key })));
  for (const r of many) expect((await accepted(r, 200)).packId).toBe(first.packId);
  const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from generations where user_id = ${u.userId}`;
  expect(n).toBe(5);
  await cancelPack(u, first);
});

test("one active pack per user: a second is 429 USER_QUEUE_LIMIT until the first is done; Create's slots are separate", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "pqueue");
  // Create's 3 queued generations do not block a pack…
  await seedRows(u, [1, 1, 1].map((n) => ({ numImages: n, status: "queued" })));
  const first = await accepted(await postPack(u));
  const res = await postPack(u, { packId: "lifestyle" });
  const body = await expectProblem(res, 429, "USER_QUEUE_LIMIT");
  expect(body.detail).toContain("1 photoshoot pack");
  expect(Number(res.headers()["retry-after"])).toBe(60);
  // …and the pack's 5 generations do not count toward Create's 3 / 8 (the 3 seeded rows still do).
  await expectProblem(await gen(u, { numImages: 1 }), 429, "USER_QUEUE_LIMIT");
  await db()`update generations set status = 'canceled' where user_id = ${u.userId} and pack_id is null`;
  const single = await gen(u, { numImages: 1 });
  expect(single.status(), await single.text()).toBe(202);
  await cancel(u, (await single.json()).id);

  // One scene still running keeps the pack active.
  for (const g of first.generations.slice(1)) await cancel(u, g.id);
  await expectProblem(await postPack(u, { packId: "lifestyle" }), 429, "USER_QUEUE_LIMIT");
  await cancel(u, first.generations[0].id);
  const second = await accepted(await postPack(u, { packId: "lifestyle" }));
  expect(second.generations[0].pack?.name).toBe("Lifestyle");
  await cancelPack(u, second);
});

test("daily cap: a pack counts 5 images (45 used fits exactly, 46 used is 429 USER_DAILY_LIMIT)", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "pcap");
  await seedRows(u, usage(46));
  const body = await expectProblem(await postPack(u), 429, "USER_DAILY_LIMIT");
  expect(body.detail).toBe("You have used 46 of 50 images today. This needs 5. Resets at 00:00 UTC.");

  const v = await newUser(playwright, baseURL!, "pcap45");
  await seedRows(v, usage(45));
  const p = await accepted(await postPack(v));
  expect((await me(v)).usageToday.images).toBe(50);
  await cancelPack(v, p);
});
