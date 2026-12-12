import { expect, test, type Page } from "@playwright/test";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { signUp } from "./support/flow";
import { toggleThemeFromMenu } from "./support/shell";

// Page background (--bg) in each theme.
const LIGHT_BG = "rgb(242, 242, 238)";
const DARK_BG = "rgb(20, 20, 22)";

const html = (page: Page) => page.locator("html");
const bodyBg = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

const email = testEmail("theme-");

test.afterAll(async () => {
  await deleteTestUsers([email]);
});

test("light is the default, the toggle switches to dark, and the choice survives a reload", async ({ page }) => {
  // Records the theme as soon as the HTML is parsed, before React hydrates, to catch a flash.
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      (window as unknown as { __darkAtParse: boolean }).__darkAtParse = document.documentElement.classList.contains("dark");
    });
  });
  const darkAtParse = () => page.evaluate(() => (window as unknown as { __darkAtParse: boolean }).__darkAtParse);

  // A new visitor gets light, whatever the OS prefers.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expect(html(page)).not.toHaveClass(/\bdark\b/);
  expect(await bodyBg(page)).toBe(LIGHT_BG);

  const toggle = page.getByTestId("theme-toggle");
  await expect(toggle).toHaveAttribute("aria-label", "Switch to dark theme");
  await toggle.click();
  await expect(html(page)).toHaveClass(/\bdark\b/);
  await expect(toggle).toHaveAttribute("aria-label", "Switch to light theme");
  expect(await page.evaluate(() => localStorage.getItem("clipcart-theme"))).toBe("dark");
  expect(await bodyBg(page)).toBe(DARK_BG);

  // Persists across a reload, already dark when the HTML is parsed (no flash of light).
  await page.reload();
  expect(await darkAtParse()).toBe(true);
  await expect(html(page)).toHaveClass(/\bdark\b/);

  // The server renders the class from the cookie, so even the raw HTML is dark.
  const raw = await (await page.request.get("/sign-in")).text();
  expect(raw).toMatch(/<html[^>]*class="[^"]*\bdark\b/);

  // localStorage alone is enough too (cookie cleared).
  await page.context().clearCookies();
  await page.goto("/sign-in");
  expect(await darkAtParse()).toBe(true);
  await expect(page.getByTestId("theme-toggle")).toBeVisible();

  // And back to light from the sign-in page.
  await page.getByTestId("theme-toggle").click();
  await expect(html(page)).not.toHaveClass(/\bdark\b/);
  await page.reload();
  expect(await darkAtParse()).toBe(false);
  expect(await bodyBg(page)).toBe(LIGHT_BG);
});

test("the app's avatar menu switches the theme too", async ({ page }) => {
  await signUp(page, email);
  await expect(html(page)).not.toHaveClass(/\bdark\b/);
  await page.getByTestId("user-menu").click();
  await expect(page.getByTestId("user-menu-theme")).toHaveText("Switch to dark theme");
  await page.getByTestId("user-menu-theme").click();
  await expect(html(page)).toHaveClass(/\bdark\b/);
  await page.goto("/gallery");
  await expect(html(page)).toHaveClass(/\bdark\b/);
  await page.getByTestId("user-menu").click();
  await expect(page.getByTestId("user-menu-theme")).toHaveText("Switch to light theme");
  await page.keyboard.press("Escape");
  // Closed and focus back on the avatar before it is opened again.
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByTestId("user-menu")).toBeFocused();
  await toggleThemeFromMenu(page);
  await expect(html(page)).not.toHaveClass(/\bdark\b/);
});
