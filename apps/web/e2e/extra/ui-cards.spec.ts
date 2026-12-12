/** (Adopted from the hostile test round, tester 2.)
 * Hostile tester 2: generation cards for multi-image work (FINAL-PLAN §1 generation-card.tsx, §3 edges,
 * rule 6), every state seeded in the DB with no job row, in both themes, plus live polling where
 * the DB changes under an open page (rule 4: "The UI shows images while the others are still running").
 */
import { expect, test, type Page } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { seedGeneration } from "../support/seed";
import { PAGE_LOAD, THEMES, YESTERDAY, addImage, card, css, newUser, openCharacter, setGen, themedContext, watchErrors } from "./ui-support";

test.describe.configure({ mode: "default" });

let U: Awaited<ReturnType<typeof newUser>>;
let staticChar = "";
let liveChar = "";
const g: Record<string, { id: string; seed: number }> = {};

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(300_000);
  U = await newUser(browser, baseURL!, "cards", ["Static Face", "Live Face"]);
  [staticChar, liveChar] = U.chars;
  let t = YESTERDAY().getTime();
  const at = () => new Date((t += 1000));
  const s = (o: Parameters<typeof seedGeneration>[2]) => seedGeneration(U.userId, staticChar, { createdAt: at(), ...o });
  g.grid4 = await s({ numImages: 4, seed: 1300, images: [0, 1, 2, 3].map((p) => ({ position: p, arcface: [0.62, 0.31, 0.48, 0.21][p] })) });
  g.partial = await s({
    numImages: 3, seed: 1500, errorCode: "INTERNAL", errorMessage: "Made 1 of 3 images. The image came out broken.",
    images: [{ position: 0, arcface: 0.48 }],
  });
  g.failedRows = await s({
    status: "failed", numImages: 3, seed: 1700, errorCode: "TIMEOUT", errorMessage: "The worker stopped responding.", images: [{ position: 0, arcface: 0.62 }],
  });
  g.canceled = await s({ status: "canceled", numImages: 3, seed: 1900 });
  g.retrying = await s({ status: "queued", numImages: 3, seed: 2100, images: [{ position: 0, arcface: 0.31 }] });
  g.queued4 = await s({ status: "queued", numImages: 4, seed: 2300 });
  g.run4zero = await s({ status: "running", numImages: 4, stage: "generating", progress: 0, seed: 2500 });
  g.run1 = await s({ status: "running", numImages: 1, stage: "generating", progress: 40, seed: 2700 });
  g.scoring = await s({
    status: "running", numImages: 3, stage: "scoring", progress: 92, seed: 2900, images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.48 }],
  });
  g.noface = await s({
    numImages: 2, seed: 3100, faceMethod: "prompt_only", images: [{ position: 0, arcface: null, faceDetected: false }, { position: 1, arcface: null, faceDetected: false }],
  });
  g.insta3 = await s({ numImages: 3, seed: 3300, identityStrength: 0.7, images: [0, 1, 2].map((p) => ({ position: p, arcface: 0.48 })) });
});

test.afterAll(async () => {
  if (U) await deleteTestUsers([U.email]);
});

async function staticPage(page: Page, theme?: (typeof THEMES)[number]) {
  await openCharacter(page, staticChar, theme);
  await expect(page.getByTestId("generation-card").first()).toBeVisible({ timeout: PAGE_LOAD });
}

