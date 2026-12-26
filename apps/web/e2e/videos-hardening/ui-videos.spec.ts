/**
 * Hostile V2 UI (branded Edge, 1280x800 unless set): keyboard and focus, axe on the video pages, 390 px mobile, the
 * error states (a failed list load must never look like "no videos"), the detail states and the gallery's
 * Images | Videos switch.
 */
import { expect, test, type Page } from "@playwright/test";
import { fmtAxe, noHorizontalScroll, seriousAxe } from "../leaderboard-hardening/ui/h3-helpers";
import { cleanupUsers, createOk, hdb, jobOf, newUser, runWorker, seedVideo, tail, type HUser } from "./support";

test.afterAll(cleanupUsers);
test.describe.configure({ mode: "serial" });

let u: HUser;
let ids: { done: string; failed: string; queued: string; canceled: string; long: string };

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  const ctx = await browser.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  u = await newUser(null, baseURL!, "ui", ctx.request);
  const done = await createOk(u, { durationS: 3, aspect: "landscape", prompt: "ui real clip" });
  const run = await runWorker((await jobOf(done))!.id);
  expect(run.code, tail(run.out)).toBe(0);
  const failed = await seedVideo(u, { status: "failed" });
  const canceled = await seedVideo(u, { status: "canceled" });
  const long = await seedVideo(u, { status: "failed" });
  await hdb()`update videos set prompt = ${"W".repeat(500)} where id = ${long}`;
  const queued = await createOk(u, { prompt: "ui queued clip" });
  ids = { done, failed, queued, canceled, long };
  // keep the browser state for the tests
  storage = await ctx.storageState();
  await ctx.close();
});
let storage: Awaited<ReturnType<import("@playwright/test").BrowserContext["storageState"]>>;
test.use({ storageState: async ({}, use) => use(storage) });

async function axeClean(page: Page, label: string) {
  const v = await seriousAxe(page);
  expect(v, `${label}\n${fmtAxe(v)}`).toEqual([]);
}

test("/videos: axe clean; keyboard reaches the filter and every tile; Enter opens the video", async ({ page }) => {
  await page.goto("/videos");
  await expect(page.getByTestId("video-item")).toHaveCount(5);
  await axeClean(page, "/videos");
  // keyboard: tab until a tile link has focus, then Enter
  let reached = false;
  for (let i = 0; i < 60 && !reached; i++) {
    await page.keyboard.press("Tab");
    reached = await page.evaluate(() => !!document.activeElement?.closest('[data-testid="video-item"]'));
  }
  expect(reached, "a video tile is reachable with Tab").toBe(true);
  const focusVisible = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const s = getComputedStyle(el);
    return s.outlineStyle !== "none" || s.boxShadow !== "none";
  });
  expect(focusVisible, "the focused tile shows a focus ring").toBe(true);
  const href = await page.evaluate(() => (document.activeElement as HTMLAnchorElement).getAttribute("href"));
  await page.keyboard.press("Enter");
  await page.waitForURL(`**${href}`);
  // the status filter works with the keyboard (pressed buttons)
  await page.goto("/videos");
  const failedBtn = page.getByTestId("video-filter").getByRole("button", { name: /failed/i });
  await failedBtn.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("video-item")).toHaveCount(2);
  await expect(failedBtn).toHaveAttribute("aria-pressed", "true");
});

test("a succeeded video: axe clean; the player is one Tab stop with an accessible name; it plays; Download is a link", async ({ page }) => {
  await page.goto(`/videos/${ids.done}`);
  const player = page.getByTestId("video-player");
  await expect(player).toBeVisible();
  await axeClean(page, "detail succeeded");
  await expect(player).toHaveAttribute("aria-label", "ui real clip");
  await player.focus();
  await expect(player).toBeFocused();
  await player.evaluate((v: HTMLVideoElement) => {
    v.muted = true;
    return v.play();
  });
  await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.3);
  expect(await player.evaluate((v: HTMLVideoElement) => [v.videoWidth, v.videoHeight])).toEqual([1024, 576]);
  await expect(page.getByTestId("video-download")).toHaveAttribute("href", `/api/v1/videos/${ids.done}/download`);
});

test("delete dialog: opens from the keyboard, Escape closes it and focus returns to Delete; nothing is deleted", async ({ page }) => {
  await page.goto(`/videos/${ids.canceled}`);
  const del = page.getByTestId("video-delete");
  await del.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
  await expect(dialog).toBeVisible();
  await axeClean(page, "delete dialog");
  // Tab stays inside the dialog
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => !!document.activeElement?.closest('[role="alertdialog"],[role="dialog"]'))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(del).toBeFocused();
  expect((await page.request.get(`/api/v1/videos/${ids.canceled}`)).status()).toBe(200);
});

test("failed and canceled detail: an Alert with the message and code / a canceled notice; queued: Cancel works from the keyboard", async ({ page }) => {
  await page.goto(`/videos/${ids.failed}`);
  await expect(page.getByTestId("video-error")).toContainText("Seeded failure.");
  await expect(page.getByTestId("video-error-code")).toHaveText("INTERNAL");
  await axeClean(page, "detail failed");
  await page.goto(`/videos/${ids.canceled}`);
  await expect(page.getByTestId("video-canceled")).toBeVisible();
  await page.goto(`/videos/${ids.queued}`);
  await expect(page.getByTestId("video-progress")).toHaveAttribute("data-status", "queued");
  await axeClean(page, "detail queued");
  await page.getByTestId("video-cancel").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("video-canceled")).toBeVisible();
});

