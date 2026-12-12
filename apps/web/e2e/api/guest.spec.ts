/**
 * "Try it free" (src/server/guests.ts, openapi SignUpRequired): a guest session (Better Auth anonymous plugin) makes
 * ONE image; every other paid or account write is 403 SIGN_UP_REQUIRED; the per-IP and site-wide daily caps; and
 * signing up (or in) as a guest moves the guest's character, photo and images (rows and files) to the account.
 * CI runs behind scripts/ci/client-ip-proxy.mjs, which passes an x-forwarded-for the test sets untouched, so each
 * guest here gets its own fake client IP (or a shared one for the per-IP test).
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import { countPrefix } from "../../src/server/storage";
import { deleteTestUsers } from "../support/cleanup";
import { PROMPT, QUICK, cleanupUsers, db, expectProblem, h1Email, newUser } from "../support/options-api";
import { addReferencePhoto, seedGeneration, userIdByEmail } from "../support/seed";

type Guest = { ctx: APIRequestContext; userId: string; ip: string };

const guests: Guest[] = [];
const emails: string[] = [];
const octet = () => 1 + Math.floor(Math.random() * 250);
const freshIp = () => `10.${octet()}.${octet()}.${octet()}`;

async function retry429(fn: () => Promise<APIResponse>): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("still rate limited");
}

async function newGuest(playwright: PlaywrightWorkerArgs["playwright"], baseURL: string, ip = freshIp()): Promise<Guest> {
  const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL, "x-forwarded-for": ip } });
  const res = await retry429(() => ctx.post("/api/auth/sign-in/anonymous", { data: {} }));
  expect(res.status(), await res.text()).toBe(200);
  const body = (await res.json()) as { user: { id: string; isAnonymous?: boolean; name: string } };
  expect(body.user).toMatchObject({ isAnonymous: true, name: "Guest" });
  const g = { ctx, userId: body.user.id, ip };
  guests.push(g);
  return g;
}

const generate = (g: { ctx: APIRequestContext }, data: Record<string, unknown> = {}) =>
  g.ctx.post("/api/v1/generations", { data: { prompt: PROMPT, settings: QUICK, ...data } });

const consent = { accepted: true, version: "2026-12-v1" };

test.afterAll(async () => {
  const ids = guests.map((g) => g.userId);
  for (const g of guests) await g.ctx.dispose().catch(() => {});
  if (ids.length) {
    await db()`delete from jobs where payload->>'generationId' in (select id::text from generations where user_id = any(${ids}))
                  or payload->>'characterId' in (select id::text from characters where user_id = any(${ids}))`;
    await db()`delete from "user" where id = any(${ids})`;
  }
  guests.length = 0;
  if (emails.length) await deleteTestUsers(emails);
  await cleanupUsers();
});

test("a guest makes one image (numImages forced to 1); a second generation is 403 SIGN_UP_REQUIRED", async ({ playwright, baseURL }) => {
  const g = await newGuest(playwright, baseURL!);
  const res = await generate(g, { numImages: 4 });
  expect(res.status(), await res.text()).toBe(202);
  const gen = await res.json();
  expect(gen).toMatchObject({ numImages: 1, characterId: null, faceMethod: "prompt_only", status: "queued" });

  const [row] = await db()<{ guest_ip_hash: string | null; is_anonymous: boolean }[]>`
    select g.guest_ip_hash, u.is_anonymous from generations g join "user" u on u.id = g.user_id where g.id = ${gen.id}`;
  expect(row.is_anonymous).toBe(true);
  expect(row.guest_ip_hash).toMatch(/^[0-9a-f]{32}$/); // a keyed hash, never the IP
  expect(row.guest_ip_hash).not.toContain(g.ip);

  const again = await expectProblem(await generate(g), 403, "SIGN_UP_REQUIRED");
  expect(again.detail).toMatch(/free image/);
  const list = await (await g.ctx.get("/api/v1/generations?limit=10")).json();
  expect(list.data.map((x: { id: string }) => x.id)).toEqual([gen.id]);
  // The guest may cancel its own generation.
  expect((await g.ctx.post(`/api/v1/generations/${gen.id}/cancel`)).status()).toBe(200);
});

test("paid and account writes are 403 SIGN_UP_REQUIRED for a guest; One photo: 1 character with 1 photo", async ({ playwright, baseURL }) => {
  const g = await newGuest(playwright, baseURL!);
  await expectProblem(await g.ctx.post("/api/v1/videos", { data: {} }), 403, "SIGN_UP_REQUIRED");
  await expectProblem(await g.ctx.post("/api/v1/videos/talking", { data: {} }), 403, "SIGN_UP_REQUIRED");
  await expectProblem(await g.ctx.delete("/api/v1/account", { data: {} }), 403, "SIGN_UP_REQUIRED");

  const c = await g.ctx.post("/api/v1/characters", { data: { name: "Photo 1", consent } });
  expect(c.status(), await c.text()).toBe(201);
  const charId = (await c.json()).id as string;
  await expectProblem(await g.ctx.post(`/api/v1/characters/${charId}/loras`, { data: { baseModel: "sdxl", preset: "quick" } }), 403, "SIGN_UP_REQUIRED");
  const second = await expectProblem(await g.ctx.post("/api/v1/characters", { data: { name: "Photo 2", consent } }), 403, "SIGN_UP_REQUIRED");
  expect(second.detail).toMatch(/one photo/);

  const file = (name: string) => ({ fileName: name, contentType: "image/jpeg", sizeBytes: 50_000 });
  await expectProblem(
    await g.ctx.post(`/api/v1/characters/${charId}/photos/uploads`, { data: { files: [file("a.jpg"), file("b.jpg")] } }),
    403,
    "SIGN_UP_REQUIRED",
  );
  const one = await g.ctx.post(`/api/v1/characters/${charId}/photos/uploads`, { data: { files: [file("a.jpg")] } });
  expect(one.status(), await one.text()).toBe(201);

  // Reads stay open, and the guest can delete its own character.
  expect((await g.ctx.get("/api/v1/me")).status()).toBe(200);
  expect((await g.ctx.delete(`/api/v1/characters/${charId}`)).status()).toBe(204);
});

test("one guest image per client IP per UTC day: a second guest from the same IP is refused, another IP is fine", async ({ playwright, baseURL }) => {
  const ip = freshIp();
  const a = await newGuest(playwright, baseURL!, ip);
  const b = await newGuest(playwright, baseURL!, ip);
  const first = await generate(a);
  expect(first.status(), await first.text()).toBe(202);
  const refused = await expectProblem(await generate(b), 403, "SIGN_UP_REQUIRED");
  expect(refused.detail).toMatch(/this network/);
  const c = await newGuest(playwright, baseURL!);
  const other = await generate(c);
  expect(other.status(), await other.text()).toBe(202);
  for (const [g, r] of [[a, first], [c, other]] as const) await g.ctx.post(`/api/v1/generations/${(await r.json()).id}/cancel`);
});

test("site-wide: once 30 guest images are made today, the next guest is asked to sign up", async ({ playwright, baseURL }) => {
  const seeder = await newGuest(playwright, baseURL!);
  const tag = `seed-${randomUUID().slice(0, 8)}`;
  await db()`insert into generations (user_id, base_model, face_method, prompt, num_images, seed, settings, status, stage, progress, guest_ip_hash)
    select ${seeder.userId}, 'sdxl', 'prompt_only', 'seeded guest image', 1, 1,
           ${db().json({ steps: 20, guidanceScale: 5, width: 768, height: 768, identityStrength: 0.8, loraStrength: 0.9 })},
           'succeeded', 'done', 100, ${tag}::text || '-' || n::text
      from generate_series(1, 30) n`;
  try {
    const g = await newGuest(playwright, baseURL!);
    const body = await expectProblem(await generate(g), 403, "SIGN_UP_REQUIRED");
    expect(body.detail).toMatch(/all used up/);
  } finally {
    await db()`delete from generations where user_id = ${seeder.userId} and guest_ip_hash like ${tag + "-%"}`;
  }
});

test("signing up as a guest moves the image, the photo character and their files to the new account", async ({ playwright, baseURL }) => {
  db(); // loads the env for the storage helpers
  const g = await newGuest(playwright, baseURL!);
  const c = await g.ctx.post("/api/v1/characters", { data: { name: "Photo 1", consent } });
  expect(c.status(), await c.text()).toBe(201);
  const charId = (await c.json()).id as string;
  await addReferencePhoto(g.userId, charId);
  const seeded = await seedGeneration(g.userId, null, { faceMethod: "prompt_only", images: [{ position: 0, arcface: null }] });
  // The seeded (succeeded) generation is the guest's one image already.
  await expectProblem(await generate(g), 403, "SIGN_UP_REQUIRED");
  expect(await countPrefix(`u/${g.userId}/`)).toBe(3); // photo + image + thumbnail

  const email = h1Email("guest-up");
  emails.push(email);
  const up = await retry429(() => g.ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Was A Guest" } }));
  expect(up.status(), await up.text()).toBe(200);
  const userId = await userIdByEmail(email);

  const [gone] = await db()<{ n: number }[]>`select count(*)::int as n from "user" where id = ${g.userId}`;
  expect(gone.n).toBe(0);
  const [acct] = await db()<{ is_anonymous: boolean | null }[]>`select is_anonymous from "user" where id = ${userId}`;
  expect(acct.is_anonymous).toBeFalsy();
  const chars = await db()<{ id: string; user_id: string }[]>`select id, user_id from characters where id = ${charId}`;
  expect(chars).toEqual([{ id: charId, user_id: userId }]);
  const keys = await db()<{ k: string }[]>`
    select storage_key as k from character_photos where character_id = ${charId}
    union all select storage_key from generation_images where generation_id = ${seeded.id}
    union all select thumb_key from generation_images where generation_id = ${seeded.id}`;
  expect(keys).toHaveLength(3);
  for (const { k } of keys) expect(k.startsWith(`u/${userId}/`), k).toBe(true);
  expect(await countPrefix(`u/${userId}/`)).toBe(3);
  expect(await countPrefix(`u/${g.userId}/`)).toBe(0);

  // The same browser is now the account: it sees the image (with a working URL) and the guest caps are gone.
  const got = await g.ctx.get(`/api/v1/generations/${seeded.id}`);
  expect(got.status()).toBe(200);
  const url = (await got.json()).images[0].url as string;
  expect(url).toContain(`u/${userId}/gen/${seeded.id}/`);
  const img = await g.ctx.get(url);
  expect(img.status()).toBe(200);
  const next = await generate(g, { numImages: 2 });
  expect(next.status(), await next.text()).toBe(202);
  expect((await next.json()).numImages).toBe(2);
  await g.ctx.post(`/api/v1/generations/${(await next.json()).id}/cancel`);
});

test("signing in to an existing account as a guest moves the guest's character, renaming a name clash", async ({ playwright, baseURL }) => {
  const owner = await newUser(playwright, baseURL!, "guest-in", { photo: false });
  const g = await newGuest(playwright, baseURL!);
  const c = await g.ctx.post("/api/v1/characters", { data: { name: "H1 guest-in", consent } });
  expect(c.status(), await c.text()).toBe(201);
  const charId = (await c.json()).id as string;
  const res = await retry429(() => g.ctx.post("/api/auth/sign-in/email", { data: { email: owner.email, password: "password123" } }));
  expect(res.status(), await res.text()).toBe(200);
  const rows = await db()<{ id: string; name: string }[]>`select id, name from characters where user_id = ${owner.userId} order by created_at`;
  expect(rows.map((r) => r.id)).toEqual([owner.charId, charId]);
  expect(rows[0].name).toBe("H1 guest-in");
  expect(rows[1].name).toBe(`H1 guest-in (guest ${charId.slice(0, 4)})`);
  const [gone] = await db()<{ n: number }[]>`select count(*)::int as n from "user" where id = ${g.userId}`;
  expect(gone.n).toBe(0);
});