for (const theme of THEMES) {
  test.describe(`theme ${theme}`, () => {
    test(`[${theme}] 4-image grid: thumbnails really load, in position order, with per-image scores`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      await staticPage(page, theme);
      const c = card(page, g.grid4.id);
      const cells = c.getByTestId("result-image");
      await expect(cells).toHaveCount(4);
      for (let p = 0; p < 4; p++) {
        await expect(cells.nth(p)).toHaveAttribute("data-position", String(p));
        await expect(cells.nth(p).locator("img")).toHaveAttribute("src", new RegExp(`/${p}-thumb\\.webp\\?`));
        await expect.poll(() => cells.nth(p).locator("img").evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
      }
      await expect(c.getByTestId("score-badge")).toHaveText([/0\.62/, /0\.31/, /0\.48/, /0\.21/]);
      await c.getByTestId("details-toggle").click(); // the settings panel is behind "Details"
      await expect(c.getByTestId("best-match")).toContainText("0.62");
      await expect(c.getByTestId("meta-method")).toContainText("InstantID");
      await ctx.close();
    });

    test(`[${theme}] partial notice: warn tone, message and code, missing cell says "Not made"`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      await staticPage(page, theme);
      const c = card(page, g.partial.id);
      const notice = c.getByTestId("partial-notice");
      await expect(notice).toContainText("Made 1 of 3 images.");
      await expect(notice).toContainText("INTERNAL");
      await expect(c.getByTestId("status-badge")).toHaveText("Done");
      await expect(c.getByTestId("generation-error")).toHaveCount(0);
      await expect(c.getByTestId("result-image")).toHaveCount(1);
      await expect(c.getByTestId("result-missing")).toHaveCount(2);
      await expect(c.getByTestId("result-missing").first()).toContainText("Not made");
      await expect(c.getByTestId("result-missing").nth(0)).toHaveAttribute("data-position", "1");
      await expect(c.getByTestId("result-missing").nth(1)).toHaveAttribute("data-position", "2");
      const msg = notice.locator("p").first();
      expect(await css(msg, "color")).not.toBe(await css(notice, "background-color"));
      await ctx.close();
    });

    test(`[${theme}] failed with a saved image: error block, the image and "Not made" cells, no partial notice`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      await staticPage(page, theme);
      const c = card(page, g.failedRows.id);
      await expect(c.getByTestId("generation-error")).toContainText("TIMEOUT");
      await expect(c.getByTestId("partial-notice")).toHaveCount(0);
      await expect(c.getByTestId("result-image")).toHaveCount(1);
      await expect(c.getByTestId("result-missing")).toHaveCount(2);
      await expect(c.getByTestId("result-pending")).toHaveCount(0);
      await expect(c.getByTestId("live-progress")).toHaveCount(0);
      await ctx.close();
    });

    test(`[${theme}] canceled ×3 with no images: three "Not made" cells, no progress`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      await staticPage(page, theme);
      const c = card(page, g.canceled.id);
      await expect(c.getByTestId("status-badge")).toHaveText("Canceled");
      await expect(c.getByTestId("result-missing")).toHaveCount(3);
      await expect(c.getByTestId("result-pending")).toHaveCount(0);
      await expect(c.getByTestId("live-progress")).toHaveCount(0);
      await expect(c.getByTestId("partial-notice")).toHaveCount(0);
      await ctx.close();
    });
  });
}

test("queued with an image already saved reads \"Retrying the remaining images\"", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await staticPage(page);
  const c = card(page, g.retrying.id);
  await expect(c.getByTestId("stage-label")).toHaveText("Retrying the remaining images");
  await expect(c.getByTestId("result-image")).toHaveCount(1);
  await expect(c.getByTestId("result-pending")).toHaveCount(2);
  await ctx.close();
});

test("queued ×4 with no images: 4 pending cells and \"In queue\"", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await staticPage(page);
  const c = card(page, g.queued4.id);
  await expect(c.getByTestId("result-pending")).toHaveCount(4);
  await expect(c.getByTestId("stage-label")).toContainText("In queue");
  await expect(c.getByTestId("stage-label")).not.toContainText("Retrying");
  await ctx.close();
});

test("running ×4 with nothing made yet names image 1 of 4", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await staticPage(page, "dark");
  const c = card(page, g.run4zero.id);
  await expect(c.getByTestId("stage-label")).toContainText("Generating · image 1 of 4");
  await expect(c.getByTestId("result-pending")).toHaveCount(4);
  await ctx.close();
});

