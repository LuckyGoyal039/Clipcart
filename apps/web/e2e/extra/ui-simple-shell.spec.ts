/**
 * The simpler signed-in app: sidebar (Home, Create, Characters, Gallery, How it works), the avatar menu (Profile,
 * Theme, Sign out), /profile (was /account: name, profile photo from your own character photos, Danger zone) and
 * /home (three make cards, "Coming soon" use cases from lib/ui-config/home.ts, your characters, recent work).
 */
import { expect, test } from "@playwright/test";
import { avatarPath } from "../../src/lib/avatar";
import { HOME_ACTIONS, MAKE_LINKS, USE_CASES } from "../../src/lib/ui-config/home";
import { deleteTestUsers } from "../support/cleanup";
import { seedGeneration } from "../support/seed";
import { PAGE_LOAD, newUser } from "./ui-support";

type User = Awaited<ReturnType<typeof newUser>>;
let fresh: User; // no characters, nothing made
let maker: User; // one character with an accepted photo and one finished image
let genId: string;
const extra: string[] = [];

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  fresh = await newUser(browser, baseURL!, "shell0", []);
  maker = await newUser(browser, baseURL!, "shell1", ["Avatar Ana"]);
  genId = (await seedGeneration(maker.userId, maker.chars[0], { status: "succeeded", prompt: "home recent tile", images: [{ position: 0, arcface: 0.6 }] })).id;
});

test.afterAll(async () => {
  await deleteTestUsers([fresh?.email, maker?.email, ...extra].filter(Boolean) as string[]);
});

test("sign-in lands on /home, and a signed-in visit to /sign-in goes there too", async ({ browser, baseURL }) => {
  // newUser signed up through the UI and waited for /home (support/flow.ts).
  const ctx = await browser.newContext({ baseURL, storageState: fresh.state });
  const page = await ctx.newPage();
  await page.goto("/sign-in");
  await page.waitForURL("**/home", { timeout: PAGE_LOAD });
  await ctx.close();
});

test("sidebar: Home, Create, Characters, Gallery, then How it works; no Account, no Leaderboard, no GPU badge", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: fresh.state });
  const page = await ctx.newPage();
  await page.goto("/home");
  const nav = page.getByRole("navigation", { name: "Main" }).first();
  await expect(nav.getByRole("link")).toHaveText(["Home", "Create", "Characters", "Gallery", "How it works"], { timeout: PAGE_LOAD });
  await expect(nav.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("nav-how-it-works")).toHaveAttribute("href", "/how-it-works");
  await expect(page.getByRole("link", { name: "Account" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Leaderboard" })).toHaveCount(0);
  await expect(page.getByTestId("worker-status")).toHaveCount(0);
  await expect(page.getByTestId("theme-toggle")).toHaveCount(0);
  await nav.getByRole("link", { name: "Characters" }).click();
  await page.waitForURL("**/characters");
  await expect(nav.getByRole("link", { name: "Characters" })).toHaveAttribute("aria-current", "page");
  await ctx.close();
});

test("phone (390 px): the drawer has the same links, the top bar has the avatar menu, nothing scrolls sideways", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: fresh.state, viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto("/home");
  await expect(page.getByTestId("user-menu-mobile")).toBeVisible({ timeout: PAGE_LOAD });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.getByRole("button", { name: "Open menu" }).click();
  const drawer = page.getByRole("dialog", { name: "Menu" });
  await expect(drawer.getByRole("link")).toHaveText(["Home", "Create", "Characters", "Gallery", "How it works"]);
  await page.keyboard.press("Escape");
  await page.getByTestId("user-menu-mobile").click();
  await page.getByTestId("user-menu-profile").click();
  await page.waitForURL("**/profile");
  await ctx.close();
});

