import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";

/** Saves a full-page screenshot when LB_SHOTS_DIR is set (review only; never asserted). */
export async function shot(page: Page, name: string) {
  const dir = process.env.LB_SHOTS_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  // Lazy images below the fold load once scrolled into view.
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 600) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 40));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

/** True when the page does not scroll sideways; otherwise the widest offenders, for the failure message. */
export const noHorizontalScroll = (page: Page) =>
  page.evaluate(() => {
    if (document.documentElement.scrollWidth <= window.innerWidth) return true;
    return Array.from(document.querySelectorAll<HTMLElement>("body *"))
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
      .slice(-5)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 80)} right=${Math.round(el.getBoundingClientRect().right)}`)
      .join(" | ");
  });

export const isDark = (page: Page) => page.evaluate(() => document.documentElement.classList.contains("dark"));
