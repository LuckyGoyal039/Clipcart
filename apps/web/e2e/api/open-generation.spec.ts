/**
 * Open generation: there is no email allowlist and there are no tiers. Any signed-in user may
 * generate, and every user gets the same daily image limit (50 per UTC day). The Playwright web
 * server no longer adds the test domain to any allowlist, so these users are ordinary sign-ups.
 * NOTE: a run that crosses 00:00 UTC can flake the daily-cap test.
 */
import { expect, test } from "@playwright/test";
import { cancel, cleanupUsers, expectProblem, gen, me, newUser, seedRows, usage } from "../support/options-api";

const DAILY_LIMIT = 50;

test.afterAll(cleanupUsers);

test("a brand-new signed-up user can queue a generation (202), never 403", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "open");
  const res = await gen(u, { numImages: 1, faceMethod: "prompt_only" });
  expect(res.status(), await res.text()).toBe(202);
  const g = await res.json();
  try {
    expect(res.headers()["location"]).toBe(`/api/v1/generations/${g.id}`);
    expect(g.status).toBe("queued");
    expect((await me(u)).usageToday.images).toBe(1);
  } finally {
    await cancel(u, g.id);
  }
});

test("/me shows the single 50/day limit and no tier or allowlist flag", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "openme", { photo: false });
  const m = await me(u);
  expect(m.email).toBe(u.email);
  expect(m.limits.imagesPerDay).toBe(DAILY_LIMIT);
  expect(m.limits.queuedJobs).toBe(3);
  expect(m.usageToday.images).toBe(0);
  expect(typeof m.generationEnabled).toBe("boolean");
  expect(m).not.toHaveProperty("tier");
  expect(m).not.toHaveProperty("canGenerate");
});

test("the daily cap still blocks at 50, per user: a capped user is 429, a fresh one is not", async ({ playwright, baseURL }) => {
  const capped = await newUser(playwright, baseURL!, "opencap");
  const fresh = await newUser(playwright, baseURL!, "openfresh");
  await seedRows(capped, usage(DAILY_LIMIT));
  const m = await me(capped);
  expect(m.usageToday.images).toBe(DAILY_LIMIT);
  expect(m.limits.imagesPerDay).toBe(DAILY_LIMIT);

  const res = await gen(capped, { numImages: 1, faceMethod: "prompt_only" });
  const body = await expectProblem(res, 429, "USER_DAILY_LIMIT");
  expect(body.detail).toBe(`You have used ${DAILY_LIMIT} of ${DAILY_LIMIT} images today. This needs 1. Resets at 00:00 UTC.`);
  expect(Number(res.headers()["retry-after"])).toBeGreaterThan(0);

  // Another user's usage does not count against this one.
  const ok = await gen(fresh, { numImages: 4, faceMethod: "prompt_only" });
  expect(ok.status(), await ok.text()).toBe(202);
  await cancel(fresh, (await ok.json()).id);
});
