/**
 * Hostile tester 3: the empty state. Runs BEFORE our own seed. Skips when any published run exists
 * (a real run, or another tester's seed), because then the empty state cannot show.
 */
import { expect, test, type Page } from "@playwright/test";
import { collectErrors, fmtAxe, isDark, noHorizontalScroll, seriousAxe, setTheme } from "./h3-helpers";
import { publishedCount } from "./h3-seed";

test.beforeEach(async () => {
  test.skip((await publishedCount()) > 0, "a published run exists: the empty state cannot show");
});
/** Opens /leaderboard; skips (not fails) when a run got published between the check and the load. */
async function openEmpty(page: Page) {
  const res = await page.goto("/leaderboard");
  if ((await page.getByTestId("leaderboard").count()) > 0 || (await publishedCount()) > 0) {
    test.skip(true, "a run was published while the test ran: the empty state cannot show");
  }
  return res;
}

test("empty: 200 without login, h1, methodology visible, no method table (§6 Empty state, R10)", async ({ page }) => {
  const res = await openEmpty(page);
  expect(res?.status()).toBe(200);
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByRole("heading", { level: 1, name: "Face-lock test results" })).toBeVisible();
  await expect(page.getByTestId("leaderboard-empty")).toBeVisible();
  await expect(page.getByTestId("methodology")).toBeVisible();
  await expect(page.getByTestId("method-table")).toHaveCount(0);
  await expect(page.getByTestId("leaderboard-unavailable")).toHaveCount(0);
});

test("empty: wording says no run is published yet (§6 'Empty state: \"No published run yet\"', §1.4)", async ({ page }) => {
  await openEmpty(page);
  await expect(page.getByTestId("leaderboard-empty")).toContainText(/No published run yet/i);
});

for (const theme of ["light", "dark"] as const) {
  for (const width of [1440, 375] as const) {
    test(`empty: axe clean, no console errors, no sideways scroll (${theme}, ${width}px)`, async ({ page, context, baseURL }) => {
      await setTheme(context, baseURL!, theme);
      await page.setViewportSize({ width, height: 900 });
      const errors = collectErrors(page);
      await openEmpty(page);
      expect(await isDark(page)).toBe(theme === "dark");
      await expect(page.getByTestId("leaderboard-empty")).toBeVisible();
      const v = await seriousAxe(page);
      expect(v, fmtAxe(v)).toEqual([]);
      expect(await noHorizontalScroll(page)).toBe(true);
      expect(errors, errors.join("\n")).toEqual([]);
      // Footer is at the very bottom.
      const bottom = await page.getByRole("contentinfo").evaluate((e) => e.getBoundingClientRect().bottom + window.scrollY);
      expect(Math.abs((await page.evaluate(() => document.documentElement.scrollHeight)) - bottom)).toBeLessThanOrEqual(1);
    });
  }
}

test("empty: the API list agrees (no published runs) and the page has no run badges", async ({ page, request }) => {
  const body = await (await request.get("/api/v1/benchmarks/runs")).json();
  expect(body.data).toEqual([]);
  await openEmpty(page);
  await expect(page.getByTestId("run-mode")).toHaveCount(0);
  await expect(page.getByTestId("run-date")).toHaveCount(0);
});
