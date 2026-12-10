/**
 * Video controls UI (V3, project `videos-ui`, branded Edge): the camera picker, intensity, the end frame picker,
 * the real placeholder worker for one job, and the details; then the phone layout (390 px) and reduced motion.
 * Users are e2e-v3-*@test.clipcart.local, signed in through the API (cookies copied to the page). Jobs are parked
 * right after each submit; only runVideoWorker un-parks one.
 *
 * Precondition: no pre-V3 video worker online (it would narrow the capabilities and grey out the V3 options).
 */
import { expect, test, type Page } from "@playwright/test";
import {
  V3_EMAIL_LIKE,
  type VidUser,
  cleanupVidUsers,
  jobOf,
  newVidUser,
  parkJob,
  runVideoWorker,
  seedImage,
  vdb,
} from "../support/videos";

test.afterAll(cleanupVidUsers);

const V3 = { prefix: "e2e-v3" };

async function signIn(page: Page, u: VidUser) {
  await page.context().addCookies((await u.ctx.storageState()).cookies);
}

async function submit(page: Page, click: () => Promise<void>): Promise<{ id: string; body: Record<string, unknown> }> {
  const [req, res] = await Promise.all([
    page.waitForRequest((r) => r.url().endsWith("/api/v1/videos") && r.method() === "POST"),
    page.waitForResponse((r) => r.url().endsWith("/api/v1/videos") && r.request().method() === "POST"),
    click(),
  ]);
  expect([200, 202], await res.text()).toContain(res.status());
  const id = (await res.json()).id as string;
  await parkJob(id);
  return { id, body: req.postDataJSON() as Record<string, unknown> };
}

const intensity = (page: Page) => page.getByTestId("animate-intensity");

