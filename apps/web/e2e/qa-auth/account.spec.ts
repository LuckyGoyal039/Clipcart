/** (Adopted from hostile QA round 1.)
 * Account deletion: A's rows and files are really gone, B (who shares nothing) is untouched, the old links stop
 * working, and signing up again with A's email starts from nothing.
 */
import { expect, test } from "@playwright/test";
import { PW, cleanupAll, db, exists, expectProblem, seedOwned, signUp } from "./qa1";

test.afterAll(async () => {
  await cleanupAll();
});

test("deleting A erases A completely and leaves B's rows and files alone", async ({ playwright }) => {
  const a = await signUp(playwright, "del-a");
  const b = await signUp(playwright, "del-b");
  const A = await seedOwned(a);
  const B = await seedOwned(b);
  const aPhotoUrl = (await (await a.ctx.get(`/api/v1/characters/${A.charId}/photos`)).json()).data[0].thumbnailUrl as string;
  expect((await fetch(aPhotoUrl)).status).toBe(200);

  // Wrong password or another user's email: nothing happens.
  await expectProblem(await a.ctx.delete("/api/v1/account", { data: { confirmEmail: a.email, password: "not-the-password" } }), 403, "INVALID_PASSWORD");
  await expectProblem(await a.ctx.delete("/api/v1/account", { data: { confirmEmail: b.email, password: PW } }), 422, "CONFIRMATION_MISMATCH");
  // A near miss is still wrong.
  await expectProblem(await a.ctx.delete("/api/v1/account", { data: { confirmEmail: a.email, password: `${PW}x` } }), 403, "INVALID_PASSWORD");
  for (const k of A.keys) expect(await exists(k), k).toBe(true);

  const res = await a.ctx.delete("/api/v1/account", { data: { confirmEmail: a.email, password: PW } });
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json();
  expect(body.deleted).toMatchObject({ characters: 1, photos: 1, generations: 2, images: 1 });

  const sql = db();
  const [left] = await sql<Record<string, number>[]>`
    select (select count(*)::int from "user" where id = ${a.userId}) as users,
           (select count(*)::int from session where user_id = ${a.userId}) as sessions,
           (select count(*)::int from account where user_id = ${a.userId}) as accounts,
           (select count(*)::int from characters where user_id = ${a.userId}) as chars,
           (select count(*)::int from character_photos where character_id = ${A.charId}) as photos,
           (select count(*)::int from generations where user_id = ${a.userId}) as gens,
           (select count(*)::int from generation_images where generation_id = ${A.doneGen}) as images`;
  expect(left).toEqual({ users: 0, sessions: 0, accounts: 0, chars: 0, photos: 0, gens: 0, images: 0 });
  for (const k of A.keys) expect(await exists(k), k).toBe(false);
  expect((await fetch(aPhotoUrl)).status).not.toBe(200);

  // B is untouched: rows, files, session.
  const [kept] = await sql<Record<string, number>[]>`
    select (select count(*)::int from "user" where id = ${b.userId}) as users,
           (select count(*)::int from session where user_id = ${b.userId}) as sessions,
           (select count(*)::int from characters where user_id = ${b.userId}) as chars,
           (select count(*)::int from character_photos where character_id = ${B.charId}) as photos,
           (select count(*)::int from generations where user_id = ${b.userId}) as gens,
           (select count(*)::int from generation_images where generation_id = ${B.doneGen}) as images`;
  expect(kept).toEqual({ users: 1, sessions: 1, chars: 1, photos: 1, gens: 2, images: 1 });
  for (const k of B.keys) expect(await exists(k), k).toBe(true);
  expect((await b.ctx.get(`/api/v1/generations/${B.doneGen}`)).status()).toBe(200);

  // A's old session is dead for writes; a new sign-up with the same email starts empty.
  await expectProblem(await a.ctx.post("/api/v1/characters", { data: { name: "Ghost", consent: { accepted: true, version: "2026-12-v1" } } }), 401, "UNAUTHENTICATED");
  const again = await signUp(playwright, "del-a", a.email);
  expect(again.userId).not.toBe(a.userId);
  expect((await (await again.ctx.get("/api/v1/characters")).json()).data).toEqual([]);
  expect((await (await again.ctx.get("/api/v1/generations")).json()).data).toEqual([]);
  await again.ctx.dispose();
  await a.ctx.dispose();
  await b.ctx.dispose();
});
