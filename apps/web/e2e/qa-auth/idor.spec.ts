/** (Adopted from hostile QA round 1.)
 * IDOR on every /api/v1 route: user B's session against user A's characters, photos, generations and images.
 * Every attempt is a 404 NOT_FOUND (never 403, so ids cannot be probed), leaks none of A's ids or file links,
 * and changes nothing of A's (rows and stored files).
 */
import { expect, test, type APIRequestContext } from "@playwright/test";
import { cleanupAll, db, exists, expectNoInternals, expectProblem, newCharacter, seedOwned, signUp, type Owned, type U } from "./qa1";

let a: U;
let b: U;
let A: Owned;
let bChar: string;

test.beforeAll(async ({ playwright }) => {
  a = await signUp(playwright, "idor-a");
  b = await signUp(playwright, "idor-b");
  A = await seedOwned(a);
  bChar = await newCharacter(b, "B own");
});

test.afterAll(async () => {
  await a?.ctx.dispose();
  await b?.ctx.dispose();
  await cleanupAll();
});

type Call = [method: string, path: string, data?: unknown];

const attacks = (): Call[] => [
  ["GET", `/api/v1/characters/${A.charId}`],
  ["DELETE", `/api/v1/characters/${A.charId}`],
  ["GET", `/api/v1/characters/${A.charId}/photos`],
  ["POST", `/api/v1/characters/${A.charId}/photos/uploads`, { files: [{ fileName: "a.webp", contentType: "image/webp", sizeBytes: 100 }] }],
  ["POST", `/api/v1/characters/${A.charId}/photos/complete`, { photoIds: [A.photoId] }],
  ["POST", `/api/v1/characters/${A.charId}/photos/analyze`, {}],
  ["POST", `/api/v1/characters/${A.charId}/photos/analyze`, { photoIds: [A.photoId] }],
  ["DELETE", `/api/v1/characters/${A.charId}/photos/${A.photoId}`],
  // A's photo through B's own character.
  ["DELETE", `/api/v1/characters/${bChar}/photos/${A.photoId}`],
  ["POST", `/api/v1/characters/${bChar}/photos/complete`, { photoIds: [A.photoId] }],
  ["POST", `/api/v1/characters/${bChar}/photos/analyze`, { photoIds: [A.photoId] }],
  ["POST", "/api/v1/generations", { characterId: A.charId, prompt: "a portrait", faceMethod: "prompt_only" }],
  ["GET", `/api/v1/generations/${A.doneGen}`],
  ["GET", `/api/v1/generations/${A.queuedGen}`],
  ["DELETE", `/api/v1/generations/${A.doneGen}`],
  ["POST", `/api/v1/generations/${A.queuedGen}/cancel`],
  ["POST", `/api/v1/generations/${A.doneGen}/cancel`],
];

async function call(ctx: APIRequestContext, [method, path, data]: Call) {
  return ctx.fetch(path, { method, data: data as object | undefined });
}

test("every route answers B with 404 NOT_FOUND for A's ids, leaking nothing", async () => {
  for (const c of attacks()) {
    const res = await call(b.ctx, c);
    const body = await expectProblem(res, 404, "NOT_FOUND");
    const text = JSON.stringify(body);
    for (const id of [A.charId, A.photoId, A.doneGen, A.queuedGen, a.userId]) expect(text, `${c[0]} ${c[1]}`).not.toContain(id);
    expect(text).not.toContain("X-Amz-");
    expectNoInternals(text);
  }
});

test("B's lists never show A's data, even when filtered by A's character id", async () => {
  const chars = await (await b.ctx.get("/api/v1/characters?limit=50")).json();
  expect(chars.data.map((c: { id: string }) => c.id)).toEqual([bChar]);
  for (const q of [`?characterId=${A.charId}`, "", "?status=succeeded", "?status=queued"]) {
    const res = await b.ctx.get(`/api/v1/generations${q}`);
    expect(res.status(), q).toBe(200);
    expect((await res.json()).data, q).toEqual([]);
  }
  // A cursor built from A's newest generation only pages B's own (empty) list.
  const aList = await (await a.ctx.get("/api/v1/generations?limit=1")).json();
  expect(aList.nextCursor).toEqual(expect.any(String));
  const paged = await b.ctx.get(`/api/v1/generations?cursor=${aList.nextCursor}`);
  expect(paged.status()).toBe(200);
  expect((await paged.json()).data).toEqual([]);
  // /me is always the caller.
  const me = await (await b.ctx.get("/api/v1/me")).json();
  expect(me.id).toBe(b.userId);
  expect(me.email).toBe(b.email);
});

test("after every attack A still has all rows, files and an unchanged queue", async () => {
  const [r] = await db()<{ chars: number; photos: number; gens: number; queued: number; images: number }[]>`
    select (select count(*)::int from characters where user_id = ${a.userId}) as chars,
           (select count(*)::int from character_photos where character_id = ${A.charId} and status = 'accepted') as photos,
           (select count(*)::int from generations where user_id = ${a.userId}) as gens,
           (select count(*)::int from generations where id = ${A.queuedGen} and status = 'queued') as queued,
           (select count(*)::int from generation_images where generation_id = ${A.doneGen}) as images`;
  expect(r).toEqual({ chars: 1, photos: 1, gens: 2, queued: 1, images: 1 });
  for (const k of A.keys) expect(await exists(k), k).toBe(true);
  // No analyze job was queued for A's character by B, and B got no rows pointing at A's things.
  const [j] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where payload->>'characterId' = ${A.charId}`;
  expect(j.n).toBe(0);
  const [bg] = await db()<{ n: number }[]>`select count(*)::int as n from generations where user_id = ${b.userId}`;
  expect(bg.n).toBe(0);
  // A can still read everything.
  expect((await a.ctx.get(`/api/v1/characters/${A.charId}`)).status()).toBe(200);
  expect((await a.ctx.get(`/api/v1/generations/${A.doneGen}`)).status()).toBe(200);
});

test("signed-out callers get 401 on every private route", async ({ playwright }) => {
  const anon = await playwright.request.newContext({ baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000" });
  const calls: Call[] = [
    ...attacks(),
    ["GET", "/api/v1/me"],
    ["GET", "/api/v1/characters"],
    ["POST", "/api/v1/characters", { name: "x", consent: { accepted: true, version: "2026-12-v1" } }],
    ["GET", "/api/v1/generations"],
    ["GET", "/api/v1/worker-status"],
    ["DELETE", "/api/v1/account", { confirmEmail: a.email, password: "password123" }],
  ];
  for (const c of calls) await expectProblem(await call(anon, c), 401, "UNAUTHENTICATED");
  await anon.dispose();
});
