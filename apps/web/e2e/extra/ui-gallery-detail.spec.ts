/** (Adopted from the hostile test round, tester 2.)
 * Hostile tester 2: gallery tiles and the detail page for multi-image generations (FINAL-PLAN §1
 * gallery/page.tsx and generations/[generationId]/page.tsx), both themes, keyboard, back navigation,
 * reload, live polling and two tabs.
 */
import { expect, test, type Page } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { seedGeneration } from "../support/seed";
import { PAGE_LOAD, THEMES, YESTERDAY, addImage, assertTheme, card, css, newUser, setGen, themedContext, watchErrors } from "./ui-support";

test.describe.configure({ mode: "default" });

let U: Awaited<ReturnType<typeof newUser>>;
let charId = "";
const g: Record<string, { id: string; seed: number }> = {};

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(300_000);
  U = await newUser(browser, baseURL!, "gal", ["Gallery Face"]);
  charId = U.chars[0];
  let t = YESTERDAY().getTime();
  const at = () => new Date((t += 1000));
  const s = (o: Parameters<typeof seedGeneration>[2]) => seedGeneration(U.userId, charId, { createdAt: at(), ...o });
  g.single = await s({ faceMethod: "prompt_only", seed: 100, images: [{ position: 0, arcface: 0.31 }] });
  g.running = await s({ status: "running", numImages: 3, stage: "generating", progress: 40, seed: 300, images: [{ position: 0, arcface: 0.48 }] });
  g.retrying = await s({ status: "queued", numImages: 3, seed: 500, images: [{ position: 0, arcface: 0.48 }] });
  g.partial = await s({
    numImages: 4, seed: 700, errorCode: "GPU_OUT_OF_MEMORY", errorMessage: "Made 3 of 4 images. The GPU ran out of memory.",
    images: [{ position: 0, arcface: 0.31 }, { position: 1, arcface: 0.21 }, { position: 2, arcface: 0.48 }],
  });
  // best score (0.62) is NOT the first image, so a badge that just reads images[0] is caught
  g.grid4 = await s({
    faceMethod: "prompt_only", numImages: 4, seed: 900,
    images: [{ position: 0, arcface: 0.31 }, { position: 1, arcface: 0.62 }, { position: 2, arcface: null, faceDetected: false }, { position: 3, arcface: 0.48 }],
  });
});

test.afterAll(async () => {
  if (U) await deleteTestUsers([U.email]);
});

const tile = (page: Page, id: string) => page.locator(`[data-testid="gallery-item"][href="/generations/${id}"]`);

