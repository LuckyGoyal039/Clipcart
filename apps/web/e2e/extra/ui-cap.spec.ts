/** (Adopted from the hostile test round, tester 2.)
 * Hostile tester 2: the daily image cap and the image-level queue limit as the user meets them in
 * Studio (FINAL-PLAN rule 7, §1 studio.tsx / guards.ts / generations route, §4 "Cap in Studio").
 * Usage is seeded by SQL; the only real POSTs are ones the server must refuse with 429 (if one is
 * accepted by mistake it is cancelled at once).
 */
import { expect, test, type Page } from "@playwright/test";
import type { Me } from "../../src/lib/api-types";
import { deleteTestUsers } from "../support/cleanup";
import { seedGeneration, seedUsage } from "../support/seed";
import { PAGE_LOAD, THEMES, YESTERDAY, countGenerations, css, newUser, openCharacter, themedContext } from "./ui-support";

test.describe.configure({ mode: "default" });

const emails: string[] = [];
test.afterAll(async () => {
  if (emails.length) await deleteTestUsers(emails);
});

const today = (n: number, numImages = 4, status = "succeeded") => Array.from({ length: n }, () => ({ numImages, status }));

async function user(browser: Parameters<typeof newUser>[0], baseURL: string, tag: string) {
  const u = await newUser(browser, baseURL, tag, [`${tag} face`]);
  emails.push(u.email);
  return u;
}

async function me(page: Page): Promise<Me> {
  return (await (await page.request.get("/api/v1/me")).json()) as Me;
}

/** Clicks Generate for real and returns the response (cancelling anything that was queued by mistake). */
async function realGenerate(page: Page) {
  const [res] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/generations" && r.request().method() === "POST"),
    page.getByTestId("generate-button").click(),
  ]);
  if (res.status() === 202) {
    const body = await res.json();
    await page.request.post(`/api/v1/generations/${body.id}/cancel`);
  }
  return res;
}

const toast = (page: Page, text: string | RegExp) => page.locator("[data-sonner-toast]").filter({ hasText: text });

for (const theme of THEMES) {
  test(`[${theme}] 50 of 50 used: Generate is off for every count and method, with the reset hint`, async ({ browser, baseURL }) => {
    test.setTimeout(180_000);
    const u = await user(browser, baseURL!, `capfull${theme}`);
    await seedUsage(u.userId, u.chars[0], [...today(12), { numImages: 2, status: "succeeded" }]);
    const ctx = await themedContext(browser, baseURL!, u.state, theme);
    const page = await ctx.newPage();
    const m = await me(page);
    expect(m.usageToday.images).toBe(50);
    expect(m.limits.imagesPerDay).toBe(50);
    await openCharacter(page, u.chars[0], theme);
    await page.getByTestId("prompt-input").fill("a portrait");
    const button = page.getByTestId("generate-button");
    const composer = page.getByTestId("composer");
    await page.getByTestId("advanced-toggle").click();
    for (const method of ["instantid", "prompt_only"]) {
      await page.getByTestId(`method-${method}`).click();
      for (const n of [1, 2, 4]) {
        await page.getByTestId(`num-images-${n}`).click();
        await expect(button).toBeDisabled();
        await expect(composer).toContainText("Daily image limit reached · resets 00:00 UTC");
      }
    }
    // the reason is readable (warn token, not the surface colour)
    const reason = composer.getByText("Daily image limit reached · resets 00:00 UTC");
    expect(await css(reason, "color")).not.toBe(await css(composer, "background-color"));
    // Ctrl+Enter does not get around the disabled button
    let posted = false;
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/v1/generations" && r.method() === "POST") posted = true;
    });
    await page.getByTestId("prompt-input").press("Control+Enter");
    await page.waitForTimeout(500);
    expect(posted).toBe(false);
    await ctx.close();
  });
}