test.describe("desktop", () => {
  test("pick a camera, set the intensity, choose an end frame, animate, run the worker, read the details", async ({ page, playwright, baseURL }) => {
    test.setTimeout(300_000);
    const u = await newVidUser(playwright, baseURL!, "ui", V3);
    const end = await seedImage(u, "the end frame");
    await signIn(page, u);
    await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);

    const cams = page.getByTestId("animate-motion").getByRole("radio");
    await expect(cams).toHaveCount(18);
    await expect(page.getByTestId("animate-motion-auto")).toHaveAttribute("aria-checked", "true");
    await expect(intensity(page)).toHaveAttribute("aria-valuetext", "50 · Medium");

    await page.getByTestId("animate-motion-dolly_in").click();
    await intensity(page).focus();
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
    await expect(intensity(page)).toHaveAttribute("aria-valuetext", "70 · Medium");
    await expect(page.getByTestId("animate-camera-hint")).toContainText("Pushes in toward the subject's face.");

    await page.getByTestId("animate-motion-static").click();
    await expect(intensity(page)).toBeDisabled();
    await expect(page.getByText("Static has no camera move.")).toBeVisible();
    await page.getByTestId("animate-motion-dolly_in").click();
    await expect(intensity(page)).toBeEnabled();
    await expect(intensity(page)).toHaveAttribute("aria-valuetext", "70 · Medium");

    // the end frame picker: Generated tab -> the seeded image -> closes, the thumbnail shows
    await page.getByTestId("animate-end-choose").click();
    const dialog = page.getByTestId("end-picker");
    await expect(dialog).toBeVisible();
    await page.getByTestId("end-picker-tab-generated").click();
    const item = dialog.locator(`[data-testid="end-picker-item"][data-id="${end.imageId}"]`);
    await item.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("animate-end-thumb")).toBeVisible();
    // Esc closes a second open, and focus returns to the opener
    await page.getByTestId("animate-end-change").click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("animate-end-change")).toBeFocused();

    await page.getByTestId("animate-duration-3").click();
    await page.getByTestId("animate-aspect-square").click();
    const { id, body } = await submit(page, () => page.getByTestId("animate-submit").click());
    expect(body).toMatchObject({ camera: "dolly_in", intensity: 70, durationS: 3, aspect: "square", endFrame: { kind: "generation_image", imageId: end.imageId } });
    expect(body).not.toHaveProperty("motion");
    const [row] = await vdb()<{ motion: string; settings: Record<string, unknown> }[]>`select motion, settings from videos where id = ${id}`;
    expect(row).toEqual({
      motion: "zoom_in",
      settings: { v: 1, camera: "dolly_in", intensity: 70, end: { kind: "generation_image", imageId: end.imageId, generationId: end.generationId } },
    });

    await page.waitForURL(`**/videos/${id}`);
    const run = await runVideoWorker((await jobOf(id))!.id, V3_EMAIL_LIKE);
    expect(run.code, run.tail).toBe(0);
    await expect(page.getByTestId("video-detail")).toHaveAttribute("data-status", "succeeded", { timeout: 30_000 });
    const player = page.getByTestId("video-player");
    await player.evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      return v.play();
    });
    await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.5);
    await expect(page.getByTestId("video-camera")).toHaveText("3 s · Dolly in");
    await expect(page.getByTitle("70 · Medium")).toBeVisible();
    await expect(page.getByTestId("video-end-frame")).toHaveAttribute("data-state", "ready");
    await expect(page.getByTitle("kenburns@2")).toBeVisible();

    // a second form: choose then remove the end frame -> the payload has no endFrame
    await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);
    await page.getByTestId("animate-end-choose").click();
    await page.getByTestId("end-picker-tab-generated").click();
    await page.locator(`[data-testid="end-picker-item"][data-id="${end.imageId}"]`).click();
    await page.getByTestId("animate-end-remove").click();
    await expect(page.getByTestId("animate-end-choose")).toBeVisible();
    const second = await submit(page, () => page.getByTestId("animate-submit").click());
    expect(second.body).not.toHaveProperty("endFrame");
    expect(second.body).toMatchObject({ camera: "auto", intensity: 50 });
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("no sideways scroll, 44 px tiles, the picker fits, taps work, Animate is reachable", async ({ page, playwright, baseURL }) => {
    test.setTimeout(180_000);
    const u = await newVidUser(playwright, baseURL!, "phone", V3);
    await seedImage(u, "phone end");
    await signIn(page, u);
    await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);
    await expect(page.getByTestId("animate-motion")).toBeVisible();
    const noSideScroll = () => page.evaluate(() => document.documentElement.scrollWidth);
    expect(await noSideScroll()).toBeLessThanOrEqual(390);

    const tiles = page.getByTestId("animate-motion").getByRole("radio");
    await expect(tiles).toHaveCount(18);
    for (const box of await tiles.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON() as DOMRect))) {
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }

    await page.getByTestId("animate-end-choose").tap();
    const dialog = page.getByTestId("end-picker");
    await expect(dialog).toBeVisible();
    await page.getByTestId("end-picker-tab-generated").tap();
    await expect(dialog.getByTestId("end-picker-item").first()).toBeVisible();
    const db = (await dialog.boundingBox())!;
    expect(db.x).toBeGreaterThanOrEqual(0);
    expect(db.y).toBeGreaterThanOrEqual(0);
    expect(db.x + db.width).toBeLessThanOrEqual(390);
    expect(db.y + db.height).toBeLessThanOrEqual(844);
    expect(await noSideScroll()).toBeLessThanOrEqual(390);
    await dialog.getByTestId("end-picker-item").first().tap();
    await expect(dialog).toHaveCount(0);

    await page.getByTestId("animate-motion-crane_up").tap();
    await expect(page.getByTestId("animate-motion-crane_up")).toHaveAttribute("aria-checked", "true");

    const go = page.getByTestId("animate-submit");
    await go.scrollIntoViewIfNeeded();
    await expect(go).toBeVisible();
    await expect(go).toBeEnabled();
    const { body } = await submit(page, () => go.tap());
    expect(body).toMatchObject({ camera: "crane_up" });
    expect(body.endFrame).toMatchObject({ kind: "generation_image" });
  });
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("the checked tile's preview does not animate", async ({ page, playwright, baseURL }) => {
    const u = await newVidUser(playwright, baseURL!, "rm", V3);
    await signIn(page, u);
    await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);
    const img = page.getByTestId("animate-motion-auto").locator("img");
    await expect(img).toBeVisible();
    expect(await img.evaluate((el) => el.getAnimations().length)).toBe(0);
  });
});
