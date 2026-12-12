/** (Adopted from the hostile test round, tester 2.)
 * Hostile tester 2: egress (FINAL-PLAN §7 "Grids and strips use 256 px thumbnails. Only the selected
 * detail image loads at full size"), badges not gated on image load in the grid (§1 generation-card),
 * a theme switch in the middle of a flow (§6 Theme: tokens only), phone width, and back navigation.
 */
import { expect, test, type Page } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { seedGeneration } from "../support/seed";
import { toggleThemeFromMenu } from "../support/shell";
import { PAGE_LOAD, YESTERDAY, card, css, newUser, openCharacter, themedContext } from "./ui-support";

test.describe.configure({ mode: "default" });

let U: Awaited<ReturnType<typeof newUser>>;
let charId = "";
const g: Record<string, { id: string; seed: number }> = {};

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(300_000);
  U = await newUser(browser, baseURL!, "extra", ["Extra Face"]);
  charId = U.chars[0];
  let t = YESTERDAY().getTime();
  const at = () => new Date((t += 1000));
  g.single = await seedGeneration(U.userId, charId, { seed: 100, images: [{ position: 0, arcface: 0.62 }], createdAt: at() });
  g.grid4 = await seedGeneration(U.userId, charId, {
    numImages: 4, seed: 300, faceMethod: "prompt_only",
    images: [{ position: 0, arcface: 0.31 }, { position: 1, arcface: 0.62 }, { position: 2, arcface: 0.48 }, { position: 3, arcface: 0.21 }], createdAt: at(),
  });
});

test.afterAll(async () => {
  if (U) await deleteTestUsers([U.email]);
});

/** Records storage requests for one generation: full images (/k.webp) and thumbnails (/k-thumb.webp). */
function storageLog(page: Page, genId: string) {
  const full: number[] = [];
  const thumbs: number[] = [];
  page.on("request", (r) => {
    const m = new URL(r.url()).pathname.match(new RegExp(`/gen/${genId}/(\\d)(-thumb)?\\.webp$`));
    if (!m) return;
    (m[2] ? thumbs : full).push(Number(m[1]));
  });
  return { full, thumbs };
}

test("egress: the feed grid loads only thumbnails for a 4-image generation", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  const log = storageLog(page, g.grid4.id);
  await openCharacter(page, charId);
  const cells = card(page, g.grid4.id).getByTestId("result-image");
  await expect(cells).toHaveCount(4, { timeout: PAGE_LOAD });
  for (let p = 0; p < 4; p++) await expect.poll(() => cells.nth(p).locator("img").evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
  expect([...new Set(log.thumbs)].sort()).toEqual([0, 1, 2, 3]);
  expect(log.full).toEqual([]);
  await ctx.close();
});

test("egress: the gallery loads one thumbnail per tile and no full image", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  const log = storageLog(page, g.grid4.id);
  await page.goto("/gallery");
  const tile = page.locator(`[data-testid="gallery-item"][href="/generations/${g.grid4.id}"]`);
  await expect(tile).toBeVisible({ timeout: PAGE_LOAD });
  await expect.poll(() => tile.locator("img").evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
  expect([...new Set(log.thumbs)]).toEqual([0]);
  expect(log.full).toEqual([]);
  await ctx.close();
});

test("egress: the detail page loads only the selected image at full size", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  const log = storageLog(page, g.grid4.id);
  await page.goto(`/generations/${g.grid4.id}`);
  const main = page.getByTestId("generated-image");
  await expect(page.getByTestId("detail-thumb")).toHaveCount(4, { timeout: PAGE_LOAD });
  await expect.poll(() => main.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
  expect([...new Set(log.full)]).toEqual([0]);
  expect([...new Set(log.thumbs)].sort()).toEqual([0, 1, 2, 3]);
  await page.getByTestId("detail-thumb").nth(2).click();
  await expect(main).toHaveAttribute("data-position", "2");
  await expect.poll(() => main.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
  expect([...new Set(log.full)].sort()).toEqual([0, 2]);
  await ctx.close();
});

test("grid badges show even when the thumbnails cannot load; the single frame keeps its onLoad gate", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await page.route(/\/gen\/[0-9a-f-]+\/\d(-thumb)?\.webp/, (route) => route.abort());
  await openCharacter(page, charId, "dark");
  const grid = card(page, g.grid4.id);
  await expect(grid.getByTestId("score-badge")).toHaveText([/0\.31/, /0\.62/, /0\.48/, /0\.21/], { timeout: PAGE_LOAD });
  const single = card(page, g.single.id);
  await expect(single.getByTestId("generated-image")).toBeAttached();
  await expect(single.getByTestId("score-badge")).toHaveCount(0);
  await ctx.close();
});

test("switching theme mid-flow keeps the selections and recolours the chips", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await openCharacter(page, charId, "light");
  await page.getByTestId("advanced-toggle").click();
  await page.getByTestId("method-prompt_only").click();
  await page.getByTestId("num-images-4").click();
  const chip = page.getByTestId("num-images-2");
  const before = await css(chip, "color");
  await toggleThemeFromMenu(page);
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await expect(page.getByTestId("method-prompt_only")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("num-images-4")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("generate-button")).toContainText("Generate 4");
  await expect.poll(() => css(chip, "color")).not.toBe(before);
  await ctx.close();
});

test("phone width (390px): both pickers are usable and the page does not scroll sideways", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await openCharacter(page, charId, "dark");
  for (const id of ["num-images-1", "num-images-2", "num-images-4"]) {
    await expect(page.getByTestId(id)).toBeInViewport();
  }
  await expect(page.getByLabel("Layout", { exact: true })).toBeInViewport();
  await page.getByTestId("advanced-toggle").click();
  for (const id of ["method-auto", "method-instantid", "method-prompt_only"]) await expect(page.getByTestId(id)).toBeVisible();
  await page.getByTestId("method-prompt_only").click();
  await page.getByTestId("num-images-4").click();
  await expect(page.getByTestId("generate-button")).toContainText("Generate 4");
  await expect(card(page, g.grid4.id).getByTestId("result-image")).toHaveCount(4, { timeout: PAGE_LOAD });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await ctx.close();
});

test("card → detail → browser back returns to the feed with the grid intact", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await openCharacter(page, charId);
  const c = card(page, g.grid4.id);
  await expect(c.getByTestId("result-image")).toHaveCount(4, { timeout: PAGE_LOAD });
  await c.getByRole("link", { name: "Open details" }).click();
  await page.waitForURL(`**/generations/${g.grid4.id}`);
  await expect(page.getByTestId("detail-thumb")).toHaveCount(4, { timeout: PAGE_LOAD });
  await page.goBack();
  await page.waitForURL(`**/characters/${charId}`);
  await expect(card(page, g.grid4.id).getByTestId("result-image")).toHaveCount(4, { timeout: PAGE_LOAD });
  await card(page, g.grid4.id).getByTestId("details-toggle").click();
  await expect(card(page, g.grid4.id).getByTestId("best-match")).toContainText("0.62");
  await page.goForward();
  await expect(page.getByTestId("detail-thumb")).toHaveCount(4, { timeout: PAGE_LOAD });
  await ctx.close();
});