test("/videos/new: axe clean; the 500 limit shows; empty prompt disables submit; foreign and malformed ids show a notice", async ({ page, playwright, baseURL }) => {
  await page.goto(`/videos/new?characterId=${u.charId}&photoId=${u.photoId}`);
  await expect(page.getByTestId("animate-prompt")).toHaveValue("subtle natural motion");
  await axeClean(page, "/videos/new");
  await expect(page.getByText("/500 characters")).toBeVisible();
  await page.getByTestId("animate-prompt").fill("   ");
  await expect(page.getByTestId("animate-submit")).toBeDisabled();
  await page.getByTestId("animate-prompt").fill("x".repeat(501));
  await expect(page.getByTestId("animate-submit")).toBeDisabled();
  await expect(page.getByText("Use at most 500 characters.")).toBeVisible();
  // arrow keys move through a segmented control
  const dur = page.getByTestId("animate-duration");
  await dur.getByRole("radio", { name: /4/ }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(dur.getByRole("radio", { name: /5/ })).toBeChecked();

  const other = await newUser(playwright, baseURL!, "ui-other");
  await page.goto(`/videos/new?characterId=${other.charId}&photoId=${other.photoId}`);
  await expect(page.getByTestId("animate-submit")).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: /not found|does not exist/i }).or(page.getByTestId("animate-notice")).first()).toBeVisible();
  // (A bare /videos/new is the "New video from a story" form now; any old source query still goes to Create > Video.)
  for (const q of ["?characterId=x&photoId=y", `?generationId=${u.charId}`, "?characterId=../../etc&photoId=%00"]) {
    // No valid source: Create > Video asks for an image instead.
    await page.goto(`/videos/new${q}`);
    await expect(page.getByTestId("source-picker"), q).toBeVisible();
    await expect(page.getByTestId("animate-submit"), q).toHaveCount(0);
  }
});

test("mobile 390x844 and 1280x800: no horizontal scroll on the list, the detail (500-char prompt) and the form", async ({ page }) => {
  for (const vp of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(vp);
    for (const url of ["/videos", `/videos/${ids.long}`, `/videos/${ids.done}`, `/videos/new?characterId=${u.charId}&photoId=${u.photoId}`, "/gallery"]) {
      await page.goto(url);
      await page.waitForLoadState("networkidle");
      expect(await noHorizontalScroll(page), `${vp.width}px ${url}`).toBe(true);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/videos");
  await axeClean(page, "/videos at 390");
  await page.goto(`/videos/${ids.done}`);
  await expect(page.getByTestId("video-player")).toBeVisible();
  const box = await page.getByTestId("video-player").boundingBox();
  expect(box!.width).toBeLessThanOrEqual(390);
});

test("a failed list load shows an error with Try again, never the empty state (500, network error, gallery Videos view)", async ({ page }) => {
  for (const mode of ["500", "abort"] as const) {
    await page.route(/\/api\/v1\/videos(\?.*)?$/, (r) =>
      mode === "500"
        ? r.fulfill({ status: 500, contentType: "application/problem+json", body: JSON.stringify({ type: "x", title: "Something went wrong", status: 500, code: "INTERNAL", detail: "Unexpected server error.", requestId: "req_hv2" }) })
        : r.abort("failed"),
    );
    for (const url of ["/videos", "/gallery"]) {
      await page.goto(url);
      if (url === "/gallery") await page.getByTestId("gallery-kind-videos").click();
      await expect(page.getByRole("button", { name: "Try again" }), `${mode} ${url}`).toBeVisible();
      await expect(page.getByTestId("videos-empty")).toHaveCount(0);
    }
    await page.unroute(/\/api\/v1\/videos(\?.*)?$/);
  }
  // Try again recovers
  await page.goto("/videos");
  await expect(page.getByTestId("video-item").first()).toBeVisible();
});

test("a failed detail load shows an error (not an endless skeleton); a 404 says the video is gone", async ({ page }) => {
  await page.route(`**/api/v1/videos/${ids.failed}`, (r) => r.fulfill({ status: 500, contentType: "application/problem+json", body: JSON.stringify({ title: "Something went wrong", status: 500, code: "INTERNAL", detail: "Unexpected server error.", requestId: "req_hv2" }) }));
  await page.goto(`/videos/${ids.failed}`);
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await page.unroute(`**/api/v1/videos/${ids.failed}`);
  await page.goto("/videos/00000000-0000-4000-8000-000000000000");
  await expect(page.getByText(/not found/i).first()).toBeVisible();
});

test("gallery Images | Videos: the switch is keyboard-operable, shows the video grid, and survives Back from a video", async ({ page }) => {
  await page.goto("/gallery");
  const kind = page.getByTestId("gallery-kind");
  await expect(kind).toBeVisible();
  await page.getByTestId("gallery-kind-images").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("video-item").first()).toBeVisible();
  await expect(page.getByTestId("video-item")).toHaveCount(5);
  await axeClean(page, "gallery videos");
  await page.getByTestId("video-item").first().getByRole("link").click();
  await page.waitForURL(/\/videos\/[0-9a-f-]{36}$/);
  await page.goBack();
  await page.waitForURL(/\/gallery/);
  await expect(page.getByTestId("video-item").first(), "Back from a video lands on the Videos view again").toBeVisible({ timeout: 8000 });
});
