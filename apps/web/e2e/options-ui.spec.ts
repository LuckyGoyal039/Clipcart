/**
 * Generation options in the UI: the method picker and image count (light + dark), the multi-image
 * results grid with per-image scores, partial and running states, gallery, detail, Make another like this
 * and the daily cap in Studio. Every generation state is seeded in the DB with no job row
 * (support/seed.ts), and the one create is answered by page.route, so nothing is queued and no
 * worker is involved.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Generation } from "../src/lib/api-types";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { signUp } from "./support/flow";
import { addReferencePhoto, seedGeneration, seedUsage, userIdByEmail } from "./support/seed";

test.describe.configure({ mode: "serial" });

const email = testEmail("options-ui-");
const capEmail = testEmail("options-cap-");
const STATE = path.join(os.tmpdir(), `clipcart-options-ui-${process.pid}.json`);

let userId = "";
let charId = "";
const gens: Record<"grid" | "partial" | "running" | "queued" | "single", { id: string; seed: number }> = {} as never;

test.use({ storageState: STATE });

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  const ctx = await browser.newContext({ baseURL, storageState: undefined });
  const page = await ctx.newPage();
  await signUp(page, email);
  const res = await page.request.post("/api/v1/characters", { data: { name: "Options Face", consent: { accepted: true, version: "2026-12-v1" } } });
  expect(res.status()).toBe(201);
  charId = (await res.json()).id;
  userId = await userIdByEmail(email);
  await addReferencePhoto(userId, charId);
  // Oldest first, so the feed (newest first) shows grid at the top.
  const t = Date.now();
  gens.single = await seedGeneration(userId, charId, { seed: 500, images: [{ position: 0, arcface: 0.62 }], createdAt: new Date(t - 50_000) });
  gens.queued = await seedGeneration(userId, charId, { status: "queued", numImages: 3, faceMethod: "prompt_only", seed: 700, createdAt: new Date(t - 40_000) });
  gens.running = await seedGeneration(userId, charId, {
    status: "running", numImages: 3, stage: "generating", progress: 40, seed: 900, images: [{ position: 0, arcface: 0.48 }], createdAt: new Date(t - 30_000),
  });
  gens.partial = await seedGeneration(userId, charId, {
    numImages: 4, seed: 1100, errorCode: "GPU_OUT_OF_MEMORY", errorMessage: "Made 3 of 4 images. The GPU ran out of memory.",
    images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.31 }, { position: 2, arcface: 0.48 }], createdAt: new Date(t - 20_000),
  });
  gens.grid = await seedGeneration(userId, charId, {
    faceMethod: "prompt_only", numImages: 4, seed: 1300,
    images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.31 }, { position: 2, arcface: null, faceDetected: false }, { position: 3, arcface: 0.48 }],
    createdAt: new Date(t - 10_000),
  });
  await ctx.storageState({ path: STATE });
  await ctx.close();
});

test.afterAll(async () => {
  await deleteTestUsers([email, capEmail]);
  fs.rmSync(STATE, { force: true });
});

async function useTheme(page: Page, theme: "light" | "dark", baseURL: string) {
  await page.context().addCookies([{ name: "clipcart-theme", value: theme, url: baseURL }]);
  await page.addInitScript((v) => localStorage.setItem("clipcart-theme", v), theme);
}

async function openCharacter(page: Page, theme: "light" | "dark") {
  await page.goto(`/characters/${charId}`);
  if (theme === "dark") await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  else await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  // The page loads the character and the feed over the API first; allow for a slow dev server / DB.
  await expect(page.getByTestId("composer")).toBeVisible({ timeout: PAGE_LOAD });
  await expect(page.getByTestId("generation-card").first()).toBeVisible({ timeout: PAGE_LOAD });
}

const PAGE_LOAD = 60_000;
const card = (page: Page, id: string) => page.locator(`[data-testid="generation-card"][data-generation-id="${id}"]`);
const style = (l: Locator, prop: "backgroundColor" | "borderColor" | "color") =>
  l.evaluate((el, p) => getComputedStyle(el)[p as "color"], prop);

for (const theme of ["light", "dark"] as const) {
  test(`composer: method picker and image count (${theme})`, async ({ page, baseURL }) => {
    await useTheme(page, theme, baseURL!);
    await openCharacter(page, theme);

    const instant = page.getByTestId("method-instantid");
    const promptOnly = page.getByTestId("method-prompt_only");
    // The method is picked automatically; the override lives under Advanced settings.
    await expect(page.getByRole("radiogroup", { name: "Face method" })).toHaveCount(0);
    await page.getByTestId("advanced-toggle").click();
    await expect(page.getByRole("radiogroup", { name: "Face method" })).toBeVisible();
    await expect(page.getByTestId("method-auto")).toHaveAttribute("aria-checked", "true");
    await expect(instant).toHaveAttribute("aria-checked", "false");
    await expect(promptOnly).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("num-images-1")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("generate-button")).toHaveText(/^\s*Generate\s*$/);

    await promptOnly.click();
    await expect(promptOnly).toHaveAttribute("aria-checked", "true");
    await expect(instant).toHaveAttribute("aria-checked", "false");
    await expect(page.locator("#identity")).toBeDisabled();
    await expect(page.getByText("Only used by InstantID")).toBeVisible();
    await expect(page.getByTestId("advanced-toggle")).toHaveText(/^\s*Advanced settings\s*$/);

    await expect(page.getByTestId("num-images-3")).toHaveCount(0); // How many: 1, 2 or 4
    await page.getByTestId("num-images-4").click();
    await expect(page.getByTestId("num-images-4")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("num-images-1")).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("generate-button")).toContainText("Generate 4");

    // Selected and unselected chips look different, and the chip text is readable on its background.
    const [selBg, selBorder, selColor] = await Promise.all([style(promptOnly, "backgroundColor"), style(promptOnly, "borderColor"), style(promptOnly, "color")]);
    const [offBg, offBorder] = await Promise.all([style(instant, "backgroundColor"), style(instant, "borderColor")]);
    expect(selBg !== offBg || selBorder !== offBorder).toBe(true);
    expect(selColor).not.toBe(selBg);

    // Back to InstantID re-enables the slider.
    await instant.click();
    await expect(page.locator("#identity")).toBeEnabled();
    await promptOnly.click();

    // The create request carries both fields; it is answered here, so nothing is queued.
    const queued = (await (await page.request.get(`/api/v1/generations/${gens.queued.id}`)).json()) as Generation;
    let posted: Record<string, unknown> | null = null;
    await page.route(
      (url) => url.pathname === "/api/v1/generations",
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        posted = route.request().postDataJSON();
        await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify(queued) });
      },
    );
    await page.getByTestId("prompt-input").fill("a portrait by the sea");
    const meReload = page.waitForRequest((r) => new URL(r.url()).pathname === "/api/v1/me" && r.method() === "GET");
    await page.getByTestId("generate-button").click();
    await meReload; // Studio reloads /me after a create (daily cap)
    expect(posted).toMatchObject({ faceMethod: "prompt_only", numImages: 4, characterId: charId, prompt: "a portrait by the sea" });
  });

  test(`results grid, partial and running cards (${theme})`, async ({ page, baseURL }) => {
    await useTheme(page, theme, baseURL!);
    await openCharacter(page, theme);

    // 4 images, scores per image, in position order.
    const grid = card(page, gens.grid.id);
    const cells = grid.getByTestId("result-image");
    await expect(cells).toHaveCount(4);
    await expect(cells.nth(0)).toHaveAttribute("data-position", "0");
    await expect(cells.nth(3)).toHaveAttribute("data-position", "3");
    const badges = grid.getByTestId("score-badge");
    await expect(badges).toHaveCount(4);
    await expect(badges.nth(0)).toContainText("0.62");
    await expect(badges.nth(1)).toContainText("0.31");
    await expect(badges.nth(2)).toContainText("No face found");
    await expect(badges.nth(3)).toContainText("0.48");
    await expect(grid.getByTestId("generation-details")).toHaveCount(0); // behind "Details"
    await grid.getByTestId("details-toggle").click();
    await expect(grid.getByTestId("best-match")).toContainText("0.62");
    await expect(grid.getByTestId("meta-method")).toContainText("Prompt only");
    await expect(grid.getByTestId("meta-identity")).toContainText("—");
    await expect(grid.getByTestId("result-pending")).toHaveCount(0);
    await expect(grid.getByTestId("partial-notice")).toHaveCount(0);
    // Grid cells load the thumbnails and link to the full image.
    await expect(cells.nth(1).locator("img")).toHaveAttribute("src", /\/1-thumb\.webp\?/);
    await expect(cells.nth(1)).toHaveAttribute("href", /\/1\.webp\?/);

    // Partial: 3 of 4 made.
    const partial = card(page, gens.partial.id);
    await expect(partial.getByTestId("partial-notice")).toContainText("Made 3 of 4");
    await expect(partial.getByTestId("partial-notice")).toContainText("GPU_OUT_OF_MEMORY");
    await expect(partial.getByTestId("result-image")).toHaveCount(3);
    await expect(partial.getByTestId("result-missing")).toHaveCount(1);
    await expect(partial.getByTestId("generation-error")).toHaveCount(0);

    // Running: 1 made, 2 pending, label names the image being made.
    const running = card(page, gens.running.id);
    await expect(running.getByTestId("result-image")).toHaveCount(1);
    await expect(running.getByTestId("result-pending")).toHaveCount(2);
    await expect(running.getByTestId("stage-label")).toContainText("image 2 of 3");

    // A single-image generation keeps the one big frame.
    const single = card(page, gens.single.id);
    await expect(single.getByTestId("generated-image")).toBeVisible();
    await expect(single.getByTestId("results-grid")).toHaveCount(0);
    await expect(single.getByTestId("score-badge")).toContainText("0.62");
  });
}

test("gallery: image count, best score and method chips", async ({ page }) => {
  await page.goto("/gallery");
  const tile = page.locator(`[data-testid="gallery-item"][href="/generations/${gens.grid.id}"]`);
  await expect(tile).toBeVisible({ timeout: PAGE_LOAD });
  await expect(tile.getByTestId("image-count")).toHaveText("×4");
  await expect(tile.getByTestId("method-chip")).toContainText("Prompt only");
  await expect(tile.getByTestId("score-badge")).toContainText("0.62");
  const partial = page.locator(`[data-testid="gallery-item"][href="/generations/${gens.partial.id}"]`);
  await expect(partial.getByTestId("image-count")).toHaveText("×3");
  await expect(partial.getByTestId("method-chip")).toHaveCount(0);
  const single = page.locator(`[data-testid="gallery-item"][href="/generations/${gens.single.id}"]`);
  await expect(single.getByTestId("image-count")).toHaveCount(0);
});

test("detail: thumbnail strip selects the image, its seed and its score", async ({ page }) => {
  await page.goto(`/generations/${gens.grid.id}`);
  const thumbs = page.getByTestId("detail-thumb");
  await expect(thumbs.first()).toBeVisible({ timeout: PAGE_LOAD });
  await expect(thumbs).toHaveCount(4);
  await expect(thumbs.nth(0)).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("detail-method")).toContainText("SDXL · Prompt only");
  await expect(page.getByTestId("detail-meta-seed")).toContainText(String(gens.grid.seed));
  await expect(thumbs.nth(1).getByTestId("detail-thumb-score")).toHaveText("0.31");

  await thumbs.nth(2).click();
  await expect(thumbs.nth(2)).toHaveAttribute("aria-pressed", "true");
  await expect(thumbs.nth(0)).toHaveAttribute("aria-pressed", "false");
  const src = await page.getByTestId("generated-image").getAttribute("src");
  expect(new URL(src!).pathname.endsWith("/2.webp")).toBe(true);
  await expect(page.getByTestId("detail-meta-seed")).toContainText(String(gens.grid.seed + 2));
  await expect(page.getByTestId("detail-meta-face-found")).toContainText("No");
  await expect(page.getByTestId("score-explainer")).toContainText("No face found");

  await page.goto(`/generations/${gens.partial.id}`);
  await expect(page.getByTestId("partial-notice")).toContainText("Made 3 of 4", { timeout: PAGE_LOAD });
  await expect(page.getByTestId("detail-thumb")).toHaveCount(3);
});

test("Make another like this copies the method and the image count, with a new random seed", async ({ page }) => {
  await page.goto(`/characters/${charId}`);
  await expect(card(page, gens.grid.id)).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("advanced-toggle").click();
  await expect(page.getByTestId("method-auto")).toHaveAttribute("aria-checked", "true");
  await card(page, gens.grid.id).getByRole("button", { name: "Make another like this" }).click();
  await expect(page.getByTestId("method-prompt_only")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("num-images-4")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("generate-button")).toContainText("Generate 4");
  await expect(page.getByTestId("seed-input")).toHaveValue("");
});

test("pickers follow the WAI-ARIA radio group pattern (one Tab stop, arrows move the selection)", async ({ page }) => {
  await page.goto(`/characters/${charId}`);
  await expect(card(page, gens.grid.id)).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("advanced-toggle").click();
  const methods = page.getByRole("radiogroup", { name: "Face method" }).getByRole("radio");
  const counts = page.getByRole("radiogroup", { name: "How many" }).getByRole("radio");
  // One Tab stop per group: the checked radio.
  await expect(methods.nth(0)).toHaveAttribute("tabindex", "0");
  await expect(methods.nth(1)).toHaveAttribute("tabindex", "-1");
  await expect(counts.nth(0)).toHaveAttribute("tabindex", "0");
  for (const i of [1, 2]) await expect(counts.nth(i)).toHaveAttribute("tabindex", "-1");

  await methods.nth(0).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("method-instantid")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("method-instantid")).toBeFocused();
  await expect(page.getByTestId("method-instantid")).toHaveAttribute("tabindex", "0");
  await expect(page.getByTestId("method-auto")).toHaveAttribute("tabindex", "-1");
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("method-prompt_only")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowRight"); // wraps
  await expect(page.getByTestId("method-auto")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("method-auto")).toBeFocused();
  await page.keyboard.press("ArrowLeft"); // wraps back
  await expect(page.getByTestId("method-prompt_only")).toBeFocused();

  await page.getByTestId("num-images-1").focus();
  await page.keyboard.press("End");
  await expect(page.getByTestId("num-images-4")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("num-images-4")).toBeFocused();
  await page.keyboard.press("ArrowDown"); // wraps to 1
  await expect(page.getByTestId("num-images-1")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowUp");
  await expect(page.getByTestId("num-images-4")).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("num-images-2")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("generate-button")).toContainText("Generate 2");
  // Tab leaves the group for the Layout select.
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Layout", { exact: true })).toBeFocused();
});

test("delete confirmation names the number of images", async ({ page }) => {
  await page.goto(`/characters/${charId}`);
  await expect(card(page, gens.grid.id)).toBeVisible({ timeout: PAGE_LOAD });
  // Delete asks in a confirm dialog (role=alertdialog); Cancel leaves everything in place.
  const asked: string[] = [];
  const ask = async () => {
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    asked.push((await dialog.getByRole("heading").textContent()) ?? "");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
  };
  for (const id of [gens.grid.id, gens.partial.id, gens.single.id]) {
    await card(page, id).getByRole("button", { name: "Delete", exact: true }).click();
    await ask();
  }
  expect(asked).toEqual([
    "Delete this generation and its 4 images?",
    "Delete this generation and its 3 images?",
    "Delete this generation and its image?",
  ]);
  await expect(card(page, gens.grid.id)).toBeVisible();

  await page.goto(`/generations/${gens.grid.id}`);
  await expect(page.getByTestId("detail-thumb").first()).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await ask();
  expect(asked.at(-1)).toBe("Delete this generation and its 4 images?");
});

test("Studio keeps Generate off until /me answers, and reloads /me after a 429", async ({ page }) => {
  // Hold /me until released, to see the loading state.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let meCalls = 0;
  await page.route(
    (url) => url.pathname === "/api/v1/me",
    async (route) => {
      meCalls += 1;
      if (meCalls === 1) await held;
      await route.fallback();
    },
  );
  await page.goto(`/characters/${charId}`);
  await expect(page.getByTestId("prompt-input")).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("prompt-input").fill("a portrait");
  await expect(page.getByTestId("generate-button")).toBeDisabled();
  await expect(page.getByTestId("composer")).toContainText("Checking your daily limit");
  release();
  await expect(page.getByTestId("generate-button")).toBeEnabled({ timeout: PAGE_LOAD });
  await expect(page.getByTestId("composer")).not.toContainText("Checking your daily limit");

  // A 429 from the create (usage rose elsewhere) refreshes /me.
  await page.route(
    (url) => url.pathname === "/api/v1/generations",
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fulfill({
        status: 429,
        contentType: "application/problem+json",
        headers: { "Retry-After": "3600" },
        body: JSON.stringify({
          type: "https://clipcart.dev/errors/user-daily-limit", title: "Daily image limit reached", status: 429,
          code: "USER_DAILY_LIMIT", detail: "You have used 50 of 50 images today. This needs 1. Resets at 00:00 UTC.", requestId: "req_test",
        }),
      });
    },
  );
  const before = meCalls;
  await page.getByTestId("generate-button").click();
  // meCalls is bumped inside the route handler, which can run after the "request" event: poll the counter itself.
  await expect.poll(() => meCalls).toBeGreaterThan(before);
  await expect(page.getByText("USER_DAILY_LIMIT").first()).toBeVisible();
});

test("daily cap in Studio: Generate is disabled when the images would pass it", async ({ browser, baseURL }) => {
  // NOTE: a run that crosses 00:00 UTC here can flake (the day changes under it).
  const ctx = await browser.newContext({ baseURL, storageState: undefined });
  const page = await ctx.newPage();
  try {
    await signUp(page, capEmail);
    const res = await page.request.post("/api/v1/characters", { data: { name: "Cap Face", consent: { accepted: true, version: "2026-12-v1" } } });
    const capChar = (await res.json()).id as string;
    const capUser = await userIdByEmail(capEmail);
    await addReferencePhoto(capUser, capChar);
    await seedUsage(capUser, capChar, [...Array.from({ length: 12 }, () => ({ numImages: 4, status: "succeeded" })), { numImages: 1, status: "succeeded" }]);

    await page.goto(`/characters/${capChar}`);
    await expect(page.getByTestId("prompt-input")).toBeVisible({ timeout: PAGE_LOAD });
    await page.getByTestId("prompt-input").fill("a portrait");
    const button = page.getByTestId("generate-button");
    await expect(button).toBeEnabled();
    await page.getByTestId("num-images-2").click();
    await expect(button).toBeDisabled();
    await expect(page.getByTestId("composer")).toContainText("Only 1 image left today");
    await page.getByTestId("num-images-1").click();
    await expect(button).toBeEnabled();
    await expect(page.getByTestId("composer")).not.toContainText("left today");
  } finally {
    await ctx.close();
  }
});
