/** (Adopted from the hostile round.)
 * Sessions around a delete: double / concurrent deletes, old cookies dead (FINAL-PLAN §2.1 step 6 + "Cookie cache":
 * writes re-read the session so a replayed cookie gets 401; GETs may read the now-empty lists for up to 5 min).
 */
import { expect, test } from "@playwright/test";
import {
  BASE,
  PW,
  cleanupAll,
  db,
  delAccount,
  expectNoResidue,
  expectProblem,
  newCharacter,
  residue,
  seedSmall,
  signIn,
  signUp,
} from "../support/h2";

test.afterAll(async () => {
  await cleanupAll();
});

const ok = (email: string) => ({ confirmEmail: email, password: PW });

test("double delete in sequence: the second request gets 401 (session gone)", async ({ playwright }) => {
  const u = await signUp(playwright, "dbl");
  const r1 = await delAccount(u.ctx, ok(u.email));
  expect(r1.status(), await r1.text()).toBe(200);
  await expectProblem(await delAccount(u.ctx, ok(u.email)), 401, "UNAUTHENTICATED");
});

test("the client that ignores the expiring Set-Cookie (replays its old cookies) is refused on every write", async ({ playwright }) => {
  const u = await signUp(playwright, "replay");
  const s = await seedSmall(u);
  const oldState = await u.ctx.storageState();
  const r = await delAccount(u.ctx, ok(u.email));
  expect(r.status(), await r.text()).toBe(200);
  const replay = await playwright.request.newContext({ baseURL: BASE, storageState: oldState, extraHTTPHeaders: { Origin: BASE } });
  await expectProblem(
    await replay.post("/api/v1/characters", { data: { name: "Ghost", consent: { accepted: true, version: "2026-12-v1" } } }),
    401,
    "UNAUTHENTICATED",
  );
  await expectProblem(
    await replay.post("/api/v1/generations", { data: { characterId: s.chars[0], prompt: "a portrait in a park" } }),
    401,
    "UNAUTHENTICATED",
  );
  await expectProblem(await replay.delete(`/api/v1/characters/${s.chars[0]}`), 401, "UNAUTHENTICATED");
  await expectProblem(await delAccount(replay, ok(u.email)), 401, "UNAUTHENTICATED");
  await replay.dispose();
  expectNoResidue(await residue(u.userId, s));
});

test("replayed old cookie on GET lists never shows the deleted data (401 or an empty list)", async ({ playwright }) => {
  const u = await signUp(playwright, "getreplay");
  const s = await seedSmall(u);
  await u.ctx.get("/api/v1/characters"); // warm the cookie cache
  const oldState = await u.ctx.storageState();
  const r = await delAccount(u.ctx, ok(u.email));
  expect(r.status(), await r.text()).toBe(200);
  const replay = await playwright.request.newContext({ baseURL: BASE, storageState: oldState, extraHTTPHeaders: { Origin: BASE } });
  for (const p of ["/api/v1/characters", "/api/v1/generations"]) {
    const g = await replay.get(p);
    expect([200, 401], p).toContain(g.status());
    if (g.status() === 200) expect((await g.json()).data, p).toEqual([]);
  }
  const one = await replay.get(`/api/v1/characters/${s.chars[0]}`);
  expect([401, 404]).toContain(one.status());
  const gen = await replay.get(`/api/v1/generations/${s.gens[0]}`);
  expect([401, 404]).toContain(gen.status());
  await replay.dispose();
});

test("a second device's session dies too: its writes and its own delete get 401", async ({ playwright }) => {
  const u = await signUp(playwright, "twodev");
  const other = await signIn(playwright, u.email);
  const [before] = await db()<{ n: number }[]>`select count(*)::int as n from session where user_id = ${u.userId}`;
  expect(before.n).toBe(2);
  const r = await delAccount(u.ctx, ok(u.email));
  expect(r.status(), await r.text()).toBe(200);
  await expectProblem(
    await other.post("/api/v1/characters", { data: { name: "Ghost", consent: { accepted: true, version: "2026-12-v1" } } }),
    401,
    "UNAUTHENTICATED",
  );
  await expectProblem(await delAccount(other, ok(u.email)), 401, "UNAUTHENTICATED");
  const [after] = await db()<{ n: number }[]>`select count(*)::int as n from session where user_id = ${u.userId}`;
  expect(after.n).toBe(0);
  await other.dispose();
});