for (const theme of THEMES) {
  test(`[${theme}] gallery: ×4 and Prompt only chips, badge shows the best score not image 0`, async ({ browser, baseURL }) => {
    const ctx = await themedContext(browser, baseURL!, U.state, theme);
    const page = await ctx.newPage();
    await page.goto("/gallery");
    await assertTheme(page, theme);
    const t = tile(page, g.grid4.id);
    await expect(t).toBeVisible({ timeout: PAGE_LOAD });
    await expect(t.getByTestId("image-count")).toHaveText("×4");
    await expect(t.getByTestId("method-chip")).toContainText("Prompt only");
    await expect(t.getByTestId("score-badge")).toContainText("0.62");
    await expect(t.locator("img").first()).toHaveAttribute("src", /\/0-thumb\.webp\?/);
    const chip = t.getByTestId("method-chip");
    expect(await css(chip, "color")).not.toBe(await css(chip, "background-color"));
    // partial tile: ×3 made, best is image 2
    const p = tile(page, g.partial.id);
    await expect(p.getByTestId("image-count")).toHaveText("×3");
    await expect(p.getByTestId("score-badge")).toContainText("0.48");
    await expect(p.getByTestId("method-chip")).toHaveCount(0);
    await ctx.close();
  });

  test(`[${theme}] detail: keyboard selects image 4; viewer, seed, explainer and Full size follow it`, async ({ browser, baseURL }) => {
    const ctx = await themedContext(browser, baseURL!, U.state, theme);
    const page = await ctx.newPage();
    await page.goto(`/generations/${g.grid4.id}`);
    await assertTheme(page, theme);
    const thumbs = page.getByTestId("detail-thumb");
    await expect(thumbs).toHaveCount(4, { timeout: PAGE_LOAD });
    await expect(page.locator('[data-testid="detail-thumb"][aria-pressed="true"]')).toHaveCount(1);
    await expect(page.getByTestId("detail-method")).toHaveText("SDXL · Prompt only");
    await expect(page.getByTestId("detail-meta-identity-strength")).toContainText("—");
    await expect(thumbs.nth(2).getByTestId("detail-thumb-score")).toHaveText("—");
    await thumbs.nth(3).focus();
    await page.keyboard.press("Enter");
    await expect(thumbs.nth(3)).toHaveAttribute("aria-pressed", "true");
    await expect(thumbs.nth(0)).toHaveAttribute("aria-pressed", "false");
    const main = page.getByTestId("generated-image");
    await expect(main).toHaveAttribute("data-position", "3");
    expect(new URL((await main.getAttribute("src"))!).pathname.endsWith("/3.webp")).toBe(true);
    await expect.poll(() => main.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
    await expect(page.getByTestId("detail-meta-seed")).toContainText(String(g.grid4.seed + 3));
    await expect(page.getByTestId("score-explainer")).toContainText("Likely same person");
    await expect(page.getByTestId("score-explainer").getByTestId("score-badge")).toContainText("0.48");
    const full = page.getByRole("link", { name: "Full size" });
    expect(new URL((await full.getAttribute("href"))!).pathname.endsWith("/3.webp")).toBe(true);
    // Space works too
    await thumbs.nth(1).focus();
    await page.keyboard.press("Space");
    await expect(page.getByTestId("detail-meta-seed")).toContainText(String(g.grid4.seed + 1));
    await expect(page.getByTestId("score-explainer")).toContainText("Strong match");
    const chip = thumbs.nth(1).getByTestId("detail-thumb-score");
    expect(await css(chip, "color")).not.toBe(await css(chip, "background-color"));
    await ctx.close();
  });
}

test("gallery: single prompt_only tile has the method chip but no image count", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await page.goto("/gallery");
  const t = tile(page, g.single.id);
  await expect(t).toBeVisible({ timeout: PAGE_LOAD });
  await expect(t.getByTestId("method-chip")).toBeVisible();
  await expect(t.getByTestId("image-count")).toHaveCount(0);
  await expect(t.getByTestId("score-badge")).toContainText("0.31");
  await ctx.close();
});

test("gallery Running filter shows the running multi-image tile (1 made: thumbnail, no ×count)", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await page.goto("/gallery");
  await expect(tile(page, g.grid4.id)).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByRole("button", { name: "Running", exact: true }).click();
  const t = tile(page, g.running.id);
  await expect(t).toBeVisible();
  await expect(tile(page, g.grid4.id)).toHaveCount(0);
  await expect(t.locator("img")).toHaveAttribute("src", /\/0-thumb\.webp\?/);
  await expect(t.getByTestId("image-count")).toHaveCount(0);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(tile(page, g.grid4.id)).toBeVisible();
  await expect(tile(page, g.running.id)).toHaveCount(0);
  await ctx.close();
});

test("gallery → detail → back keeps the tiles, and detail → reload keeps the strip", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await page.goto("/gallery");
  await tile(page, g.grid4.id).click();
  await page.waitForURL(`**/generations/${g.grid4.id}`);
  await expect(page.getByTestId("detail-thumb")).toHaveCount(4, { timeout: PAGE_LOAD });
  await page.getByTestId("detail-thumb").nth(2).click();
  await expect(page.getByTestId("detail-meta-face-found")).toContainText("No");
  await page.reload();
  await expect(page.getByTestId("detail-thumb")).toHaveCount(4, { timeout: PAGE_LOAD });
  await expect(page.locator('[data-testid="detail-thumb"][aria-pressed="true"]')).toHaveCount(1);
  await expect(page.getByTestId("generated-image")).toBeVisible();
  await page.goBack();
  await page.waitForURL("**/gallery");
  await expect(tile(page, g.grid4.id).getByTestId("image-count")).toHaveText("×4", { timeout: PAGE_LOAD });
  await ctx.close();
});

test("detail of a partial InstantID ×4: method, identity, 3 thumbs, \"3 of 4 made\" and the notice", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await page.goto(`/generations/${g.partial.id}`);
  await expect(page.getByTestId("detail-thumb")).toHaveCount(3, { timeout: PAGE_LOAD });
  await expect(page.getByTestId("detail-method")).toHaveText("SDXL · InstantID");
  await expect(page.getByTestId("detail-meta-identity-strength")).toContainText("0.80");
  await expect(page.getByTestId("detail-strip")).toContainText("3 of 4 made");
  await expect(page.getByTestId("partial-notice")).toContainText("Made 3 of 4");
  await expect(page.getByTestId("generation-error")).toHaveCount(0);
  await ctx.close();
});

