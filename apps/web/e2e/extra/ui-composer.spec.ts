/** (Adopted from the hostile test round, tester 2.)
 * Hostile tester 2: the composer's method picker and image count (FINAL-PLAN §1 apps/web composer.tsx,
 * §4 options-ui), in both themes, with keyboard, disabled states and the request body. Every create
 * is answered by page.route, so nothing is queued.
 */
import { expect, test, type Page } from "@playwright/test";
import type { Generation } from "../../src/lib/api-types";
import { deleteTestUsers } from "../support/cleanup";
import { seedGeneration } from "../support/seed";
import { MAX_SEED, PAGE_LOAD, THEMES, YESTERDAY, card, css, newUser, openCharacter, themedContext, transitionsDone } from "./ui-support";

test.describe.configure({ mode: "default" });

let U: Awaited<ReturnType<typeof newUser>>;
let charId = "";
let queuedGen: Generation;
const g: Record<string, { id: string; seed: number }> = {};

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  U = await newUser(browser, baseURL!, "comp", ["Comp Face"]);
  charId = U.chars[0];
  const t = YESTERDAY().getTime();
  g.queued = await seedGeneration(U.userId, charId, { status: "queued", numImages: 3, faceMethod: "prompt_only", seed: 700, createdAt: new Date(t) });
  g.insta2 = await seedGeneration(U.userId, charId, {
    numImages: 2, seed: 4242, identityStrength: 0.65, images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.48 }], createdAt: new Date(t + 1000),
  });
  g.failed = await seedGeneration(U.userId, charId, {
    status: "failed", numImages: 3, faceMethod: "prompt_only", seed: 9999, errorCode: "INTERNAL", errorMessage: "Something broke.", createdAt: new Date(t + 2000),
  });
});

test.afterAll(async () => {
  if (U) await deleteTestUsers([U.email]);
});

async function fetchGen(page: Page, id: string): Promise<Generation> {
  return (await (await page.request.get(`/api/v1/generations/${id}`)).json()) as Generation;
}

/** Answers POST /api/v1/generations with `body` and records what was posted. GETs go through. */
async function capturePosts(page: Page, body: Generation, delayMs = 0) {
  const posts: Record<string, unknown>[] = [];
  await page.route(
    (url) => url.pathname === "/api/v1/generations",
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      posts.push(route.request().postDataJSON());
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify(body) });
    },
  );
  return posts;
}

