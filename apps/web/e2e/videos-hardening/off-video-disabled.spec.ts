/**
 * Videos switched off (VIDEO_ENABLED unset: off). Adopted from the hostile V2 round; project `videos-off`, which needs
 * a server started WITHOUT VIDEO_ENABLED. POST answers 503 VIDEO_DISABLED before anything else; reading, cancelling
 * and deleting existing videos still work; the UI hides Animate and explains the switch-off before any input.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { cleanupUsers, hdb, newUser, postVideo, seedImage, seedVideo, type HUser } from "./support";

test.afterAll(cleanupUsers);
test.describe.configure({ mode: "serial" });

let u: HUser;
let storage: Awaited<ReturnType<import("@playwright/test").BrowserContext["storageState"]>>;
test.beforeAll(async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  u = await newUser(null, baseURL!, "off", ctx.request);
  storage = await ctx.storageState();
  await ctx.close();
});
test.use({ storageState: async ({}, use) => use(storage) });

test("POST is 503 VIDEO_DISABLED for a valid body, an invalid body, a foreign source and a replay key; nothing is written", async ({ page }) => {
  const req = page.request;
  const valid = { source: { kind: "character_photo", photoId: u.photoId }, prompt: "off" };
  for (const [data, headers] of [
    [valid, {}],
    [{ ...valid, durationS: 99 }, {}],
    [{ ...valid, source: { kind: "character_photo", photoId: randomUUID() } }, {}],
    [valid, { "Idempotency-Key": randomUUID() }],
  ] as const) {
    const res = await req.post("/api/v1/videos", { data, headers });
    const body = await expectProblem(res, 503, "VIDEO_DISABLED");
    expect(body.detail).toBe("Making videos is turned off right now. Try again later.");
  }
  const [{ n }] = await hdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  expect(n).toBe(0);
  void postVideo;
});

test("existing videos stay readable, cancellable and deletable while videos are off", async ({ page }) => {
  const req = page.request;
  const done = await seedVideo(u, { status: "succeeded" });
  const queued = await seedVideo(u, { status: "queued", withJob: "waiting" });
  expect((await req.get("/api/v1/videos")).status()).toBe(200);
  expect((await req.get(`/api/v1/videos/${done}`)).status()).toBe(200);
  expect((await req.get(`/api/v1/videos/${done}/download`, { maxRedirects: 0 })).status()).toBe(302);
  expect((await req.post(`/api/v1/videos/${queued}/cancel`)).status()).toBe(200);
  expect((await req.delete(`/api/v1/videos/${queued}`)).status()).toBe(204);
});

test("UI: the Animate page shows the switch-off note instead of the form", async ({ page }) => {
  await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);
  await expect(page.getByTestId("videos-off")).toContainText("Making videos is turned off right now");
  await expect(page.getByTestId("animate-form")).toHaveCount(0);
  await expect(page.getByTestId("animate-submit")).toHaveCount(0);
});

test("UI: the feature is hidden or explained BEFORE the user fills the form (entry points and the form itself)", async ({ page }) => {
  const { generationId } = await seedImage(u);
  // the generation page's Animate button, the character photo's Animate action, and the form
  await page.goto(`/generations/${generationId}`);
  await page.waitForLoadState("networkidle");
  const animateImage = await page.getByTestId("animate-image").count();
  await page.goto(`/characters/${u.charId}`);
  await page.waitForLoadState("networkidle");
  const animatePhoto = await page.locator('a[href*="/videos/new?characterId="]').count();
  await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);
  await page.waitForLoadState("networkidle");
  const explained = await page.getByText(/turned off|switched off|not available|disabled/i).count();
  const submitEnabled = await page.getByTestId("animate-submit").isEnabled().catch(() => false);
  test.info().annotations.push({
    type: "video-off-ui",
    description: `animate-image buttons=${animateImage}, photo Animate links=${animatePhoto}, form explains=${explained > 0}, submit enabled=${submitEnabled}`,
  });
  expect(animateImage + animatePhoto === 0 || explained > 0, "the UI neither hides nor explains that videos are off").toBe(true);
  // the owner's rule: both, before anything is filled in
  expect(animateImage, "the generation page offers Animate while videos are off").toBe(0);
  expect(animatePhoto, "a character photo offers Animate while videos are off").toBe(0);
  expect(explained, "the Animate page does not explain that videos are off").toBeGreaterThan(0);
  expect(submitEnabled).toBe(false);
});