test("detail of a queued generation with a saved image reads Retrying and shows 1 of 3 made", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await page.goto(`/generations/${g.retrying.id}`);
  await expect(page.getByTestId("stage-label")).toHaveText("Retrying the remaining images", { timeout: PAGE_LOAD });
  await expect(page.getByTestId("detail-thumb")).toHaveCount(1);
  await expect(page.getByTestId("detail-strip")).toContainText("1 of 3 made");
  await ctx.close();
});

test("detail of a running ×3 with 1 made names image 2 of 3", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await page.goto(`/generations/${g.running.id}`);
  await expect(page.getByTestId("stage-label")).toContainText("Generating · image 2 of 3 · 40%", { timeout: PAGE_LOAD });
  await expect(page.getByTestId("detail-strip")).toContainText("1 of 3 made");
  await ctx.close();
});

test("live detail: the strip grows as images are saved, then finishes", async ({ browser, baseURL }) => {
  const live = await seedGeneration(U.userId, charId, { status: "running", numImages: 2, stage: "generating", progress: 10, seed: 4000, createdAt: new Date() });
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await page.goto(`/generations/${live.id}`);
  await expect(page.getByTestId("stage-label")).toContainText("image 1 of 2", { timeout: PAGE_LOAD });
  await expect(page.getByTestId("detail-thumb")).toHaveCount(0);
  await addImage(U.userId, charId, live.id, 0, 0.62, 4000);
  await setGen(live.id, { progress: 55 });
  await expect(page.getByTestId("detail-thumb")).toHaveCount(1);
  await expect(page.getByTestId("detail-strip")).toContainText("1 of 2 made");
  await expect(page.getByTestId("stage-label")).toContainText("image 2 of 2 · 55%");
  await expect(page.getByTestId("detail-meta-seed")).toContainText("4000");
  await addImage(U.userId, charId, live.id, 1, 0.48, 4000);
  await setGen(live.id, { status: "succeeded", stage: "done", progress: 100 });
  await expect(page.getByTestId("detail-thumb")).toHaveCount(2);
  await expect(page.getByTestId("live-progress")).toHaveCount(0);
  await expect(page.getByTestId("detail-strip")).not.toContainText("made");
  await expect(page.getByTestId("status-badge")).toHaveText("Done");
  await ctx.close();
});

test("two tabs (feed card and detail) both follow the same generation to the end", async ({ browser, baseURL }) => {
  const live = await seedGeneration(U.userId, charId, {
    status: "running", numImages: 2, stage: "generating", progress: 60, seed: 4400, images: [{ position: 0, arcface: 0.48 }], createdAt: new Date(),
  });
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const a = await ctx.newPage();
  const b = await ctx.newPage();
  await a.goto(`/characters/${charId}`);
  await b.goto(`/generations/${live.id}`);
  const c = card(a, live.id);
  await expect(c.getByTestId("result-pending")).toHaveCount(1, { timeout: PAGE_LOAD });
  await expect(b.getByTestId("detail-thumb")).toHaveCount(1, { timeout: PAGE_LOAD });
  await addImage(U.userId, charId, live.id, 1, 0.62, 4400);
  await setGen(live.id, { status: "succeeded", stage: "done", progress: 100 });
  // Only the front tab is guaranteed to poll (hidden tabs pause), so bring each to the front.
  await a.bringToFront();
  await expect(c.getByTestId("result-image")).toHaveCount(2, { timeout: 40_000 });
  await c.getByTestId("details-toggle").click();
  await expect(c.getByTestId("best-match")).toContainText("0.62");
  await b.bringToFront();
  await expect(b.getByTestId("detail-thumb")).toHaveCount(2, { timeout: 40_000 });
  await ctx.close();
});

test("no uncaught or console errors on gallery and detail pages (both themes)", async ({ browser, baseURL }) => {
  for (const theme of THEMES) {
    const ctx = await themedContext(browser, baseURL!, U.state, theme);
    const page = await ctx.newPage();
    const errors = watchErrors(page);
    await page.goto("/gallery");
    await expect(tile(page, g.grid4.id)).toBeVisible({ timeout: PAGE_LOAD });
    for (const id of [g.grid4.id, g.partial.id, g.running.id, g.retrying.id, g.single.id]) {
      await page.goto(`/generations/${id}`);
      await expect(page.getByTestId("generation-detail")).toBeVisible({ timeout: PAGE_LOAD });
    }
    await page.waitForLoadState("networkidle").catch(() => undefined);
    expect(errors, errors.join("\n")).toEqual([]);
    await ctx.close();
  }
});
