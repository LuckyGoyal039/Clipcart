import { expect, test } from "@playwright/test";
import { SECRET_MARKERS, seeded, serveFixtureThumbs } from "../support/bench-seed";
import { isDark, noHorizontalScroll, shot } from "./shots";

test.beforeEach(async ({ page }) => {
  await serveFixtureThumbs(page);
});

test("the newest published run is the default view, without signing in", async ({ page }) => {
  const s = seeded();
  await page.goto("/leaderboard");
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByTestId("leaderboard")).toBeVisible();
  await expect(page.getByTestId("run-meta")).toContainText(s.names.published);
});

test("a published run renders every section correctly", async ({ page }) => {
  const s = seeded();
  await page.goto(`/leaderboard?run=${s.published}`);
  await expect(page.getByTestId("run-mode")).toHaveText("Quick · draft settings");
  await expect(page.getByTestId("headline")).toHaveText(
    "InstantID is ahead on identity pass rate: InstantID − Prompt only = +94 pts (95% interval +81 to +100).",
  );

  // Method table: ranked, values with intervals, the copy warning, the baseline tag.
  const table = page.getByRole("table", { name: "Method comparison" });
  const rows = table.locator("tbody tr[data-testid^=method-row-]");
  await expect(rows).toHaveCount(2);
  // Reference rows under the methods: a real photo's score and each method's floor.
  await expect(table.locator("tbody tr")).toHaveCount(5);
  await expect(table.getByTestId("ref-ceiling")).toContainText("Real photo (ceiling)");
  await expect(table.getByTestId("ref-ceiling")).toContainText("0.74");
  await expect(table.getByTestId("ref-floor-instantid")).toContainText("InstantID vs other people (floor)");
  await expect(table.getByTestId("ref-floor-prompt_only")).toContainText("0.08");
  await expect(rows.nth(0)).toContainText("InstantID");
  await expect(rows.nth(0)).toContainText("94%");
  await expect(rows.nth(0)).toContainText("81–100%");
  await expect(rows.nth(0)).toContainText("0.52");
  await expect(rows.nth(0)).toContainText("0.46–0.58");
  await expect(rows.nth(0).getByTestId("copies-badge-instantid")).toHaveText("copies pose");
  await expect(rows.nth(0)).toContainText("no-copy 89%");
  await expect(rows.nth(1)).toContainText("Prompt only");
  await expect(rows.nth(1)).toContainText("baseline");
  await expect(table.getByRole("columnheader", { name: /Identity pass/ })).toHaveAttribute("aria-sort", "descending");
  await expect(table.getByRole("img", { name: /^Identity pass rate 94%, 95% interval 81 to 100%$/ })).toBeVisible();
  await expect(page.getByTestId("notice-few-subjects")).toContainText("Only 4 subjects");
  await expect(page.getByTestId("notice-copies-instantid")).toBeVisible();

  // Paired differences.
  await expect(page.getByTestId("diff-identityPassRate")).toContainText("+94 pts");
  await expect(page.getByTestId("diff-clipMean")).toContainText("Prompt only ahead");

  // Per-category chart: 8 categories in the screen-reader table, a metric switch.
  const chart = page.getByRole("figure", { name: "Pass rate by prompt category" });
  await expect(chart.getByRole("rowheader")).toHaveCount(8);
  await page.getByRole("radio", { name: "ArcFace" }).click();
  await expect(page.getByRole("figure", { name: "ArcFace by prompt category" })).toContainText("τ 0.31");

  // Samples: thumbnails only, all load.
  const imgs = page.getByTestId("sample-img");
  await expect(imgs).toHaveCount(24);
  for (const img of await imgs.all()) {
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBeGreaterThan(0);
    expect(await img.getAttribute("src")).toMatch(/^\/bench\/e2e-lb-fixture\/[\w.-]+\.webp$/);
  }

  // Methodology and run details.
  await expect(page.getByTestId("method-threshold")).toContainText("0.31 [0.28–0.34]");
  await expect(page.getByTestId("method-threshold")).toContainText("32 identities, 3,968 impostor, 32 genuine scores");
  await expect(page.getByTestId("run-git-commit")).toHaveText("3f9c2a1");
  await expect(page.getByTestId("run-prompt-set")).toHaveText("v1");
  await expect(page.getByTestId("run-meta")).toContainText("Local GPU (RTX 4050 Laptop), not billed");
  await expect(page.getByTestId("run-date")).toHaveText(/^\d{1,2} [A-Z][a-z]{2} \d{4}$/);
});

