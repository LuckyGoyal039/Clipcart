/**
 * Hostile tester 3: every way in (landing header, hero, signed-in app sidebar and mobile bar) and the
 * public header on /leaderboard. Plan §6: "Add a 'Benchmarks' link in src/app/page.tsx and app-shell.tsx"
 * (shipped as "Leaderboard"); "It sits outside (app), so no login".
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { signUp } from "../../support/flow";
import { fmtAxe, focusVisible, seriousAxe } from "./h3-helpers";
import { rememberUser } from "./h3-seed";
import { RUN_ID } from "../../support/run-id";

const email = () => `e2e-h3-${RUN_ID}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.clipcart.local`;
const AUTH = path.join(__dirname, "test-results", "auth.json");

/** One test user for the whole file (sign-up is rate limited on the shared server); retried on 429. */
async function ensureUser(browser: Browser) {
  if (fs.existsSync(AUTH) && Date.now() - fs.statSync(AUTH).mtimeMs < 10 * 60_000) return;
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const e = email();
  rememberUser(e);
  for (let attempt = 0; ; attempt++) {
    try {
      await signUp(page, e);
      break;
    } catch (err) {
      const limited = await page.getByText("Too many requests").count();
      if (!limited || attempt >= 4) throw err;
      await page.waitForTimeout(20_000);
    }
  }
  await ctx.storageState({ path: AUTH });
  await ctx.close();
}

async function signedIn(browser: Browser, viewport: { width: number; height: number }): Promise<Page> {
  await ensureUser(browser);
  const ctx = await browser.newContext({ storageState: AUTH, viewport });
  await ctx.addCookies([{ name: "clipcart-theme", value: "light", url: process.env.E2E_BASE_URL ?? "http://localhost:3001" }]);
  return ctx.newPage();
}


test("landing header (desktop): the Leaderboard link opens /leaderboard and is marked current there", async ({ page }) => {
  await page.goto("/");
  const link = page.getByTestId("public-nav-leaderboard");
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByTestId("public-nav-leaderboard")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { level: 1, name: "Face-lock test results" })).toBeVisible();
});

test("landing hero link works on a phone (375px) and needs no login", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const hero = page.getByTestId("landing-how-link");
  await expect(hero).toBeVisible();
  await expect(hero).toHaveAccessibleName(/How it works/);
  await hero.click();
  await expect(page).toHaveURL(/\/how-it-works$/);
  await page.getByTestId("how-results-link").click();
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Face-lock test results");
});

test("landing hero link is reachable and activatable by keyboard with a visible focus ring", async ({ page }) => {
  await page.goto("/");
  const hero = page.getByTestId("landing-how-link");
  let found = false;
  for (let i = 0; i < 15 && !found; i++) {
    await page.keyboard.press("Tab");
    found = await hero.evaluate((e) => e === document.activeElement);
  }
  expect(found, "hero link reachable by Tab").toBe(true);
  expect((await focusVisible(page)).ok).toBe(true);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/how-it-works$/);
});

test("public header on /leaderboard: logo goes home, Open studio goes to the app (sign-in for guests), keyboard order is logo → nav → toggle → studio", async ({ page }) => {
  await page.goto("/leaderboard");
  const names: string[] = [];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Tab");
    names.push(await page.evaluate(() => (document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? "").trim()));
  }
  expect(names[0]).toBe("ClipCart home");
  expect(names[1]).toBe("Leaderboard");
  expect(names[2]).toMatch(/^Switch to (dark|light) theme$/);
  expect(names[3]).toContain("Open studio");
  await page.getByRole("link", { name: "ClipCart home" }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/leaderboard");
  await page.getByRole("link", { name: /Open studio/ }).click();
  await expect(page).toHaveURL(/\/(sign-in|sign-up|create)/);
});

test("breadcrumb: Home link goes to / and the current crumb is marked", async ({ page }) => {
  await page.goto("/leaderboard");
  const crumbs = page.getByRole("navigation", { name: /breadcrumb/i });
  await expect(crumbs).toBeVisible();
  await expect(crumbs.getByText("Test results")).toHaveAttribute("aria-current", "page");
  await crumbs.getByRole("link", { name: "Home" }).click();
  await expect(page).toHaveURL(/\/$/);
});

test("signed-in app sidebar (desktop) has a Leaderboard link; the page stays public and readable signed in", async ({ browser }) => {
  const page = await signedIn(browser, { width: 1440, height: 900 });
  await page.goto("/create");
  const link = page.getByTestId("nav-leaderboard");
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "/leaderboard");
  await link.click();
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByRole("heading", { level: 1, name: "Face-lock test results" })).toBeVisible();
});

// Below 640 px the mobile bar has no room for the secondary link next to the worker badge and Account
// (the landing page still has it), so only a 700 px mobile bar is checked.
for (const width of [700] as const) {
  test(`signed-in app mobile bar at ${width}px offers a visible Leaderboard link (§6 'Add a … link in app-shell.tsx')`, async ({ browser }) => {
    const page = await signedIn(browser, { width, height: 812 });
    await page.goto("/create");
    const link = page.locator('header a[href="/leaderboard"]');
    await expect(link, `Leaderboard link in the mobile bar at ${width}px`).toBeVisible();
    await expect(link).toHaveAccessibleName("Leaderboard");
    await link.click();
    await expect(page).toHaveURL(/\/leaderboard$/);
  });
}

test("app mobile bar at 414px: axe has no serious/critical violations in the bar (icon links have names)", async ({ browser }) => {
  const page = await signedIn(browser, { width: 414, height: 812 });
  await page.goto("/create");
  const v = await seriousAxe(page, { include: "header" });
  expect(v, fmtAxe(v)).toEqual([]);
});