for (const theme of THEMES) {
  test.describe(`theme ${theme}`, () => {
    test(`[${theme}] radiogroups: names, Auto + 2 methods under Advanced (no LoRA), counts 1 / 2 / 4, defaults`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      await openCharacter(page, charId, theme);
      await expect(page.getByTestId("method-picker")).toHaveCount(0); // picked automatically
      await page.getByTestId("advanced-toggle").click();
      const methods = page.getByRole("radiogroup", { name: "Face method" }).getByRole("radio");
      await expect(methods).toHaveCount(3);
      await expect(methods.nth(0)).toHaveAttribute("data-testid", "method-auto");
      await expect(methods.nth(1)).toHaveAttribute("data-testid", "method-instantid");
      await expect(methods.nth(2)).toHaveAttribute("data-testid", "method-prompt_only");
      await expect(page.getByRole("radiogroup", { name: "Face method" })).not.toContainText(/lora/i);
      const counts = page.getByRole("radiogroup", { name: "How many" }).getByRole("radio");
      await expect(counts).toHaveCount(3);
      for (const i of [1, 2, 4]) await expect(page.getByTestId(`num-images-${i}`)).toHaveText(String(i));
      await expect(page.getByTestId("num-images-3")).toHaveCount(0);
      await expect(page.getByTestId("num-images-5")).toHaveCount(0);
      await expect(page.getByTestId("num-images-0")).toHaveCount(0);
      await expect(page.getByTestId("method-auto")).toHaveAttribute("aria-checked", "true");
      await expect(page.getByTestId("num-images-1")).toHaveAttribute("aria-checked", "true");
      // exactly one checked per group
      await expect(page.locator('[data-testid^="method-"][aria-checked="true"]')).toHaveCount(1);
      await expect(page.locator('[data-testid^="num-images-"][aria-checked="true"]')).toHaveCount(1);
      await ctx.close();
    });

    test(`[${theme}] keyboard: arrows + Space / Enter select method and count; label "Generate 4"`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      await openCharacter(page, charId, theme);
      await page.getByTestId("advanced-toggle").click();
      await page.getByTestId("method-instantid").focus();
      // ARIA radio group: one Tab stop per group, arrows move focus and selection.
      await page.keyboard.press("ArrowRight");
      await expect(page.getByTestId("method-prompt_only")).toBeFocused();
      await page.keyboard.press("Space");
      await expect(page.getByTestId("method-prompt_only")).toHaveAttribute("aria-checked", "true");
      await expect(page.getByTestId("method-instantid")).toHaveAttribute("aria-checked", "false");
      await page.getByTestId("num-images-4").focus();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("num-images-4")).toHaveAttribute("aria-checked", "true");
      await expect(page.getByTestId("generate-button")).toContainText("Generate 4");
      await page.getByTestId("num-images-2").focus();
      await page.keyboard.press("Space");
      await expect(page.getByTestId("generate-button")).toContainText("Generate 2");
      await page.getByTestId("num-images-1").focus();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("generate-button")).toHaveText(/^\s*Generate\s*$/);
      await ctx.close();
    });

    test(`[${theme}] prompt_only disables identity, InstantID restores it with the same value`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      await openCharacter(page, charId, theme);
      await page.getByTestId("advanced-toggle").click();
      const slider = page.locator("#identity");
      await expect(slider).toBeEnabled();
      const before = await slider.inputValue();
      await expect(page.getByTestId("advanced-toggle")).toHaveText(/^\s*Advanced settings\s*$/);
      await page.getByTestId("method-prompt_only").click();
      await expect(slider).toBeDisabled();
      await expect(page.getByText("Only used by InstantID")).toBeVisible();
      await page.getByTestId("method-instantid").click();
      await expect(slider).toBeEnabled();
      await expect(slider).toHaveValue(before);
      await expect(page.getByText("Only used by InstantID")).toHaveCount(0);
      await ctx.close();
    });

    test(`[${theme}] seed span: MAX_SEED is fine with 1 image, blocks Generate with 2`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      await openCharacter(page, charId, theme);
      await page.getByTestId("prompt-input").fill("a portrait");
      await page.getByTestId("advanced-toggle").click();
      await page.getByTestId("seed-input").fill(String(MAX_SEED));
      const button = page.getByTestId("generate-button");
      await expect(button).toBeEnabled();
      await page.getByTestId("num-images-2").click();
      await expect(button).toBeDisabled();
      await expect(page.getByTestId("seed-input")).toHaveClass(/border-bad/);
      await page.getByTestId("num-images-1").click();
      await expect(button).toBeEnabled();
      await expect(page.getByTestId("seed-input")).not.toHaveClass(/border-bad/);
      await ctx.close();
    });

    test(`[${theme}] picker chips use theme tokens: selected differs from unselected, text readable`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      await openCharacter(page, charId, theme);
      await page.getByTestId("num-images-4").click();
      const on = page.getByTestId("num-images-4");
      const off = page.getByTestId("num-images-2");
      // The chips fade between colours (transition-colors): read them once selected and the fade is over.
      await expect(on.and(page.locator('[aria-checked="true"], [aria-pressed="true"]'))).toHaveCount(1);
      await Promise.all([transitionsDone(on), transitionsDone(off)]);
      const [onBg, onBorder, onColor, offBg, offBorder, offColor] = await Promise.all([
        css(on, "background-color"), css(on, "border-color"), css(on, "color"),
        css(off, "background-color"), css(off, "border-color"), css(off, "color"),
      ]);
      expect(onBg !== offBg || onBorder !== offBorder).toBe(true);
      expect(onColor).not.toBe(onBg);
      expect(offColor).not.toBe(offBg);
      await ctx.close();
    });

    test(`[${theme}] the POST carries prompt_only, 4 images and the exact seed (Ctrl+Enter)`, async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, U.state, theme);
      const page = await ctx.newPage();
      queuedGen ??= await fetchGen(page, g.queued.id);
      const posts = await capturePosts(page, queuedGen);
      await openCharacter(page, charId, theme);
      await page.getByTestId("advanced-toggle").click();
      await page.getByTestId("method-prompt_only").click();
      await page.getByTestId("num-images-4").click();
      await page.getByTestId("seed-input").fill(String(MAX_SEED - 3));
      await page.getByTestId("prompt-input").fill("keyboard submit");
      await expect(page.getByTestId("generate-button")).toBeEnabled();
      await page.getByTestId("prompt-input").press("Control+Enter");
      await expect.poll(() => posts.length).toBe(1);
      expect(posts[0]).toMatchObject({ faceMethod: "prompt_only", numImages: 4, seed: MAX_SEED - 3, characterId: charId, baseModel: "sdxl" });
      expect(typeof posts[0].seed).toBe("number");
      await ctx.close();
    });
  });
}

