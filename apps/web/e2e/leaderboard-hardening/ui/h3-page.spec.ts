/**
 * Hostile tester 3: the /leaderboard run view at desktop width (1440). Plan refs are to
 * FINAL-PLAN.md (§6 page + components, §7 Playwright list, §3 metrics, R10 degrade).
 */
import { expect, test, type Page } from "@playwright/test";
import fixture from "../../../src/lib/leaderboard/fixture-run.json";
import { collectErrors, focusVisible, isDark, scrollThrough, setTheme } from "./h3-helpers";
import { h3, serveH3Thumbs } from "./h3-seed";

test.beforeEach(async ({ page }) => {
  await serveH3Thumbs(page);
});

const open = async (page: Page, id: string) => {
  const res = await page.goto(`/leaderboard?run=${id}`);
  expect(res?.status()).toBe(200);
  await expect(page.getByTestId("leaderboard")).toBeVisible();
};

const methodTable = (page: Page) => page.getByRole("table", { name: "Method comparison" });
const rowMethods = async (page: Page) =>
  // Method rows only: the reference rows (ceiling, floors) have no sort value and stay below.
  (await methodTable(page).locator("tbody tr[data-testid^=method-row-]").allInnerTexts()).map((t) => (t.includes("InstantID") ? "instantid" : "prompt_only"));

// ---------------------------------------------------------------- sorting, one test per header
const byMethod = Object.fromEntries(fixture.leaderboard.map((r) => [r.faceMethod, r])) as Record<string, (typeof fixture.leaderboard)[number]>;
type Col = { header: RegExp; first: "ascending" | "descending"; value: (m: string) => number | string };
const COLS: Col[] = [
  { header: /^Method$/, first: "ascending", value: (m) => (m === "instantid" ? "InstantID" : "Prompt only") },
  { header: /^Identity pass$/, first: "ascending" /* already the default (desc), so a press flips it */, value: (m) => byMethod[m].identityPassRate },
  { header: /^ArcFace$/, first: "descending", value: (m) => byMethod[m].arcfaceMean },
  { header: /^SFace$/, first: "descending", value: (m) => byMethod[m].sfaceMean },
  { header: /^Face found$/, first: "descending", value: (m) => byMethod[m].faceDetectRate },
  { header: /^CLIP$/, first: "descending", value: (m) => byMethod[m].clipMean },
  { header: /^Pose copy$/, first: "ascending", value: (m) => byMethod[m].poseCopyRate },
  { header: /^Diversity$/, first: "descending", value: (m) => byMethod[m].diversity },
  { header: /^s\/img$/, first: "ascending", value: (m) => byMethod[m].secondsPerImage },
  { header: /^\$\/img$/, first: "ascending", value: (m) => Number(byMethod[m].costPerImageUsd) },
  { header: /^n$/, first: "descending", value: (m) => byMethod[m].n },
];

const ordered = (vals: (number | string)[], dir: "ascending" | "descending") => {
  for (let i = 1; i < vals.length; i++) {
    const a = vals[i - 1];
    const b = vals[i];
    const c = typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b));
    if (dir === "ascending" ? c > 0 : c < 0) return false;
  }
  return true;
};

for (const col of COLS) {
  test(`sort by "${col.header.source}" with the keyboard (Enter, then Space flips)`, async ({ page }) => {
    // Plan §6 method-table (sortable table) + §7 "keyboard-sortable" (existing spec contract).
    await open(page, h3().main);
    const btn = methodTable(page).getByRole("button", { name: col.header });
    await btn.focus();
    expect((await focusVisible(page)).ok, "sort button shows a focus ring").toBe(true);
    await page.keyboard.press("Enter");
    const th = methodTable(page).getByRole("columnheader", { name: col.header });
    await expect(th).toHaveAttribute("aria-sort", col.first);
    // Exactly one header is sorted.
    const sorts = await methodTable(page).locator("thead th[aria-sort]").evaluateAll((els) => els.map((e) => e.getAttribute("aria-sort")));
    expect(sorts.filter((s) => s !== "none")).toHaveLength(1);
    expect(ordered((await rowMethods(page)).map(col.value), col.first), `rows ordered ${col.first}`).toBe(true);
    await page.keyboard.press("Space");
    const second = col.first === "ascending" ? "descending" : "ascending";
    await expect(th).toHaveAttribute("aria-sort", second);
    expect(ordered((await rowMethods(page)).map(col.value), second), `rows ordered ${second}`).toBe(true);
    // Focus stays on the header button after sorting (no focus loss on re-render).
    expect(await btn.evaluate((el) => el === document.activeElement)).toBe(true);
  });
}

