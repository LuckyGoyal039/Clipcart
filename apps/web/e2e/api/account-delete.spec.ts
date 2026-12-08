/**
 * DELETE /api/v1/account: confirmation and re-auth guards, then a full erasure check (rows in every table that
 * points at the user, jobs of every type, stored files, cookies), and that another user is untouched.
 * Each test user is its own e2e-del-* user; the shared storageState user is never deleted.
 */
import { expect, test } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { expectProblem } from "../support/options-api";
import {
  PASSWORD,
  countPrefix,
  newCharacter,
  putObject,
  residue,
  seedEverything,
  signUpUser,
  withSql,
  type DelUser,
} from "../support/account-seed";

const users: DelUser[] = [];
test.afterAll(async () => {
  for (const u of users) await u.ctx.dispose().catch(() => {});
  await deleteTestUsers(users.map((u) => u.email)); // a no-op for users the test already deleted
});

test("delete account: guards change nothing, then every row and file of the user is gone", async ({ playwright, baseURL }) => {
  test.setTimeout(180_000);
  const a = await signUpUser(playwright, baseURL!, "a");
  const b = await signUpUser(playwright, baseURL!, "b");
  users.push(a, b);
  const seeded = await seedEverything(a);
  const bChar = await newCharacter(b, "Bystander");
  const bKey = `u/${b.userId}/misc/keep.webp`;
  await putObject(bKey);
  expect(await countPrefix(`u/${a.userId}/`)).toBe(seeded.objects);

  // 1. guards: no session, wrong email, wrong password -> nothing deleted
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  await expectProblem(await anon.delete("/api/v1/account", { data: { confirmEmail: a.email, password: PASSWORD } }), 401, "UNAUTHENTICATED");
  await anon.dispose();
  await expectProblem(await a.ctx.delete("/api/v1/account", { data: { confirmEmail: b.email, password: PASSWORD } }), 422, "CONFIRMATION_MISMATCH");
  const t0 = Date.now();
  await expectProblem(await a.ctx.delete("/api/v1/account", { data: { confirmEmail: a.email, password: "wrong-password" } }), 403, "INVALID_PASSWORD");
  expect(Date.now() - t0).toBeGreaterThanOrEqual(900); // slowed down on purpose
  await expectProblem(await a.ctx.delete("/api/v1/account", { data: { confirmEmail: a.email } }), 422, "VALIDATION_FAILED");
  await expectProblem(
    await a.ctx.delete("/api/v1/account", { data: { confirmEmail: a.email, password: PASSWORD, extra: 1 } }),
    422,
    "VALIDATION_FAILED",
  );
  expect(await countPrefix(`u/${a.userId}/`)).toBe(seeded.objects);
  const before = await withSql(async (sql) => {
    const [r] = await sql<{ n: number }[]>`select count(*)::int as n from characters where user_id = ${a.userId}`;
    return r.n;
  });
  expect(before).toBe(2);

  // 2. the real delete (email typed with other case and spaces still matches)
  const oldState = await a.ctx.storageState();
  const res = await a.ctx.delete("/api/v1/account", { data: { confirmEmail: `  ${a.email.toUpperCase()} `, password: PASSWORD } });
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json();
  expect(body).toEqual({
    deleted: { characters: 2, photos: 4, generations: 2, images: 2, jobs: 2, objects: seeded.objects },
    filesPending: false,
  });
  const cookies = res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);
  const expired = (c: string) => /Max-Age=0/i.test(c) || /Expires=Thu, 01 Jan 1970/i.test(c);
  expect(cookies.some((c) => /session_token=;/.test(c) && expired(c)), JSON.stringify(cookies)).toBe(true);
  expect(cookies.some((c) => /session_data=;/.test(c) && expired(c)), JSON.stringify(cookies)).toBe(true);

  // 3. residue: nothing in any table that points at the user, its characters or its generations
  const left = await residue(a.userId, seeded);
  expect(Object.keys(left)).toEqual(expect.arrayContaining(["generations.user_id", "character_photos.character_id", "generation_images.generation_id"]));
  for (const [where, n] of Object.entries(left)) expect(n, where).toBe(0);
  const extra = await withSql(async (sql) => {
    const ids = [a.userId, ...seeded.chars, ...seeded.gens];
    const [u] = await sql<{ n: number }[]>`select count(*)::int as n from "user" where id = ${a.userId}`;
    const [s] = await sql<{ n: number }[]>`select count(*)::int as n from session where user_id = ${a.userId}`;
    const [ac] = await sql<{ n: number }[]>`select count(*)::int as n from account where user_id = ${a.userId}`;
    const [v] = await sql<{ n: number }[]>`select count(*)::int as n from verification where identifier = ${a.email} or value = ${a.userId}`;
    let jobs = 0;
    for (const id of ids) {
      const [j] = await sql<{ n: number }[]>`select count(*)::int as n from jobs where payload::text like ${"%" + id + "%"}`;
      jobs += j.n;
    }
    const [ue] = await sql<{ user_id: string | null }[]>`select user_id from usage_events where id = ${seeded.usageId}`;
    return { user: u.n, session: s.n, account: ac.n, verification: v.n, jobs, usageUser: ue?.user_id, usageKept: Boolean(ue) };
  });
  expect(extra).toEqual({ user: 0, session: 0, account: 0, verification: 0, jobs: 0, usageUser: null, usageKept: true });
  expect(await countPrefix(`u/${a.userId}/`)).toBe(0);

  // 4. the old cookies (including the cached session data) are refused on a write
  const replay = await playwright.request.newContext({ baseURL, storageState: oldState, extraHTTPHeaders: { Origin: baseURL! } });
  const w = await replay.post("/api/v1/characters", { data: { name: "Ghost", consent: { accepted: true, version: "2026-12-v1" } } });
  await expectProblem(w, 401, "UNAUTHENTICATED");
  await expectProblem(await replay.delete("/api/v1/account", { data: { confirmEmail: a.email, password: PASSWORD } }), 401, "UNAUTHENTICATED");
  await replay.dispose();

  // 5. user B is untouched
  const bRows = await withSql(async (sql) => {
    const [c] = await sql<{ n: number }[]>`select count(*)::int as n from characters where id = ${bChar}`;
    const [u] = await sql<{ n: number }[]>`select count(*)::int as n from "user" where id = ${b.userId}`;
    return c.n + u.n;
  });
  expect(bRows).toBe(2);
  expect(await countPrefix(bKey)).toBe(1);
  const me = await b.ctx.get("/api/v1/me");
  expect(me.status()).toBe(200);
});

test("a deleted account can sign up again with the same email as a brand-new user", async ({ playwright, baseURL }) => {
  const a = await signUpUser(playwright, baseURL!, "again");
  users.push(a);
  const res = await a.ctx.delete("/api/v1/account", { data: { confirmEmail: a.email, password: PASSWORD } });
  expect(res.status(), await res.text()).toBe(200);
  expect((await res.json()).deleted).toEqual({ characters: 0, photos: 0, generations: 0, images: 0, jobs: 0, objects: 0 });
  const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  const signIn = await ctx.post("/api/auth/sign-in/email", { data: { email: a.email, password: PASSWORD } });
  expect(signIn.status()).toBe(401);
  const up = await ctx.post("/api/auth/sign-up/email", { data: { email: a.email, password: PASSWORD, name: "Again" } });
  expect(up.status(), await up.text()).toBe(200);
  await ctx.dispose();
});