test("avatar menu: Profile, the theme switch (both ways) and the user's name", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: fresh.state });
  const page = await ctx.newPage();
  await page.goto("/home");
  await expect(page.getByTestId("user-name")).toHaveText("E2E Tester", { timeout: PAGE_LOAD });
  const html = page.locator("html");
  await expect(html).not.toHaveClass(/\bdark\b/);
  await page.getByTestId("user-menu").click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["Profile", "Switch to dark theme", "Sign out"]);
  await page.getByTestId("user-menu-theme").click();
  await expect(html).toHaveClass(/\bdark\b/);
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId("user-menu")).toBeFocused();
  await page.reload();
  await expect(html).toHaveClass(/\bdark\b/);
  await page.getByTestId("user-menu").click();
  await expect(page.getByTestId("user-menu-theme")).toHaveText("Switch to light theme");
  await page.getByTestId("user-menu-theme").click();
  await expect(html).not.toHaveClass(/\bdark\b/);
  await page.getByTestId("user-menu").click();
  await page.getByTestId("user-menu-profile").click();
  await page.waitForURL("**/profile");
  await expect(page.getByRole("heading", { name: "Profile", level: 1 })).toBeVisible();
  await ctx.close();
});

test("avatar menu: Sign out ends the session", async ({ browser, baseURL }) => {
  const u = await newUser(browser, baseURL!, "shellout", []);
  extra.push(u.email);
  const ctx = await browser.newContext({ baseURL, storageState: u.state });
  const page = await ctx.newPage();
  await page.goto("/home");
  await page.getByTestId("user-menu").click();
  await page.getByTestId("user-menu-sign-out").click();
  await page.waitForURL((url) => new URL(url).pathname === "/", { timeout: PAGE_LOAD });
  await page.goto("/home");
  await page.waitForURL("**/sign-in", { timeout: PAGE_LOAD });
  await ctx.close();
});

test("/account redirects to /profile (query kept); the page has the name, email, Danger zone", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: fresh.state });
  const page = await ctx.newPage();
  await page.goto("/account?x=1");
  await expect(page).toHaveURL(/\/profile\?x=1$/);
  await page.goto("/account");
  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.getByRole("heading", { name: "Profile", level: 1 })).toBeVisible();
  await expect(page).toHaveTitle(/Profile/);
  await expect(page.getByTestId("account-email")).toHaveText(fresh.email);
  await expect(page.getByTestId("profile-name-input")).toHaveValue("E2E Tester");
  await expect(page.getByTestId("danger-zone")).toContainText("Danger zone");
  // No character photos yet: the picker says so and links to a new character.
  await expect(page.getByTestId("avatar-empty")).toBeVisible();
  await expect(page.getByTestId("avatar-choice")).toHaveCount(0);
  await ctx.close();
});

test("edit the name: saved, shown in the sidebar, kept after a reload; empty or unchanged cannot be saved", async ({ browser, baseURL }) => {
  const u = await newUser(browser, baseURL!, "shellname", []);
  extra.push(u.email);
  const ctx = await browser.newContext({ baseURL, storageState: u.state });
  const page = await ctx.newPage();
  await page.goto("/profile");
  const input = page.getByTestId("profile-name-input");
  const save = page.getByTestId("profile-name-save");
  await expect(input).toHaveValue("E2E Tester", { timeout: PAGE_LOAD });
  await expect(save).toBeDisabled();
  await input.fill("   ");
  await expect(save).toBeDisabled();
  await input.fill("Renamed Person");
  await expect(save).toBeEnabled();
  const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/auth/update-user")), save.click()]);
  expect(res.status()).toBe(200);
  await expect(page.getByTestId("user-name")).toHaveText("Renamed Person", { timeout: PAGE_LOAD });
  await page.reload();
  await expect(page.getByTestId("profile-name-input")).toHaveValue("Renamed Person");
  await expect(page.getByTestId("user-name")).toHaveText("Renamed Person");
  await page.goto("/home");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Hi, Renamed");
  await ctx.close();
});