test("the other device can delete the account too (any valid session of the user)", async ({ playwright }) => {
  const u = await signUp(playwright, "otherdel");
  const other = await signIn(playwright, u.email);
  const r = await delAccount(other, ok(u.email));
  expect(r.status(), await r.text()).toBe(200);
  await expectProblem(await delAccount(u.ctx, ok(u.email)), 401, "UNAUTHENTICATED");
  await other.dispose();
});

test("signed-out session cannot delete (401), account kept", async ({ playwright }) => {
  const u = await signUp(playwright, "signedout");
  const st = await u.ctx.storageState();
  const so = await u.ctx.post("/api/auth/sign-out", { data: {} });
  expect(so.status()).toBe(200);
  const replay = await playwright.request.newContext({ baseURL: BASE, storageState: st, extraHTTPHeaders: { Origin: BASE } });
  await expectProblem(await delAccount(replay, ok(u.email)), 401, "UNAUTHENTICATED");
  await replay.dispose();
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from "user" where id = ${u.userId}`;
  expect(x.n).toBe(1);
});

async function concurrent(statuses: number[]) {
  for (const s of statuses) expect([200, 401], `statuses ${statuses}`).toContain(s);
  expect(statuses.filter((s) => s === 200).length, `statuses ${statuses}`).toBeGreaterThanOrEqual(1);
}

test("two concurrent deletes on the same session: no 5xx, at least one 200, everything erased", async ({ playwright }) => {
  const u = await signUp(playwright, "conc2");
  const s = await seedSmall(u);
  const rs = await Promise.all([delAccount(u.ctx, ok(u.email)), delAccount(u.ctx, ok(u.email))]);
  await concurrent(rs.map((r) => r.status()));
  expectNoResidue(await residue(u.userId, s));
});

test("three concurrent deletes from three sessions: no 5xx, at least one 200, everything erased", async ({ playwright }) => {
  const u = await signUp(playwright, "conc3");
  const s = await seedSmall(u);
  const c2 = await signIn(playwright, u.email);
  const c3 = await signIn(playwright, u.email);
  const rs = await Promise.all([delAccount(u.ctx, ok(u.email)), delAccount(c2, ok(u.email)), delAccount(c3, ok(u.email))]);
  const bodies = await Promise.all(rs.map(async (r) => `${r.status()} ${await r.text()}`));
  for (const r of rs) expect(r.status(), bodies.join("\n")).toBeLessThan(500);
  await concurrent(rs.map((r) => r.status()));
  expectNoResidue(await residue(u.userId, s));
  await c2.dispose();
  await c3.dispose();
});

test("concurrent delete and character create: either order, never a half-state (no rows survive)", async ({ playwright }) => {
  const u = await signUp(playwright, "conccreate");
  const s = await seedSmall(u);
  const [d, c] = await Promise.all([
    delAccount(u.ctx, ok(u.email)),
    u.ctx.post("/api/v1/characters", { data: { name: "Racer", consent: { accepted: true, version: "2026-12-v1" } } }),
  ]);
  expect(d.status(), await d.text()).toBe(200);
  expect([201, 401, 404, 409, 422, 500]).toContain(c.status()); // the create may lose; the delete must win
  expectNoResidue(await residue(u.userId, s));
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from characters where user_id = ${u.userId}`;
  expect(x.n).toBe(0);
});

test("wrong-password attempt racing a correct delete does not break it", async ({ playwright }) => {
  const u = await signUp(playwright, "racewrong");
  await newCharacter(u);
  const [bad, good] = await Promise.all([
    delAccount(u.ctx, { confirmEmail: u.email, password: "nope-nope-nope" }),
    delAccount(u.ctx, ok(u.email)),
  ]);
  expect([401, 403]).toContain(bad.status());
  expect(good.status(), await good.text()).toBe(200);
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from "user" where id = ${u.userId}`;
  expect(x.n).toBe(0);
});