// ---------------------------------------------------------------- table content
test("method table: each metric shows a value with its 95% interval as text (§6 method-table 'value [CI]')", async ({ page }) => {
  await open(page, h3().main);
  const ins = page.getByTestId("method-row-instantid");
  // pass, arcface, sface, detect, clip, pose: value and interval text.
  for (const t of ["94%", "81–100%", "0.52", "0.46–0.58", "0.41", "97%", "27.2", "47%"]) await expect(ins).toContainText(t);
  // Interval bars carry the numbers for screen readers.
  await expect(ins.getByRole("img", { name: "Identity pass rate 94%, 95% interval 81 to 100%" })).toHaveCount(1);
  await expect(ins.getByRole("img", { name: "ArcFace mean 0.52, 95% interval 0.46 to 0.58" })).toHaveCount(1);
  // Bars without a label must be hidden from AT (no unlabeled graphics).
  const unlabeled = await page.locator('[data-part="whisker"]').evaluateAll((els) =>
    els.filter((e) => {
      const host = e.parentElement!;
      return !(host.getAttribute("role") === "img" && host.getAttribute("aria-label")) && !host.closest('[aria-hidden="true"]');
    }).length,
  );
  expect(unlabeled).toBe(0);
});

test("method table: the ceiling reference row is shown as text in the Methods section (§6 'the reference rows (ceiling and floor)', §7 'plus the ceiling and floor rows')", async ({ page }) => {
  await open(page, h3().main);
  const methods = page.locator("section#methods");
  // Reference rows under the methods: the ceiling (0.74) and each method's floor, as readable text.
  await expect(methods.getByTestId("ref-ceiling")).toContainText(/ceiling/i);
  await expect(methods.getByTestId("ref-ceiling")).toContainText("0.74");
  await expect(methods.getByTestId("ref-floor-instantid")).toContainText(/floor/i);
  await expect(methods.getByTestId("ref-floor-instantid")).toContainText("0.08");
});

test("copies-reference badge and no-copy pass rate are visible with text, not colour only (§3.3, §6)", async ({ page }) => {
  await open(page, h3().main);
  const ins = page.getByTestId("method-row-instantid");
  await expect(ins.getByTestId("copies-badge-instantid")).toHaveText("copies pose");
  await expect(ins).toContainText("no-copy 89%");
  await expect(page.getByTestId("method-row-prompt_only")).toContainText("baseline");
  // Rank is announced as text.
  await expect(ins.locator(".sr-only", { hasText: "Rank 1" })).toHaveCount(1);
});

test("paired differences: every bar has a text equivalent and the value [CI] text (§3.5 headline, §6)", async ({ page }) => {
  await open(page, h3().main);
  const diffs = page.getByTestId("paired-diffs");
  for (const metric of ["identityPassRate", "identityPassRateNoCopy", "arcfaceMean", "clipMean"]) {
    const row = page.getByTestId(`diff-${metric}`);
    await expect(row).toBeVisible();
    await expect(row.getByRole("img")).toHaveAttribute("aria-label", /95% interval .+ to .+\)\.$/);
    await expect(row).toContainText(/\[.+\]/);
  }
  await expect(page.getByTestId("headline")).toContainText("95% interval +81 to +100");
  await expect(diffs).toBeVisible();
});