test("the page never shows private subjects, storage links, unpublished or smoke data", async ({ page, request }) => {
  const s = seeded();
  for (const url of ["/leaderboard", `/leaderboard?run=${s.published}`, `/leaderboard?run=${s.publishedOlder}`]) {
    const html = await (await request.get(url)).text();
    for (const m of SECRET_MARKERS) expect(html, `${url} contains ${m}`).not.toContain(m);
    expect(html).not.toContain(s.names.unpublished);
    expect(html).not.toContain(s.names.smoke);
    expect(html).not.toContain(s.names.localVariant);
  }
  for (const id of [s.unpublished, s.smoke, s.localVariant, "00000000-0000-4000-8000-0000000000ff"]) {
    const res = await page.goto(`/leaderboard?run=${id}`);
    expect(res?.status(), id).toBe(404);
  }
  expect((await page.goto("/leaderboard?run=not-a-uuid"))?.status()).toBe(404);
  expect((await page.goto(`/leaderboard?run=${s.published}&run=${s.publishedOlder}`))?.status()).toBe(404);
});

test("light by default, dark through the toggle", async ({ page }) => {
  const s = seeded();
  await page.emulateMedia({ colorScheme: "dark" }); // the OS setting is ignored
  await page.goto(`/leaderboard?run=${s.published}`);
  expect(await isDark(page)).toBe(false);
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(242, 242, 238)");
  await shot(page, "run-light-desktop");
  await page.getByTestId("theme-toggle").click();
  expect(await isDark(page)).toBe(true);
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(20, 20, 22)");
  await expect(page.getByRole("table", { name: "Method comparison" })).toBeVisible();
  await shot(page, "run-dark-desktop");
});

for (const theme of ["light", "dark"] as const) {
  test(`on a phone (${theme}): cards instead of the wide table, no sideways scroll`, async ({ page, context, baseURL }) => {
    const s = seeded();
    await context.addCookies([{ name: "clipcart-theme", value: theme, url: baseURL! }]);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/leaderboard?run=${s.published}`);
    expect(await isDark(page)).toBe(theme === "dark");
    const cards = page.getByRole("list", { name: "Method comparison" });
    await expect(cards).toBeVisible();
    // 2 methods, then the reference cards (ceiling + one floor per method).
    await expect(cards.getByRole("listitem")).toHaveCount(5);
    await expect(cards.getByRole("listitem").nth(2)).toContainText("Real photo (ceiling)");
    await expect(cards.getByRole("listitem").first()).toContainText("Identity pass rate");
    await expect(page.getByRole("region", { name: "Method comparison" })).toBeHidden();
    expect(await noHorizontalScroll(page)).toBe(true);
    await shot(page, `run-${theme}-mobile`);
  });
}

test("reachable from the landing page and keyboard-sortable", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("landing-footer").getByRole("link", { name: "Face-lock test results" }).click();
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByTestId("public-nav-leaderboard")).toHaveAttribute("aria-current", "page");
  const header = page.getByRole("button", { name: /Pose copy/ });
  await header.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("columnheader", { name: /Pose copy/ })).toHaveAttribute("aria-sort", "ascending");
  await expect(page.locator("tbody tr").first()).toContainText("Prompt only");
});
