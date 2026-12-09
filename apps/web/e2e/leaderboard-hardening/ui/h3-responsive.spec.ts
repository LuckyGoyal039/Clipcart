/**
 * Hostile tester 3: viewports (1440 / 900 / 375 and the md boundary) × themes; axe; cards vs table.
 */
import { expect, test } from "@playwright/test";
import { fmtAxe, isDark, noHorizontalScroll, scrollThrough, seriousAxe, setTheme } from "./h3-helpers";
import { h3, serveH3Thumbs } from "./h3-seed";

test.beforeEach(async ({ page }) => {
  await serveH3Thumbs(page);
});

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "tablet", width: 900, height: 1100 },
  { name: "mobile", width: 375, height: 812 },
] as const;

for (const theme of ["light", "dark"] as const) {
  for (const vp of VIEWPORTS) {
    test(`axe: no serious/critical violations, ${vp.name} ${vp.width}px, ${theme}`, async ({ page, context, baseURL }) => {
      await setTheme(context, baseURL!, theme);
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`/leaderboard?run=${h3().main}`);
      expect(await isDark(page)).toBe(theme === "dark");
      await scrollThrough(page);
      const v = await seriousAxe(page);
      expect(v, fmtAxe(v)).toEqual([]);
      // Also after switching the chart metric (a different DOM).
      await page.getByRole("radio", { name: "ArcFace" }).click();
      const v2 = await seriousAxe(page, { include: '[data-testid="category-chart"]' });
      expect(v2, fmtAxe(v2)).toEqual([]);
    });
  }
}

for (const theme of ["light", "dark"] as const) {
  for (const run of ["main", "few"] as const) {
    test(`phone 375px (${theme}, ${run} run): no horizontal scroll, cards instead of the table (§7)`, async ({ page, context, baseURL }) => {
      await setTheme(context, baseURL!, theme);
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto(`/leaderboard?run=${h3()[run]}`);
      await scrollThrough(page);
      expect(await noHorizontalScroll(page)).toBe(true);
      const cards = page.getByRole("list", { name: "Method comparison" });
      await expect(cards).toBeVisible();
      // 2 methods, then 3 reference cards (the ceiling and each method's floor).
      await expect(cards.getByRole("listitem")).toHaveCount(5);
      await expect(cards.getByRole("listitem").nth(2)).toContainText("Real photo (ceiling)");
      await expect(page.getByRole("region", { name: "Method comparison" })).toBeHidden();
      // Cards keep every metric, including the ones the table hides below lg.
      const first = cards.getByRole("listitem").first();
      for (const l of ["Identity pass rate", "ArcFace mean", "SFace mean", "Face-detect rate", "CLIP score", "Pose-copy rate", "Diversity", "Seconds per image", "Dollars per image", "Images (n)"]) {
        await expect(first.getByText(l, { exact: true })).toBeVisible();
      }
      // Cards are ordered by the default sort (pass rate desc).
      await expect(first).toContainText("InstantID");
    });
  }
}

test("md boundary: 767px shows cards, 768px shows the table", async ({ page }) => {
  await page.setViewportSize({ width: 767, height: 900 });
  await page.goto(`/leaderboard?run=${h3().main}`);
  await expect(page.getByRole("list", { name: "Method comparison" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Method comparison" })).toBeHidden();
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(page.getByRole("region", { name: "Method comparison" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Method comparison" })).toBeHidden();
  expect(await noHorizontalScroll(page)).toBe(true);
});

test("tablet 900px: table shown, lg-only columns hidden, md columns shown, page does not scroll sideways", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 1100 });
  await page.goto(`/leaderboard?run=${h3().main}`);
  const table = page.getByRole("table", { name: "Method comparison" });
  await expect(table).toBeVisible();
  for (const h of ["Method", "Identity pass", "ArcFace", "CLIP", "Pose copy", "s/img", "n"]) await expect(table.getByRole("columnheader", { name: h, exact: true })).toBeVisible();
  for (const h of ["SFace", "Face found", "Diversity", "$/img"]) await expect(table.getByRole("columnheader", { name: h, exact: true })).toBeHidden();
  expect(await noHorizontalScroll(page)).toBe(true);
  // If the table region itself scrolls sideways, it must be keyboard-focusable (it is a tabindex=0 region).
  const region = page.getByRole("region", { name: "Method comparison" });
  await expect(region).toHaveAttribute("tabindex", "0");
});

test("desktop 1440px: all 11 columns visible and the table fits without its own scrollbar", async ({ page }) => {
  await page.goto(`/leaderboard?run=${h3().main}`);
  const table = page.getByRole("table", { name: "Method comparison" });
  await expect(table.locator("thead th:visible")).toHaveCount(11);
  const region = page.getByRole("region", { name: "Method comparison" });
  const [sw, cw] = await region.evaluate((e) => [e.scrollWidth, e.clientWidth]);
  expect(sw).toBeLessThanOrEqual(cw + 1);
});

test("phone 375px: chart metric switch is fully on screen and operable; axis labels do not overflow the card", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/leaderboard?run=${h3().main}`);
  const group = page.getByRole("radiogroup", { name: "Category metric" });
  await group.scrollIntoViewIfNeeded();
  const box = await group.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(375);
  await group.getByRole("radio", { name: "CLIP" }).click();
  await expect(page.getByRole("figure", { name: "CLIP by prompt category" })).toBeVisible();
  const card = await page.getByTestId("category-chart").boundingBox();
  const overflow = await page.getByTestId("category-chart").evaluate((fig) => {
    const r = fig.getBoundingClientRect();
    return Array.from(fig.querySelectorAll<HTMLElement>("span"))
      .filter((s) => s.offsetParent !== null && !s.closest(".sr-only"))
      .filter((s) => s.getBoundingClientRect().right > r.right + 1 || s.getBoundingClientRect().left < r.left - 1)
      .map((s) => s.textContent);
  });
  expect(card!.width).toBeLessThanOrEqual(375);
  expect(overflow, `spans overflow the chart card: ${overflow.join(", ")}`).toEqual([]);
});

test("phone 375px: the sample grid keeps 3 columns of square thumbs inside the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/leaderboard?run=${h3().main}`);
  const row = page.getByTestId("samples-closeup");
  await row.scrollIntoViewIfNeeded();
  const boxes = await row.getByTestId("sample-img").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ l: r.left, r: r.right, w: r.width, h: r.height, t: r.top })));
  expect(boxes).toHaveLength(3);
  expect(new Set(boxes.map((b) => Math.round(b.t))).size).toBe(1);
  for (const b of boxes) {
    expect(b.l).toBeGreaterThanOrEqual(0);
    expect(b.r).toBeLessThanOrEqual(375);
    expect(b.w).toBeGreaterThan(80);
  }
});