// ---------------------------------------------------------------- chart
test("category chart: metric switch by mouse and keyboard (arrow keys move the radio), title and data follow", async ({ page }) => {
  await open(page, h3().main);
  const group = page.getByRole("radiogroup", { name: "Category metric" });
  await expect(group.getByRole("radio", { name: "Pass rate" })).toHaveAttribute("aria-checked", "true");
  await group.getByRole("radio", { name: "Pass rate" }).focus();
  expect((await focusVisible(page)).ok).toBe(true);
  await page.keyboard.press("ArrowRight");
  await expect(group.getByRole("radio", { name: "ArcFace" })).toHaveAttribute("aria-checked", "true");
  await expect(group.getByRole("radio", { name: "ArcFace" })).toBeFocused();
  const fig = page.getByRole("figure", { name: "ArcFace by prompt category" });
  await expect(fig).toBeVisible();
  await expect(fig).toContainText("τ 0.31");
  await expect(fig).toContainText("The dashed line is the pass threshold τ.");
  await page.keyboard.press("ArrowRight");
  const clip = page.getByRole("figure", { name: "CLIP by prompt category" });
  await expect(clip).toBeVisible();
  await expect(clip).not.toContainText("τ 0.31");
  await group.getByRole("radio", { name: "Pass rate" }).click();
  await expect(page.getByRole("figure", { name: "Pass rate by prompt category" })).toBeVisible();
});

test("category chart: dots/whiskers are aria-hidden and a screen-reader table gives every value and interval (§6 category-chart, 'Methods are labelled, not only coloured')", async ({ page }) => {
  await open(page, h3().main);
  const fig = page.getByRole("figure", { name: "Pass rate by prompt category" });
  const table = fig.getByRole("table");
  await expect(table.getByRole("rowheader")).toHaveCount(8);
  const headers = await table.getByRole("columnheader").allInnerTexts();
  expect(headers).toEqual(["Category", "InstantID", "InstantID 95% interval", "Prompt only", "Prompt only 95% interval"]);
  // Every data cell is a number or an interval "x to y" (no NaN / undefined / null).
  const cells = await table.getByRole("cell").allInnerTexts();
  expect(cells.length).toBe(32);
  for (const c of cells) expect(c).toMatch(/^(\d+%|\d+% to \d+%|—)$/);
  // The drawn body is hidden from AT; the legend names methods in text.
  expect(await fig.locator("[data-group]").first().evaluate((e) => !!e.closest('[aria-hidden="true"]'))).toBe(true);
  await expect(fig.getByRole("list", { name: "Legend" })).toContainText("InstantID");
  await expect(fig.getByRole("list", { name: "Legend" })).toContainText("Prompt only");
  // The visible group labels match the SR table's row headers.
  const rowheads = await table.getByRole("rowheader").allInnerTexts();
  expect(rowheads).toEqual(["Close-up", "Upper body", "Full body", "Profile", "Expression", "Style", "Lighting", "Accessories"]);
});

test("category chart: switching to ArcFace updates the screen-reader table to 2-decimal values", async ({ page }) => {
  await open(page, h3().main);
  await page.getByRole("radio", { name: "ArcFace" }).click();
  const cells = await page.getByRole("figure", { name: "ArcFace by prompt category" }).getByRole("table").getByRole("cell").allInnerTexts();
  expect(cells.length).toBe(32);
  for (const c of cells) expect(c).toMatch(/^(-?\d\.\d\d|-?\d\.\d\d to -?\d\.\d\d|—)$/);
});

// ---------------------------------------------------------------- samples
test("samples: lazy, with descriptive alt text, committed /bench/<slug>/ thumbs that load (§6 sample-grid, R8)", async ({ page }) => {
  await open(page, h3().main);
  const imgs = page.getByTestId("sample-img");
  await expect(imgs).toHaveCount(24);
  for (const img of await imgs.all()) {
    expect(await img.getAttribute("loading")).toBe("lazy");
    const alt = (await img.getAttribute("alt")) ?? "";
    expect(alt.length, "alt text").toBeGreaterThan(20);
    expect(alt).toMatch(/subject S0\d/);
    if (!alt.startsWith("Reference")) expect(alt).toMatch(/seed \d+, (ArcFace \d\.\d\d, (pass|fail)|no face found)$/);
    expect(await img.getAttribute("src")).toMatch(/^\/bench\/e2e-lbh3-fixture\/[\w.-]+\.webp$/);
  }
  await scrollThrough(page);
  for (const img of await imgs.all()) {
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBeGreaterThan(0);
  }
});

