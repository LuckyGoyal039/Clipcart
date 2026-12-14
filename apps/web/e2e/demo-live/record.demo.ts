import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/*
 * Records the product demo on the LIVE site with the existing demo account (its character, images and
 * videos are already made). Browse-only: it never presses Generate, so it starts no GPU job and costs nothing.
 * Runs on GitHub (.github/workflows/demo-video.yml), never on the laptop. Output: $DEMO_VIDEO_DIR/*.webm.
 */
const EMAIL = process.env.DEMO_EMAIL ?? "";
const PASSWORD = process.env.DEMO_PASSWORD ?? "";
const OUT_DIR = path.resolve(process.env.DEMO_VIDEO_DIR ?? "demo-video");
const VIEWPORT = { width: 1440, height: 900 };

test.skip(!EMAIL || !PASSWORD, "DEMO_EMAIL and DEMO_PASSWORD are not set");

async function typeLikeAPerson(page: Page, testId: string, text: string) {
  const field = page.getByTestId(testId);
  await field.click();
  await field.pressSequentially(text, { delay: 35 });
}

/** A slow scroll, in small wheel steps, so the video reads like a person scrolling. */
async function scroll(page: Page, px: number, stepMs = 40) {
  const step = px > 0 ? 60 : -60;
  for (let done = 0; Math.abs(done) < Math.abs(px); done += step) {
    await page.mouse.wheel(0, step);
    await page.waitForTimeout(stepMs);
  }
}

async function settle(page: Page, ms = 1500) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

test("ClipCart demo on the live site", async ({ browser, baseURL }) => {
  test.setTimeout(10 * 60_000);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const context = await browser.newContext({ baseURL, viewport: VIEWPORT, colorScheme: "light", recordVideo: { dir: OUT_DIR, size: VIEWPORT } });
  const page = await context.newPage();

  // 1. Landing page
  await page.goto("/");
  await settle(page, 2500);
  await scroll(page, 900);
  await page.waitForTimeout(1200);
  await scroll(page, -900, 20);

  // 2. Sign in with the demo account
  await page.goto("/sign-in");
  await page.getByTestId("auth-email").waitFor();
  await typeLikeAPerson(page, "auth-email", EMAIL);
  await page.getByTestId("auth-password").fill(PASSWORD);
  await page.waitForTimeout(500);
  await page.getByTestId("auth-submit").click();
  await page.waitForURL("**/home", { timeout: 60_000 });
  await settle(page, 2500);
  await scroll(page, 700);
  await page.waitForTimeout(1500);

  // 3. The character and its checked photos
  await page.goto("/characters");
  await settle(page);
  await page.getByTestId("character-card").first().click();
  await page.waitForURL(/\/characters\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  await settle(page, 2500);
  await scroll(page, 600);
  await page.waitForTimeout(1500);

  // 4. Gallery: the same face in every scene, then one image with its face-match score
  await page.goto("/gallery");
  await settle(page, 2500);
  const items = page.getByTestId("gallery-item");
  await expect(items.first()).toBeVisible({ timeout: 30_000 });
  for (let i = 0; i < Math.min(4, await items.count()); i++) {
    await items.nth(i).hover();
    await page.waitForTimeout(600);
  }
  await scroll(page, 500);
  await page.waitForTimeout(1200);
  await scroll(page, -500, 20);
  await items.first().click();
  await settle(page, 3500);

  // 5. Videos: an animated clip, then the talking video (played a few seconds each)
  await page.goto("/videos");
  await settle(page, 2000);
  const videos = page.getByTestId("video-item");
  await expect(videos.first()).toBeVisible({ timeout: 30_000 });
  const talking = videos.filter({ has: page.getByTestId("video-talking-badge") });
  const picks = [videos.filter({ hasNot: page.getByTestId("video-talking-badge") }).first(), talking.first()];
  for (const pick of picks) {
    if (!(await pick.count())) continue;
    await page.goto("/videos");
    await settle(page, 1200);
    await pick.click();
    await page.waitForURL(/\/videos\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    const player = page.getByTestId("video-player");
    await expect(player).toBeVisible({ timeout: 30_000 });
    await player.evaluate((v) => {
      const el = v instanceof HTMLVideoElement ? v : v.querySelector("video");
      if (el) {
        el.muted = true;
        void el.play();
      }
    });
    await page.waitForTimeout(7000);
  }

  // 6. Create: what a new request looks like (nothing is submitted)
  await page.goto("/create");
  await settle(page, 3000);

  // 7. The system design page: architecture, numbers with a hovered bar
  await page.goto("/how-it-works");
  await settle(page, 2500);
  await page.locator("#architecture").scrollIntoViewIfNeeded();
  await page.waitForTimeout(3500);
  await page.locator("#numbers").scrollIntoViewIfNeeded();
  await page.waitForTimeout(1200);
  const bar = page.getByTestId("how-bar-time-image");
  if (await bar.count()) {
    await bar.hover();
    await page.waitForTimeout(2500);
  }
  await scroll(page, 700);
  await page.waitForTimeout(1500);

  // 8. Face-lock test results
  await page.goto("/leaderboard");
  await settle(page, 2500);
  await scroll(page, 900);
  await page.waitForTimeout(2000);

  await context.close();
});