test("chip colours change between light and dark (tokens, not fixed colours)", async ({ browser, baseURL }) => {
  const colours: Record<string, string[]> = {};
  for (const theme of THEMES) {
    const ctx = await themedContext(browser, baseURL!, U.state, theme);
    const page = await ctx.newPage();
    await openCharacter(page, charId, theme);
    await page.getByTestId("advanced-toggle").click();
    const off = page.getByTestId("method-prompt_only");
    const on = page.getByTestId("method-auto");
    colours[theme] = [await css(off, "color"), await css(on, "color"), await css(off, "border-color")];
    await ctx.close();
  }
  expect(colours.light[0]).not.toBe(colours.dark[0]);
  // The selected chip is the lime call-to-action fill with ink text in BOTH themes (by design, --cta / --cta-fg),
  // so its text colour is the same; the unselected chip's text and border follow the theme.
  expect(colours.light[1]).toBe(colours.dark[1]);
  expect(colours.light[2]).not.toBe(colours.dark[2]);
});

test("seed span boundary: MAX_SEED-1 ok for 2 images, blocked for 4", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await openCharacter(page, charId);
  await page.getByTestId("prompt-input").fill("a portrait");
  await page.getByTestId("advanced-toggle").click();
  await page.getByTestId("seed-input").fill(String(MAX_SEED - 1));
  const button = page.getByTestId("generate-button");
  await page.getByTestId("num-images-2").click();
  await expect(button).toBeEnabled();
  await page.getByTestId("num-images-4").click();
  await expect(button).toBeDisabled();
  await page.getByTestId("seed-input").fill(String(MAX_SEED - 3));
  await expect(button).toBeEnabled();
  await ctx.close();
});

test("default create body is instantid (Auto, no LoRA) with numImages 1", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  queuedGen ??= await fetchGen(page, g.queued.id);
  const posts = await capturePosts(page, queuedGen);
  await openCharacter(page, charId);
  await page.getByTestId("prompt-input").fill("defaults");
  await page.getByTestId("generate-button").click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toMatchObject({ faceMethod: "instantid", numImages: 1 });
  expect(posts[0]).not.toHaveProperty("seed");
  await ctx.close();
});

test("a created multi-image generation appears as a queued card with one pending cell per image", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  queuedGen ??= await fetchGen(page, g.queued.id);
  const posts = await capturePosts(page, queuedGen);
  await openCharacter(page, charId, "dark");
  await page.getByTestId("advanced-toggle").click();
  await page.getByTestId("method-prompt_only").click();
  await page.getByTestId("num-images-4").click();
  await page.getByTestId("prompt-input").fill("three please");
  await page.getByTestId("generate-button").click();
  await expect.poll(() => posts.length).toBe(1);
  const c = page.getByTestId("generation-card").first();
  await expect(c).toHaveAttribute("data-generation-id", g.queued.id);
  await expect(c.getByTestId("result-pending")).toHaveCount(3);
  await expect(c.getByTestId("result-image")).toHaveCount(0);
  await expect(c.getByTestId("stage-label")).toContainText("In queue");
  await c.getByTestId("details-toggle").click();
  await expect(c.getByTestId("meta-method")).toContainText("Prompt only");
  await expect(c.getByTestId("meta-identity")).toContainText("—");
  await ctx.close();
});