test("exactly reaching the cap is allowed; failed, canceled and yesterday's rows do not count", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "capexact");
  await seedUsage(u.userId, u.chars[0], [
    ...today(11), { numImages: 2, status: "succeeded" }, // 46
    { numImages: 4, status: "failed" },
    { numImages: 4, status: "canceled" },
    { numImages: 4, status: "succeeded", createdAt: YESTERDAY() },
  ]);
  const ctx = await themedContext(browser, baseURL!, u.state, "light");
  const page = await ctx.newPage();
  expect((await me(page)).usageToday.images).toBe(46);
  await openCharacter(page, u.chars[0]);
  await page.getByTestId("prompt-input").fill("a portrait");
  await page.getByTestId("num-images-4").click();
  await expect(page.getByTestId("generate-button")).toBeEnabled();
  await expect(page.getByTestId("composer")).not.toContainText("left today");
  await expect(page.getByTestId("composer")).not.toContainText("Daily image limit");
  await ctx.close();
});

test("after a create, Studio reloads /me and turns Generate off once the cap is reached", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "capreload");
  await seedUsage(u.userId, u.chars[0], [...today(11), { numImages: 2, status: "succeeded" }]); // 46
  const shown = await seedGeneration(u.userId, u.chars[0], { status: "queued", numImages: 4, seed: 10, createdAt: YESTERDAY() });
  const ctx = await themedContext(browser, baseURL!, u.state, "dark");
  const page = await ctx.newPage();
  const body = await (await page.request.get(`/api/v1/generations/${shown.id}`)).text();
  // The create is answered here; the 4 images it "used" are written to the DB first, as the real route would.
  await page.route(
    (url) => url.pathname === "/api/v1/generations",
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await seedUsage(u.userId, u.chars[0], [{ numImages: 4, status: "queued" }]);
      await route.fulfill({ status: 202, contentType: "application/json", body });
    },
  );
  await openCharacter(page, u.chars[0], "dark");
  await page.getByTestId("prompt-input").fill("the last four");
  await page.getByTestId("num-images-4").click();
  const button = page.getByTestId("generate-button");
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.getByTestId("composer")).toContainText("Daily image limit reached · resets 00:00 UTC");
  await expect(button).toBeDisabled();
  await page.getByTestId("num-images-1").click();
  await expect(button).toBeDisabled();
  await ctx.close();
});

test("47 used: 4 images says \"Only 3 images left today\" (plural); 2 is allowed", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "capfew");
  await seedUsage(u.userId, u.chars[0], [...today(11), { numImages: 3, status: "succeeded" }]); // 47
  const ctx = await themedContext(browser, baseURL!, u.state, "light");
  const page = await ctx.newPage();
  await openCharacter(page, u.chars[0]);
  await page.getByTestId("prompt-input").fill("a portrait");
  const button = page.getByTestId("generate-button");
  await page.getByTestId("num-images-4").click();
  await expect(button).toBeDisabled();
  await expect(page.getByTestId("composer")).toContainText("Only 3 images left today");
  await page.getByTestId("num-images-2").click();
  await expect(button).toBeEnabled();
  await expect(page.getByTestId("composer")).not.toContainText("left today");
  await ctx.close();
});

test("queued and running images created today count toward the cap in Studio", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "capactive");
  await seedUsage(u.userId, u.chars[0], [...today(10), { numImages: 2, status: "succeeded" }, { numImages: 4, status: "queued" }, { numImages: 4, status: "running" }]);
  const ctx = await themedContext(browser, baseURL!, u.state, "dark");
  const page = await ctx.newPage();
  expect((await me(page)).usageToday.images).toBe(50);
  await openCharacter(page, u.chars[0], "dark");
  await page.getByTestId("prompt-input").fill("a portrait");
  await expect(page.getByTestId("generate-button")).toBeDisabled();
  await expect(page.getByTestId("composer")).toContainText("Daily image limit reached");
  await ctx.close();
});