test("samples: thumbnails below the fold are not fetched before scrolling (loading=lazy is effective)", async ({ page }) => {
  const fetched = new Set<string>();
  page.on("request", (r) => {
    if (r.url().includes("/bench/e2e-lbh3-fixture/")) fetched.add(r.url());
  });
  await page.setViewportSize({ width: 1440, height: 700 });
  await open(page, h3().main);
  await page.waitForLoadState("networkidle");
  expect(fetched.size, "no sample thumbs fetched while the grid is off screen").toBeLessThan(24);
});

test("samples: each frame reserves its square box before the image loads (no layout shift; §6 'width=256')", async ({ page }) => {
  await page.unroute("**/bench/e2e-lbh3-fixture/**");
  await page.route("**/bench/e2e-lbh3-fixture/**", () => {
    /* never answer: images stay unloaded */
  });
  await open(page, h3().main);
  const frames = page.getByTestId("sample-img");
  const sizes = await frames.evaluateAll((els) => els.map((e) => e.parentElement!.getBoundingClientRect()).map((r) => [Math.round(r.width), Math.round(r.height)]));
  for (const [w, h] of sizes) {
    expect(w).toBeGreaterThan(60);
    expect(Math.abs(w - h)).toBeLessThanOrEqual(1);
  }
});

test("samples: reference badge and score badges are readable on any image (≥ 4.5:1 over white or black)", async ({ page, context, baseURL }) => {
  for (const theme of ["light", "dark"] as const) {
    await setTheme(context, baseURL!, theme);
    await open(page, h3().main);
    const res = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sample-grid"] span')).filter((e) => /(reference|pass|fail|no face)$/.test(e.textContent?.trim() ?? "") &&getComputedStyle(e).backgroundColor !== "rgba(0, 0, 0, 0)");
      const cv = document.createElement("canvas");
      cv.width = cv.height = 1;
      const c2 = cv.getContext("2d", { willReadFrequently: true })!;
      const rgba = (s: string) => {
        c2.clearRect(0, 0, 1, 1);
        c2.fillStyle = s;
        c2.fillRect(0, 0, 1, 1);
        const d = c2.getImageData(0, 0, 1, 1).data;
        return [d[0], d[1], d[2], d[3] / 255];
      };
      const over = (t: number[], u: number[]) => [0, 1, 2].map((i) => t[i] * t[3] + u[i] * (1 - t[3]));
      const L = (c: number[]) => {
        const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
      };
      const ratio = (a: number[], b: number[]) => {
        const [x, y] = [L(a), L(b)].sort((p, q) => q - p);
        return (x + 0.05) / (y + 0.05);
      };
      return els.map((e) => {
        const fg = rgba(getComputedStyle(e).color);
        const bg = rgba(getComputedStyle(e).backgroundColor);
        const w = over(bg, [255, 255, 255]);
        const k = over(bg, [0, 0, 0]);
        return { text: e.textContent?.trim(), min: Math.min(ratio(over(fg, w), w), ratio(over(fg, k), k)) };
      });
    });
    expect(res.length, `${theme}: badges found`).toBeGreaterThan(10);
    for (const r of res) expect(r.min, `${theme}: "${r.text}" contrast`).toBeGreaterThanOrEqual(4.5);
  }
});

// ---------------------------------------------------------------- methodology, meta, theme, focus, console, footer
test("methodology shows τ with its CI, FAR and the identity/impostor counts (§6 methodology, §7)", async ({ page }) => {
  await open(page, h3().main);
  await expect(page.getByTestId("method-threshold")).toContainText("0.31 [0.28–0.34]");
  await expect(page.getByTestId("method-threshold")).toContainText("3,968");
  await expect(page.getByTestId("methodology")).toContainText(/bootstrap/i);
  await expect(page.getByTestId("run-meta")).toContainText(h3().names.main);
  await expect(page.getByTestId("run-meta")).toContainText("not billed");
});

test("one h1 and no skipped heading levels on the run view", async ({ page }) => {
  await open(page, h3().main);
  const levels = await page.evaluate(() => Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6")).filter((h) => (h as HTMLElement).offsetParent !== null).map((h) => Number(h.tagName[1])));
  expect(levels.filter((l) => l === 1)).toHaveLength(1);
  for (let i = 1; i < levels.length; i++) expect(levels[i] - levels[i - 1], `heading jump at #${i}`).toBeLessThanOrEqual(1);
});

test("light is the default (OS dark ignored); dark via the toggle persists across reload (§7)", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page, h3().main);
  expect(await isDark(page)).toBe(false);
  const toggle = page.getByTestId("theme-toggle");
  await expect(toggle).toHaveAccessibleName("Switch to dark theme");
  await toggle.focus();
  await page.keyboard.press("Enter");
  expect(await isDark(page)).toBe(true);
  await expect(toggle).toHaveAccessibleName("Switch to light theme");
  await page.reload();
  expect(await isDark(page)).toBe(true);
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(20, 20, 22)");
});

