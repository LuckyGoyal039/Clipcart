/**
 * Hostile tester 3: ?run= handling, warning states, small-n, failed samples and the DB-down wording.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { collectErrors, seriousAxe, fmtAxe } from "./h3-helpers";
import { h3, serveH3Thumbs } from "./h3-seed";

test.beforeEach(async ({ page }) => {
  await serveH3Thumbs(page);
});

// ---------------------------------------------------------------- ?run=
for (const [label, pick] of [
  ["an unpublished run", () => h3().unpub],
  ["an unpublished smoke run", () => h3().smoke],
  ["a random v4 uuid", () => "8b0e7c4e-2f1a-4c3d-9e5f-0a1b2c3d4e5f"],
] as const) {
  test(`?run=<${label}> gives 404 and leaks nothing (§6 'Unknown id: notFound()', §7)`, async ({ page }) => {
    const res = await page.goto(`/leaderboard?run=${pick()}`);
    expect(res?.status()).toBe(404);
    const html = await page.content();
    for (const m of ["H3-UNPUBLISHED-MARKER", "H3-SMOKE-MARKER", h3().names.unpub, h3().names.smoke]) expect(html).not.toContain(m);
    await expect(page.getByTestId("leaderboard")).toHaveCount(0);
    // The 404 page itself is usable: it has a heading and is not an empty document.
    await expect(page.getByRole("heading").first()).toBeVisible();
  });
}

for (const q of ["run=not-a-uuid", "run=", "run=%20", "run=7a2f72e9-3637-4f26-afce-e76505ed94c", "run=../../etc/passwd"]) {
  test(`malformed ?${q} gives 404 before any lookup (R7 'A bad uuid gets 404 before any DB call')`, async ({ page }) => {
    const res = await page.goto(`/leaderboard?${q}`);
    expect(res?.status()).toBe(404);
  });
}

test("?run= given twice gives 404 (no ambiguous run shown)", async ({ page }) => {
  const s = h3();
  const res = await page.goto(`/leaderboard?run=${s.main}&run=${s.few}`);
  expect(res?.status()).toBe(404);
});

test("valid ?run=<published uuid> renders that run, with unrelated query params ignored", async ({ page }) => {
  const s = h3();
  const res = await page.goto(`/leaderboard?utm_source=x&run=${s.main}&ref=y`);
  expect(res?.status()).toBe(200);
  await expect(page.getByTestId("run-meta")).toContainText(s.names.main);
});

// ---------------------------------------------------------------- threshold warning, provisional, ranking flip
test("thresholdWarning: the page shows the warning (§3.2 'the page then shows the warning')", async ({ page }) => {
  const res = await page.goto(`/leaderboard?run=${h3().warn}`);
  expect(res?.status()).toBe(200);
  const n = page.getByTestId("notice-threshold-lenient");
  await expect(n).toBeVisible();
  await expect(n).toContainText(/lenient/i);
  await expect(page.getByTestId("notice-provisional-threshold")).toBeVisible();
  // Warnings are not announced as a live region on load (they're static content) but have a title.
  await expect(n.getByText("The pass threshold may be lenient on generated images")).toBeVisible();
});

test("thresholdWarning: every pass rate is displayed with a 'τ may be lenient' note (§3.2 'every pass rate is displayed with a \"τ may be lenient on generated images\" note')", async ({ page }) => {
  await page.goto(`/leaderboard?run=${h3().warn}`);
  // Pass rates appear in the stat tiles and in the method table's Identity pass cells.
  for (const key of ["instantid", "prompt_only"]) {
    await expect(page.getByTestId(`stat-pass-${key}`), `stat tile ${key}`).toContainText(/lenient/i);
    const cell = page.getByTestId(`method-row-${key}`).locator("td").nth(1);
    await expect(cell, `table pass cell ${key}`).toContainText(/lenient/i);
  }
});

test("rankingFlipsWithoutCopies: the headline says the ranking flips (§3.3 'If the ranking flips between the two pass rates, the page says so in the headline')", async ({ page }) => {
  await page.goto(`/leaderboard?run=${h3().warn}`);
  await expect(page.getByTestId("notice-ranking-flips")).toBeVisible();
  await expect(page.getByTestId("headline")).toContainText(/flip|chang|without (pose )?cop/i);
});

test("a failed generation shows an announced placeholder, a no-face sample says 'no face' in alt and badge", async ({ page }) => {
  await page.goto(`/leaderboard?run=${h3().warn}`);
  const close = page.getByTestId("samples-closeup");
  await expect(close.getByRole("img", { name: "InstantID: no image (the generation failed)" })).toHaveCount(1);
  const profile = page.getByTestId("samples-profile");
  await expect(profile.getByRole("img", { name: /Prompt only output .* no face found$/ })).toHaveCount(1);
  await expect(profile).toContainText("no face");
});

test("warning run: long names and GPU strings wrap; no horizontal scroll at 375 px (§7)", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/leaderboard?run=${h3().warn}`);
  await expect(page.getByTestId("run-meta")).toContainText("very-long-unbreakable");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test("warning run: axe has no serious/critical violations", async ({ page }) => {
  await page.goto(`/leaderboard?run=${h3().warn}`);
  const v = await seriousAxe(page);
  expect(v, fmtAxe(v)).toEqual([]);
});

// ---------------------------------------------------------------- few subjects (< 3): no CIs anywhere
test("fewer than 3 subjects: no interval numbers anywhere, the small-n notice shows, no NaN/undefined (§1.4, §3.5)", async ({ page }) => {
  const errors = collectErrors(page);
  const res = await page.goto(`/leaderboard?run=${h3().few}`);
  expect(res?.status()).toBe(200);
  await expect(page.getByTestId("notice-too-few-subjects")).toContainText("Only 2 subjects");
  const table = page.getByRole("table", { name: "Method comparison" });
  // No "a–b" interval text in the table and no "x to y" in any accessible label.
  await expect(table).not.toContainText(/\d+–\d+%|\d\.\d\d–\d\.\d\d/);
  const labels = await page.locator('[role="img"][aria-label]').evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")!));
  for (const l of labels) expect(l).not.toMatch(/interval -?[+−]?\d[\d.]*%? to/);
  const srCells = await page.getByRole("figure", { name: /by prompt category/ }).getByRole("table").getByRole("cell").allInnerTexts();
  for (const c of srCells) expect(c).not.toMatch(/ to /);
  const body = await page.locator("body").innerText();
  expect(body).not.toMatch(/\bNaN\b|\bundefined\b|\bnull\b|Infinity/);
  expect(errors).toEqual([]);
});

test("fewer than 3 subjects: the headline does not claim an interval that is not shown (§1.4 'never shows CIs from fewer than 3 subjects')", async ({ page }) => {
  await page.goto(`/leaderboard?run=${h3().few}`);
  const headline = page.getByTestId("headline");
  await expect(headline).toBeVisible();
  await expect(headline, "headline must not describe a (hidden) interval").not.toContainText(/interval/i);
});

// ---------------------------------------------------------------- DB down (R10)
test("DB-down wording: the page degrades to 'Results unavailable' and keeps the methodology (R10)", async () => {
  // The shared server cannot be taken down from a test; check the branch the page renders on a DB error.
  const src = fs.readFileSync(path.resolve(__dirname, "../../../src/app/leaderboard/page.tsx"), "utf8");
  expect(src).toMatch(/title="Results unavailable"/);
  expect(src).toMatch(/catch \(e\)[\s\S]{0,300}kind: "unavailable"/);
  // In the non-run branch the methodology section is rendered for both empty and unavailable.
  expect(src).toMatch(/state\.kind !== "run"[\s\S]{0,600}<Methodology run=\{null\} \/>/);
  expect(src).toMatch(/await connection\(\)/);
});