test("slow /me: once it arrives the cap reason appears and Generate turns off", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "capslow");
  await seedUsage(u.userId, u.chars[0], [...today(12), { numImages: 2, status: "succeeded" }]); // 50
  const ctx = await themedContext(browser, baseURL!, u.state, "light");
  const page = await ctx.newPage();
  await page.route(
    (url) => url.pathname === "/api/v1/me",
    async (route) => {
      await new Promise((r) => setTimeout(r, 4000));
      await route.fallback();
    },
  );
  await openCharacter(page, u.chars[0]);
  await page.getByTestId("prompt-input").fill("a portrait");
  await expect(page.getByTestId("composer")).toContainText("Daily image limit reached", { timeout: 30_000 });
  await expect(page.getByTestId("generate-button")).toBeDisabled();
  await ctx.close();
});

test("stale tab: usage rose elsewhere, Generate gets a 429 USER_DAILY_LIMIT toast and nothing is queued", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "capstale");
  await seedUsage(u.userId, u.chars[0], [...today(11), { numImages: 2, status: "succeeded" }]); // 46
  const ctx = await themedContext(browser, baseURL!, u.state, "dark");
  const page = await ctx.newPage();
  await openCharacter(page, u.chars[0], "dark");
  await page.getByTestId("prompt-input").fill("from a stale tab");
  await expect(page.getByTestId("generate-button")).toBeEnabled();
  // another tab used the last 4 images
  await seedUsage(u.userId, u.chars[0], [{ numImages: 4, status: "succeeded" }]);
  const before = await countGenerations(u.userId);
  await expect(page.getByTestId("generation-card").first()).toBeVisible({ timeout: PAGE_LOAD });
  const cardsBefore = await page.getByTestId("generation-card").count();
  const res = await realGenerate(page);
  expect(res.status()).toBe(429);
  expect(res.headers()["content-type"]).toContain("application/problem+json");
  const retry = Number(res.headers()["retry-after"]);
  expect(Number.isInteger(retry) && retry >= 1 && retry <= 86400).toBe(true);
  const t = toast(page, "Daily image limit reached");
  await expect(t).toBeVisible();
  await expect(t).toContainText("You have used 50 of 50 images today. This needs 1.");
  await expect(t).toContainText("USER_DAILY_LIMIT");
  expect(await countGenerations(u.userId)).toBe(before);
  await expect(page.getByTestId("generation-card")).toHaveCount(cardsBefore);
  await ctx.close();
});

test("8 active images: a 1-image create gets 429 USER_QUEUE_LIMIT naming the image limit", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "queueimg");
  for (const s of [10, 20]) await seedGeneration(u.userId, u.chars[0], { status: "queued", numImages: 4, seed: s, createdAt: YESTERDAY() });
  const ctx = await themedContext(browser, baseURL!, u.state, "light");
  const page = await ctx.newPage();
  await openCharacter(page, u.chars[0]);
  await expect(page.getByTestId("generation-card")).toHaveCount(2, { timeout: PAGE_LOAD });
  await page.getByTestId("prompt-input").fill("one more");
  const before = await countGenerations(u.userId);
  const res = await realGenerate(page);
  expect(res.status()).toBe(429);
  expect((await res.json()).code).toBe("USER_QUEUE_LIMIT");
  const t = toast(page, "Too many generations in progress");
  await expect(t).toBeVisible();
  await expect(t).toContainText("8 images queued or running");
  await expect(t).toContainText("USER_QUEUE_LIMIT");
  expect(await countGenerations(u.userId)).toBe(before);
  await expect(page.getByTestId("generation-card")).toHaveCount(2);
  await ctx.close();
});