test("pick a character photo as the profile photo: stored as the fixed avatar path, shown in the sidebar, owner only", async ({ browser, baseURL, playwright }) => {
  const ctx = await browser.newContext({ baseURL, storageState: maker.state });
  const page = await ctx.newPage();
  await page.goto("/profile");
  const choice = page.getByTestId("avatar-choice");
  await expect(choice).toHaveCount(1, { timeout: PAGE_LOAD });
  await expect(choice).toHaveAttribute("aria-pressed", "false");
  const photoId = (await choice.getAttribute("data-photo-id"))!;
  const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/auth/update-user")), choice.click()]);
  expect(res.status()).toBe(200);
  await page.reload();
  await expect(page.getByTestId("avatar-choice")).toHaveAttribute("aria-pressed", "true", { timeout: PAGE_LOAD });
  await expect(page.locator('[data-testid="user-menu"] img')).toHaveAttribute("src", avatarPath(photoId));
  await expect(page.locator('[data-testid="profile-avatar"] img')).toHaveAttribute("src", avatarPath(photoId));
  // The image really loads (302 to the bucket), so the initials fallback is not shown.
  await expect.poll(() => page.locator('[data-testid="user-menu"] img').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);

  // The route: the owner gets a redirect; nobody else gets the photo.
  const own = await page.request.get(avatarPath(photoId), { maxRedirects: 0 });
  expect(own.status()).toBe(302);
  expect(own.headers().location).toBeTruthy();
  const anon = await playwright.request.newContext({ baseURL });
  expect((await anon.get(avatarPath(photoId), { maxRedirects: 0 })).status()).toBe(401);
  await anon.dispose();
  const other = await browser.newContext({ baseURL, storageState: fresh.state });
  expect((await other.request.get(avatarPath(photoId), { maxRedirects: 0 })).status()).toBe(404);
  await other.close();

  // Only that fixed path (or an https link) is accepted as an image.
  for (const image of ["/etc/passwd", "/api/v1/photos/not-a-uuid/avatar", "http://plain.example/x.png"]) {
    const res = await page.request.post("/api/auth/update-user", { data: { image }, headers: { Origin: new URL(baseURL!).origin } });
    expect(res.status(), image).toBe(400);
  }

  // Back to initials.
  await page.getByTestId("avatar-clear").click();
  await expect(page.getByTestId("avatar-clear")).toHaveCount(0, { timeout: PAGE_LOAD });
  await page.reload();
  await expect(page.locator('[data-testid="user-menu"] img')).toHaveCount(0);
  await ctx.close();
});

test("home, brand-new user: greeting, the make cards, use cases 'Coming soon', empty characters and recent", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: fresh.state });
  const page = await ctx.newPage();
  await page.goto("/home");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Hi, E2E", { timeout: PAGE_LOAD });
  await expect(page).toHaveTitle(/Home/);
  // CI runs with TALKING_ENABLED=true, so all three make cards show.
  for (const a of HOME_ACTIONS) {
    const card = page.getByTestId(a.testId);
    await expect(card).toHaveAttribute("href", MAKE_LINKS[a.id]);
    await expect(card).toContainText(a.title);
  }
  const uses = page.getByTestId("home-use-cases");
  for (const u of USE_CASES) {
    const card = page.getByTestId(u.testId);
    await expect(card).toContainText(u.title);
    await expect(card).toHaveAttribute("data-ready", String(u.ready));
    if (!u.ready) {
      await expect(card).toContainText("Coming soon");
      await expect(card).toHaveAttribute("aria-disabled", "true");
    }
  }
  await expect(uses.getByRole("link")).toHaveCount(USE_CASES.filter((u) => u.ready).length);
  await expect(page.getByTestId("home-characters-empty")).toBeVisible();
  await expect(page.getByTestId("home-characters-empty").getByRole("link", { name: "Create a character" })).toHaveAttribute("href", "/characters/new");
  await expect(page.getByTestId("home-recent-empty")).toBeVisible();
  await expect(page.getByTestId("home-recent-empty").getByRole("link", { name: "Make an image" })).toHaveAttribute("href", MAKE_LINKS.image);
  await page.getByTestId("home-action-image").click();
  await page.waitForURL("**/create");
  await ctx.close();
});

test("home with work: the character strip and the recent grid link to the right pages", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: maker.state });
  const page = await ctx.newPage();
  await page.goto("/home");
  const chars = page.getByTestId("home-character");
  await expect(chars).toHaveCount(1, { timeout: PAGE_LOAD });
  await expect(chars).toContainText("Avatar Ana");
  await expect(chars).toHaveAttribute("href", `/characters/${maker.chars[0]}`);
  const grid = page.getByTestId("home-recent-grid");
  await expect(grid.locator(`a[href="/generations/${genId}"]`)).toBeVisible();
  await expect(page.getByTestId("home-recent-empty")).toHaveCount(0);
  await grid.locator(`a[href="/generations/${genId}"]`).click();
  await page.waitForURL(`**/generations/${genId}`);
  await ctx.close();
});