for (const theme of ["light", "dark"] as const) {
  test(`every Tab stop has a visible focus indicator (${theme})`, async ({ page, context, baseURL }) => {
    await setTheme(context, baseURL!, theme);
    await open(page, h3().main);
    const bad: string[] = [];
    let first = "";
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      const f = await focusVisible(page);
      if (i === 0) first = f.what;
      else if (f.what === first) break; // wrapped around
      if (f.what === "nothing focused") continue;
      if (!f.ok) bad.push(f.what);
      const color = await page.evaluate(() => getComputedStyle(document.activeElement!).outlineColor);
      if (/rgba\(\d+, \d+, \d+, 0\)|transparent/.test(color)) bad.push(`transparent outline: ${f.what}`);
    }
    expect(bad, bad.join("\n")).toEqual([]);
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`no console errors or page errors on the run view (${theme})`, async ({ page, context, baseURL }) => {
    await setTheme(context, baseURL!, theme);
    const errors = collectErrors(page);
    await open(page, h3().main);
    await scrollThrough(page);
    await page.getByRole("radio", { name: "CLIP" }).click();
    await methodTable(page).getByRole("button", { name: /^CLIP$/ }).click();
    await page.waitForLoadState("networkidle");
    expect(errors, errors.join("\n")).toEqual([]);
  });
}

test("footer: below the content, in a contentinfo landmark, with working Home / System design / Test results / Sign in links", async ({ page }) => {
  await open(page, h3().main);
  const footer = page.getByRole("contentinfo");
  await expect(footer).toHaveCount(1);
  const nav = footer.getByRole("navigation", { name: "Footer" });
  await expect(nav.getByRole("link")).toHaveText(["Home", "System design", "Test results", "Sign in"]);
  const main = await page.locator("main").boundingBox();
  const fb = await footer.boundingBox();
  expect(fb!.y).toBeGreaterThanOrEqual(main!.y + main!.height - 1);
  await nav.getByRole("link", { name: "Test results" }).click();
  await expect(page).toHaveURL(/\/leaderboard$/);
  await page.getByRole("contentinfo").getByRole("link", { name: "Home" }).click();
  await expect(page).toHaveURL(/\/$/);
});

test("footer sticks to the bottom on a tall screen (min-h-dvh layout, no gap under it)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 4000 });
  await open(page, h3().main);
  const bottom = await page.getByRole("contentinfo").evaluate((e) => e.getBoundingClientRect().bottom + window.scrollY);
  const docH = await page.evaluate(() => document.documentElement.scrollHeight);
  expect(Math.abs(docH - bottom)).toBeLessThanOrEqual(1);
});

test("default /leaderboard (whatever run is newest, possibly not ours): no sideways scroll at 375, axe clean, no console errors", async ({ page }, info) => {
  await page.route("**/bench/**", async (route) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#c9b8a6"/></svg>`;
    await route.fulfill({ status: 200, contentType: "image/svg+xml", body: svg });
  });
  await page.setViewportSize({ width: 375, height: 812 });
  const errors = collectErrors(page);
  const res = await page.goto("/leaderboard");
  expect(res?.status()).toBe(200);
  const shown = (await page.getByTestId("run-meta").count()) ? await page.getByTestId("run-meta").locator("dd").first().innerText() : "(empty state)";
  info.annotations.push({ type: "shown-run", description: shown.slice(0, 80) });
  await scrollThrough(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth), `run shown: ${shown.slice(0, 60)}`).toBeLessThanOrEqual(375);
  const { seriousAxe: axe, fmtAxe: fmt } = await import("./h3-helpers");
  const v = await axe(page);
  expect(v, fmt(v)).toEqual([]);
  expect(errors, errors.join("\n")).toEqual([]);
});
