/** (Adopted from hostile QA round 1.)
 * Characters per user: 5 (design §8, openapi LimitReached `CHARACTER_LIMIT`, /me `limits.characters`). The 6th is
 * 429 CHARACTER_LIMIT, parallel creates never pass the cap together, and deleting one frees a slot.
 */
import { expect, test } from "@playwright/test";
import { CONSENT, cleanupAll, db, expectProblem, newCharacter, signUp } from "./qa1";

test.afterAll(async () => {
  await cleanupAll();
});

const count = async (userId: string) =>
  (await db()<{ n: number }[]>`select count(*)::int as n from characters where user_id = ${userId}`)[0].n;

test("the 6th character is 429 CHARACTER_LIMIT; deleting one frees a slot; /me says 5", async ({ playwright }) => {
  const u = await signUp(playwright, "limit");
  expect((await (await u.ctx.get("/api/v1/me")).json()).limits.characters).toBe(5);
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push(await newCharacter(u, `Limit ${i}`));
  const body = await expectProblem(await u.ctx.post("/api/v1/characters", { data: { name: "Sixth", consent: CONSENT } }), 429, "CHARACTER_LIMIT");
  expect(body.detail).toContain("5");
  expect(await count(u.userId)).toBe(5);
  expect((await u.ctx.delete(`/api/v1/characters/${ids[0]}`)).status()).toBe(204);
  await newCharacter(u, "Sixth");
  expect(await count(u.userId)).toBe(5);
  await u.ctx.dispose();
});

test("parallel creates never pass the cap together", async ({ playwright }) => {
  const u = await signUp(playwright, "limitrace");
  for (let i = 0; i < 3; i++) await newCharacter(u, `Race base ${i}`);
  const res = await Promise.all(
    Array.from({ length: 6 }, (_, i) => u.ctx.post("/api/v1/characters", { data: { name: `Race ${i}`, consent: CONSENT } })),
  );
  const statuses = res.map((r) => r.status()).sort();
  expect(statuses.filter((s) => s === 201)).toHaveLength(2);
  expect(statuses.filter((s) => s === 429)).toHaveLength(4);
  expect(await count(u.userId)).toBe(5);
  await u.ctx.dispose();
});
