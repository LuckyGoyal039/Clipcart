/** The signed-in shell's avatar menu (components/app-shell.tsx): Profile, Theme, Sign out. */
import { expect, type Page } from "@playwright/test";

/** Opens the account menu: the sidebar's avatar from md, the top bar's avatar below it. */
export async function openUserMenu(page: Page) {
  const desktop = page.getByTestId("user-menu");
  const trigger = (await desktop.isVisible()) ? desktop : page.getByTestId("user-menu-mobile");
  await trigger.click();
  await expect(page.getByRole("menu")).toBeVisible();
}

/** Flips the theme from the account menu ("Switch to dark theme" / "Switch to light theme"). */
export async function toggleThemeFromMenu(page: Page) {
  await openUserMenu(page);
  await page.getByTestId("user-menu-theme").click();
  await expect(page.getByRole("menu")).toHaveCount(0);
}