test("running ×1 keeps today's single frame and label (no \"image 1 of 1\")", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await staticPage(page);
  const c = card(page, g.run1.id);
  await expect(c.getByTestId("stage-label")).toHaveText("Generating · 40%");
  await expect(c.getByTestId("results-grid")).toHaveCount(0);
  await expect(c.getByTestId("best-match")).toHaveCount(0);
  await ctx.close();
});

test("last image scoring: label reads \"Scoring the face\" with 2 made and 1 pending (rule 6)", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await staticPage(page);
  const c = card(page, g.scoring.id);
  await expect(c.getByTestId("stage-label")).toContainText("Scoring the face");
  await expect(c.getByTestId("result-image")).toHaveCount(2);
  await expect(c.getByTestId("result-pending")).toHaveCount(1);
  await expect(c.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "92");
  await ctx.close();
});

test("no face in any image: every badge says No face found and Best match shows no number", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await staticPage(page, "dark");
  const c = card(page, g.noface.id);
  await expect(c.getByTestId("score-badge")).toHaveText([/No face found/, /No face found/]);
  await c.getByTestId("details-toggle").click(); // the settings panel is behind "Details"
  await expect(c.getByTestId("best-match")).not.toContainText(/\d/);
  await ctx.close();
});

test("InstantID ×3 card shows the method and the identity strength", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await staticPage(page);
  const c = card(page, g.insta3.id);
  await c.getByTestId("details-toggle").click(); // the settings panel is behind "Details"
  await expect(c.getByTestId("meta-method")).toContainText("InstantID");
  await expect(c.getByTestId("meta-identity")).toContainText("0.70");
  await expect(c.getByTestId("best-match")).toContainText("0.48");
  await ctx.close();
});

test("a grid cell links to its full-size image in a new tab", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await staticPage(page);
  const cell = card(page, g.grid4.id).getByTestId("result-image").nth(2);
  await expect(cell).toHaveAttribute("target", "_blank");
  const [popup] = await Promise.all([ctx.waitForEvent("page"), cell.click()]);
  await popup.waitForLoadState();
  expect(new URL(popup.url()).pathname.endsWith("/2.webp")).toBe(true);
  await ctx.close();
});

test("no uncaught errors or console errors on a feed full of multi-image states (both themes)", async ({ browser, baseURL }) => {
  for (const theme of THEMES) {
    const ctx = await themedContext(browser, baseURL!, U.state, theme);
    const page = await ctx.newPage();
    const errors = watchErrors(page);
    await staticPage(page, theme);
    await expect(page.getByTestId("generation-card")).toHaveCount(11);
    await page.waitForLoadState("networkidle").catch(() => undefined);
    expect(errors, errors.join("\n")).toEqual([]);
    await ctx.close();
  }
});

// ---------------------------------------------------------------- live polling (DB changes under the page)

test("live: running ×3 shows each new image without a reload, then the plural toast", async ({ browser, baseURL }) => {
  const live = await seedGeneration(U.userId, liveChar, { status: "running", numImages: 3, stage: "generating", progress: 10, seed: 5000, createdAt: new Date() });
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await openCharacter(page, liveChar, "dark");
  const c = card(page, live.id);
  await expect(c.getByTestId("result-pending")).toHaveCount(3, { timeout: PAGE_LOAD });
  await expect(c.getByTestId("stage-label")).toContainText("image 1 of 3");

  await addImage(U.userId, liveChar, live.id, 0, 0.62, 5000);
  await setGen(live.id, { progress: 50 });
  await expect(c.getByTestId("result-image")).toHaveCount(1);
  await expect(c.getByTestId("result-pending")).toHaveCount(2);
  await expect(c.getByTestId("stage-label")).toContainText("image 2 of 3 · 50%");

  await addImage(U.userId, liveChar, live.id, 1, 0.31, 5000);
  await setGen(live.id, { progress: 80 });
  await expect(c.getByTestId("stage-label")).toContainText("image 3 of 3 · 80%");
  await expect(c.getByTestId("result-image")).toHaveCount(2);

  await addImage(U.userId, liveChar, live.id, 2, 0.48, 5000);
  await setGen(live.id, { status: "succeeded", stage: "done", progress: 100 });
  await expect(c.getByTestId("status-badge")).toHaveText("Done");
  await expect(c.getByTestId("result-image")).toHaveCount(3);
  await expect(c.getByTestId("result-pending")).toHaveCount(0);
  await expect(c.getByTestId("live-progress")).toHaveCount(0);
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Your 3 images are ready" })).toBeVisible();
  await c.getByTestId("details-toggle").click(); // the settings panel is behind "Details"
  await expect(c.getByTestId("best-match")).toContainText("0.62");
  await ctx.close();
});