test("slow create: double click while submitting sends exactly one POST", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  queuedGen ??= await fetchGen(page, g.queued.id);
  const posts = await capturePosts(page, queuedGen, 2500);
  await openCharacter(page, charId);
  await page.getByTestId("num-images-2").click();
  await page.getByTestId("prompt-input").fill("slow network");
  const button = page.getByTestId("generate-button");
  await button.click();
  await expect(button).toBeDisabled();
  await button.click({ force: true }).catch(() => undefined);
  await page.getByTestId("prompt-input").press("Control+Enter");
  await expect(button).toBeEnabled({ timeout: 15_000 });
  expect(posts.length).toBe(1);
  expect(posts[0]).toMatchObject({ numImages: 2 });
  await ctx.close();
});

test("Create page (/create?character=) renders the same pickers and sends them", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  queuedGen ??= await fetchGen(page, g.queued.id);
  const posts = await capturePosts(page, queuedGen);
  await page.goto(`/create?character=${charId}`);
  await expect(page.getByTestId("composer")).toBeVisible({ timeout: PAGE_LOAD });
  await expect(page.getByTestId("image-count-picker")).toBeVisible();
  await expect(page.getByLabel("Layout", { exact: true })).toBeVisible();
  await page.getByTestId("advanced-toggle").click();
  await expect(page.getByTestId("method-picker")).toBeVisible();
  await page.getByTestId("method-prompt_only").click();
  await page.getByTestId("num-images-2").click();
  await page.getByTestId("prompt-input").fill("from create");
  await page.getByTestId("generate-button").click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toMatchObject({ faceMethod: "prompt_only", numImages: 2, characterId: charId });
  await ctx.close();
});

test("Make another like this on an InstantID ×2 card resets a prompt_only ×4 draft to InstantID ×2 with a new seed", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await openCharacter(page, charId);
  await expect(card(page, g.insta2.id)).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("advanced-toggle").click();
  await page.getByTestId("method-prompt_only").click();
  await page.getByTestId("num-images-4").click();
  await page.getByTestId("seed-input").fill("123");
  await card(page, g.insta2.id).getByRole("button", { name: "Make another like this" }).click();
  await expect(page.getByTestId("method-instantid")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("num-images-2")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("generate-button")).toContainText("Generate 2");
  await expect(page.locator("#identity")).toHaveValue("0.65");
  // Same prompt and settings, NEW random seed (empty = random), not the card's 4242.
  await expect(page.getByTestId("seed-input")).toHaveValue("");
  await ctx.close();
});

test("Try again on a failed prompt_only ×3 card keeps the method and count and clears the seed", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await openCharacter(page, charId, "dark");
  const c = card(page, g.failed.id);
  await expect(c).toBeVisible({ timeout: PAGE_LOAD });
  await expect(c.getByTestId("generation-error")).toBeVisible();
  // a failed multi-image generation with no images: every cell is "Not made", none pending
  await expect(c.getByTestId("result-missing")).toHaveCount(3);
  await expect(c.getByTestId("result-pending")).toHaveCount(0);
  await c.getByRole("button", { name: "Try again" }).click();
  await page.getByTestId("advanced-toggle").click();
  await expect(page.getByTestId("method-prompt_only")).toHaveAttribute("aria-checked", "true");
  // A copied count outside 1 / 2 / 4 still shows (and is sent) as it was.
  await expect(page.getByTestId("num-images-3")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("seed-input")).toHaveValue("");
  await ctx.close();
});