test("7 active images in 2 generations: 2 more are refused by the image limit", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "queue7");
  await seedGeneration(u.userId, u.chars[0], { status: "queued", numImages: 4, seed: 10, createdAt: YESTERDAY() });
  await seedGeneration(u.userId, u.chars[0], { status: "running", numImages: 3, seed: 20, createdAt: YESTERDAY() });
  const ctx = await themedContext(browser, baseURL!, u.state, "dark");
  const page = await ctx.newPage();
  await openCharacter(page, u.chars[0], "dark");
  await page.getByTestId("prompt-input").fill("two more");
  await page.getByTestId("num-images-2").click();
  const res = await realGenerate(page);
  expect(res.status()).toBe(429);
  const p = await res.json();
  expect(p.code).toBe("USER_QUEUE_LIMIT");
  expect(p.detail).toContain("7 now, this needs 2");
  await ctx.close();
});

test("3 active generations: the toast names the generation limit", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "queue3");
  for (const s of [10, 20, 30]) await seedGeneration(u.userId, u.chars[0], { status: "queued", numImages: 1, seed: s, createdAt: YESTERDAY() });
  const ctx = await themedContext(browser, baseURL!, u.state, "light");
  const page = await ctx.newPage();
  await openCharacter(page, u.chars[0]);
  await page.getByTestId("prompt-input").fill("a fourth");
  const res = await realGenerate(page);
  expect(res.status()).toBe(429);
  await expect(toast(page, "Too many generations in progress")).toContainText("3 generations queued or running");
  await ctx.close();
});

test("Make another like this on a partial ×4 copies the requested 4 (not the 3 made) and the cap then blocks it", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "capreuse");
  await seedUsage(u.userId, u.chars[0], [...today(11)]); // 44 today, + the partial (4, created now) = 48
  const partial = await seedGeneration(u.userId, u.chars[0], {
    numImages: 4, faceMethod: "prompt_only", seed: 77, errorCode: "GPU_OUT_OF_MEMORY", errorMessage: "Made 3 of 4 images. The GPU ran out of memory.",
    images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.31 }, { position: 2, arcface: 0.48 }], createdAt: new Date(),
  });
  const ctx = await themedContext(browser, baseURL!, u.state, "dark");
  expect((await me(await ctx.newPage())).usageToday.images).toBe(48);
  const page = await ctx.newPage();
  await openCharacter(page, u.chars[0], "dark");
  const c = page.locator(`[data-testid="generation-card"][data-generation-id="${partial.id}"]`);
  await expect(c).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("num-images-2").click();
  await page.getByTestId("prompt-input").fill("x");
  await expect(page.getByTestId("generate-button")).toBeEnabled();
  await c.getByRole("button", { name: "Make another like this" }).click();
  await page.getByTestId("advanced-toggle").click();
  await expect(page.getByTestId("method-prompt_only")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("num-images-4")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("generate-button")).toBeDisabled();
  await expect(page.getByTestId("composer")).toContainText("Only 2 images left today");
  await page.getByTestId("num-images-2").click();
  await expect(page.getByTestId("generate-button")).toBeEnabled();
  await ctx.close();
});

test("49 used: 1 image left is singular and 2 images are blocked (both themes keep the reason visible)", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const u = await user(browser, baseURL!, "cap49");
  await seedUsage(u.userId, u.chars[0], [...today(12), { numImages: 1, status: "succeeded" }]);
  for (const theme of THEMES) {
    const ctx = await themedContext(browser, baseURL!, u.state, theme);
    const page = await ctx.newPage();
    await openCharacter(page, u.chars[0], theme);
    await page.getByTestId("prompt-input").fill("x");
    await page.getByTestId("num-images-2").click();
    const reason = page.getByTestId("composer").getByText("Only 1 image left today", { exact: true });
    await expect(reason).toBeVisible();
    await expect(page.getByTestId("generate-button")).toBeDisabled();
    expect(await css(reason, "color")).not.toBe(await css(page.getByTestId("composer"), "background-color"));
    await page.getByTestId("num-images-1").click();
    await expect(page.getByTestId("generate-button")).toBeEnabled();
    await ctx.close();
  }
});
