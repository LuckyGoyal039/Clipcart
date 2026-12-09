/**
 * Video UI end to end (project `videos-ui`, branded Edge: Playwright's bundled Chromium cannot play H.264).
 * Animate a photo, watch it queue, run the REAL placeholder worker for that one job, play the clip, download it,
 * delete it. Jobs are parked right after the submit and only runVideoWorker un-parks them (support/videos.ts).
 */
import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { createCharacter, signUp } from "../support/flow";
import { characterIdFromUrl } from "../support/fake-analyzer";
import { cleanupVidUsers, jobOf, parkJob, runVideoWorker, seedVideo, trackEmail, vdb, vidEmail, type VidUser } from "../support/videos";

test.afterAll(cleanupVidUsers);

async function setup(page: Page, tag: string): Promise<VidUser> {
  const email = vidEmail(tag);
  trackEmail(email);
  await signUp(page, email);
  await createCharacter(page, `Vid ${tag}`);
  const charId = characterIdFromUrl(page);
  const [row] = await vdb()<{ user_id: string; photo_id: string }[]>`
    select c.user_id, p.id as photo_id from characters c join character_photos p on p.character_id = c.id
     where c.id = ${charId} and p.status = 'accepted' limit 1`;
  return { email, ctx: page.request, userId: row.user_id, charId, photoId: row.photo_id };
}

async function submit(page: Page, click: () => Promise<void>): Promise<string> {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/videos") && r.request().method() === "POST"),
    click(),
  ]);
  expect([200, 202]).toContain(res.status());
  const id = (await res.json()).id as string;
  await parkJob(id);
  return id;
}

test("animate a photo: queued -> real worker -> plays in the browser -> download -> delete", async ({ page }) => {
  const u = await setup(page, "flow");
  await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);
  await expect(page.getByTestId("animate-prompt")).toHaveValue("subtle natural motion");
  await page.getByTestId("animate-prompt").fill("a gentle push out");
  await page.getByTestId("animate-duration-3").click();
  await page.getByTestId("animate-motion-zoom_out").click();
  await page.getByTestId("animate-aspect-square").click();
  const id = await submit(page, () => page.getByTestId("animate-submit").click());

  await page.waitForURL(`**/videos/${id}`);
  await expect(page.getByTestId("video-progress")).toHaveAttribute("data-status", "queued");
  await expect(page.getByTestId("video-cancel")).toBeVisible();
  const job = await jobOf(id);
  const run = await runVideoWorker(job!.id);
  expect(run.code, run.tail).toBe(0);

  // polling flips the page to succeeded
  await expect(page.getByTestId("video-detail")).toHaveAttribute("data-status", "succeeded", { timeout: 30_000 });
  const player = page.getByTestId("video-player");
  await expect(player).toHaveAttribute("poster", /poster\.webp/);
  await expect(player).toHaveAttribute("src", /video\.mp4/);
  // Mute first so the autoplay policy never rejects a play() without a user gesture.
  await player.evaluate((v: HTMLVideoElement) => {
    v.muted = true;
    return v.play();
  });
  await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.5);
  expect(await player.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(768);
  await expect(page.getByTestId("video-error")).toHaveCount(0);

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("video-download").click()]);
  expect(download.suggestedFilename()).toMatch(/^clipcart-[0-9a-f]{8}\.mp4$/);
  const file = await download.path();
  expect(fs.statSync(file!).size).toBeGreaterThan(10_000);

  await page.getByTestId("video-delete").click();
  const dialog = page.getByTestId("video-delete-confirm");
  await dialog.getByRole("button", { name: "Delete" }).click();
  await page.waitForURL("**/videos");
  await expect(page.getByTestId("videos-empty")).toBeVisible();
});

test("cancel a queued video: the badge shows Canceled", async ({ page }) => {
  const u = await setup(page, "cancel");
  await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);
  await expect(page.getByTestId("animate-submit")).toBeEnabled();
  const id = await submit(page, () => page.getByTestId("animate-submit").click());
  await page.waitForURL(`**/videos/${id}`);
  await page.getByTestId("video-cancel").click();
  await expect(page.getByTestId("video-detail")).toHaveAttribute("data-status", "canceled");
  await expect(page.getByTestId("video-status")).toHaveText("Canceled");
  expect(await jobOf(id)).toMatchObject({ status: "failed", last_error: "canceled by user" });
});

test("a failed video shows its message and code", async ({ page }) => {
  const u = await setup(page, "failed");
  const id = await seedVideo(u, { status: "failed", errorCode: "SOURCE_MISSING", errorMessage: "The source image was deleted before the video started." });
  await page.goto(`/videos/${id}`);
  const err = page.getByTestId("video-error");
  await expect(err).toContainText("The source image was deleted before the video started.");
  await expect(page.getByTestId("video-error-code")).toHaveText("SOURCE_MISSING");
  await page.goto("/videos");
  await expect(page.locator('[data-testid="video-item"][data-status="failed"]')).toHaveCount(1);
});

test("a double click on Animate makes exactly one video", async ({ page }) => {
  const u = await setup(page, "dbl");
  await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);
  await expect(page.getByTestId("animate-submit")).toBeEnabled();
  const id = await submit(page, () => page.getByTestId("animate-submit").dblclick());
  await page.waitForURL(`**/videos/${id}`);
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  expect(n).toBe(1);
  await page.goto("/videos");
  await expect(page.getByTestId("video-item")).toHaveCount(1);
  await page.getByTestId("video-filter").getByRole("button", { name: "Queued" }).click();
  await expect(page.getByTestId("video-item")).toHaveCount(1);
  await page.getByTestId("video-filter").getByRole("button", { name: "Done" }).click();
  await expect(page.getByTestId("videos-empty")).toBeVisible();
});