test("live: running ×3 ends as a partial — toast \"1 of 3\", notice and two Not made cells", async ({ browser, baseURL }) => {
  const live = await seedGeneration(U.userId, liveChar, {
    status: "running", numImages: 3, stage: "generating", progress: 40, seed: 6000, images: [{ position: 0, arcface: 0.48 }], createdAt: new Date(),
  });
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await openCharacter(page, liveChar, "light");
  const c = card(page, live.id);
  await expect(c.getByTestId("result-pending")).toHaveCount(2, { timeout: PAGE_LOAD });
  await setGen(live.id, { status: "succeeded", stage: "done", progress: 100, errorCode: "INTERNAL", errorMessage: "Made 1 of 3 images. The image came out broken." });
  await expect(c.getByTestId("partial-notice")).toContainText("Made 1 of 3 images.");
  await expect(c.getByTestId("result-missing")).toHaveCount(2);
  await expect(c.getByTestId("result-pending")).toHaveCount(0);
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "1 of 3 images are ready" })).toBeVisible();
  await ctx.close();
});

test("live: a retryable failure puts it back in the queue and the label switches to Retrying", async ({ browser, baseURL }) => {
  const live = await seedGeneration(U.userId, liveChar, {
    status: "running", numImages: 2, stage: "generating", progress: 60, seed: 7000, images: [{ position: 0, arcface: 0.62 }], createdAt: new Date(),
  });
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await openCharacter(page, liveChar, "dark");
  const c = card(page, live.id);
  await expect(c.getByTestId("stage-label")).toContainText("image 2 of 2", { timeout: PAGE_LOAD });
  await setGen(live.id, { status: "queued", stage: "queued", progress: 0 });
  await expect(c.getByTestId("stage-label")).toHaveText("Retrying the remaining images");
  await expect(c.getByTestId("result-image")).toHaveCount(1);
  await expect(c.getByTestId("result-pending")).toHaveCount(1);
  // and resumes
  await setGen(live.id, { status: "running", stage: "generating", progress: 70 });
  await expect(c.getByTestId("stage-label")).toContainText("image 2 of 2 · 70%");
  await ctx.close();
});

test("live: polling survives transient 500s and slow responses", async ({ browser, baseURL }) => {
  const live = await seedGeneration(U.userId, liveChar, { status: "running", numImages: 2, stage: "generating", progress: 10, seed: 8000, createdAt: new Date() });
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  let n = 0;
  await page.route(
    (url) => url.pathname === `/api/v1/generations/${live.id}`,
    async (route) => {
      n++;
      if (n <= 2) return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
      await new Promise((r) => setTimeout(r, 2500));
      return route.fallback();
    },
  );
  await openCharacter(page, liveChar, "light");
  const c = card(page, live.id);
  await expect(c.getByTestId("result-pending")).toHaveCount(2, { timeout: PAGE_LOAD });
  await addImage(U.userId, liveChar, live.id, 0, 0.62, 8000);
  await addImage(U.userId, liveChar, live.id, 1, 0.48, 8000);
  await setGen(live.id, { status: "succeeded", stage: "done", progress: 100 });
  await expect(c.getByTestId("result-image")).toHaveCount(2, { timeout: 40_000 });
  await expect(c.getByTestId("status-badge")).toHaveText("Done");
  expect(n).toBeGreaterThanOrEqual(3);
  await ctx.close();
});
