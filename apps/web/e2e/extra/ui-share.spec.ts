/**
 * Share links in the UI (project e2e-extra, Chromium): the Share dialog on a generation and on a video, Copy, the
 * public page opened in a fresh browser context with no cookies (media + prompt, no sign-in), the gallery's "Shared"
 * chip, and Stop sharing (the link 404s). Users are e2e-share-*@test.clipcart.local, signed in through the API
 * (cookies copied to the page); rows are seeded, so no worker runs.
 */
import fs from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { FIXTURE } from "../support/flow";
import { putSeedObject, seedGeneration } from "../support/seed";
import { type VidUser, cleanupVidUsers, newVidUser, seedImage, seedVideo } from "../support/videos";

test.afterAll(cleanupVidUsers);
test.describe.configure({ mode: "serial", timeout: 180_000 });

const SHARE = { prefix: "e2e-share" };

async function signIn(page: Page, u: VidUser) {
  await page.context().addCookies((await u.ctx.storageState()).cookies);
}

/** Opens the Share dialog and makes the link; returns it. */
async function createLink(page: Page, kind: "image" | "video"): Promise<string> {
  await expect(page.getByTestId("share-open")).toHaveText("Share");
  await page.getByTestId("share-open").click();
  const dialog = page.getByRole("dialog", { name: `Share this ${kind}` });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("without signing in");
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/share") && r.request().method() === "POST"),
    dialog.getByRole("button", { name: "Create public link" }).click(),
  ]);
  expect(res.status()).toBe(200);
  const url = dialog.getByLabel("Public link");
  await expect(url).toHaveValue(/\/s\/[A-Za-z0-9_-]{22,}$/);
  await expect(url).toBeFocused();
  return url.inputValue();
}

/** A browser context with no cookies at all: what a recruiter opening the link sees. */
async function openAsStranger(browser: Browser, baseURL: string, link: string) {
  const ctx = await browser.newContext({ baseURL });
  expect(await ctx.cookies()).toEqual([]);
  const page = await ctx.newPage();
  const res = await page.goto(link);
  return { ctx, page, status: res?.status() };
}

test("generation: share, copy, open the link signed out, see the Shared chip, stop sharing -> 404", async ({ page, browser, playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "ui-gen", SHARE);
  const prompt = "a portrait for the share page";
  const { generationId } = await seedImage(u, prompt);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(baseURL!).origin });
  await signIn(page, u);
  await page.goto(`/generations/${generationId}`);

  const link = await createLink(page, "image");
  const dialog = page.getByRole("dialog", { name: "Share this image" });
  await dialog.getByRole("button", { name: "Copy link" }).click();
  await expect(page.getByText("Link copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);
  await expect(dialog.getByRole("link", { name: "Open" })).toHaveAttribute("href", link);

  // A stranger with no cookies sees the image and the prompt, and is not sent to sign in.
  const s = await openAsStranger(browser, baseURL!, link);
  expect(s.status).toBe(200);
  await expect(s.page).toHaveURL(link);
  await expect(s.page).toHaveTitle("Made with ClipCart");
  await expect(s.page.getByTestId("share-page")).toHaveAttribute("data-kind", "image");
  await expect(s.page.getByTestId("share-prompt")).toHaveText(prompt);
  const img = s.page.getByTestId("share-image").first();
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBeGreaterThan(0);
  await expect(s.page.getByRole("link", { name: "Make your own" })).toHaveAttribute("href", "/sign-up");
  await expect(s.page.getByRole("link", { name: "How it works" })).toHaveAttribute("href", "/how-it-works");
  const html = await s.page.content();
  for (const secret of [u.email, u.userId, generationId]) expect(html).not.toContain(secret);
  expect(await s.page.locator('meta[property="og:image"]').getAttribute("content")).toContain(`${new URL(link).pathname}/og`);

  // The owner's gallery marks it as shared.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("share-open")).toHaveText("Shared");
  await page.goto("/gallery");
  await expect(page.getByTestId("gallery-item").filter({ hasText: prompt }).getByTestId("shared-chip")).toBeVisible();

  // Stop sharing: the link is dead at once, and the dialog offers a new link.
  await page.goto(`/generations/${generationId}`);
  await expect(page.getByTestId("share-open")).toHaveText("Shared");
  await page.getByTestId("share-open").click();
  await page.getByRole("dialog", { name: "Share this image" }).getByRole("button", { name: "Stop sharing" }).click();
  await expect(page.getByText("Sharing stopped")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Share this image" }).getByRole("button", { name: "Create public link" })).toBeVisible();
  expect((await s.page.reload())?.status()).toBe(404);
  await s.ctx.close();
});

test("video: share from the video page; a stranger sees the player and the prompt; stop sharing -> 404", async ({ page, browser, playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "ui-vid", SHARE);
  const prompt = "a slow push in, shared";
  const videoId = await seedVideo(u, { prompt });
  await putSeedObject(`u/${u.userId}/c/${u.charId}/vid/${videoId}/poster.webp`, fs.readFileSync(FIXTURE));
  await signIn(page, u);
  await page.goto(`/videos/${videoId}`);
  await expect(page.getByTestId("video-detail")).toHaveAttribute("data-status", "succeeded");

  const link = await createLink(page, "video");
  const s = await openAsStranger(browser, baseURL!, link);
  expect(s.status).toBe(200);
  await expect(s.page.getByTestId("share-page")).toHaveAttribute("data-kind", "video");
  await expect(s.page.getByTestId("share-prompt")).toHaveText(prompt);
  // The seeded mp4 is not a real file: the player shows the clip or its error, never a sign-in page.
  await expect(s.page.getByTestId("video-player").or(s.page.getByTestId("video-error"))).toBeVisible();
  const html = await (await s.page.request.get(link)).text();
  expect(html).toContain(`${new URL(link).pathname}/media/video`);
  for (const secret of [u.email, u.userId, videoId]) expect(html).not.toContain(secret);

  await page.getByRole("dialog", { name: "Share this video" }).getByRole("button", { name: "Stop sharing" }).click();
  await expect(page.getByRole("dialog", { name: "Share this video" }).getByRole("button", { name: "Create public link" })).toBeVisible();
  expect((await s.page.reload())?.status()).toBe(404);
  await s.ctx.close();
});

test("unfinished generations have no Share button", async ({ page, playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "ui-none", SHARE);
  const g = await seedGeneration(u.userId, u.charId, { status: "failed", errorCode: "INTERNAL", errorMessage: "Seeded failure." });
  await signIn(page, u);
  await page.goto(`/generations/${g.id}`);
  await expect(page.getByTestId("generation-detail")).toHaveAttribute("data-status", "failed");
  await expect(page.getByTestId("share-open")).toHaveCount(0);
});
