/**
 * (Adopted from the E2 redesign's hostile test round.) Regressions for what the testers found:
 * failed loads show an error with Try again (never a false empty state), long unbroken text never
 * scrolls the page sideways, image links are named by their visible score, the sticky rail fits the
 * viewport, focus clears the mobile top bar, a non-JSON error body still shows HTTP_<status>, the
 * detail page has one h1, the Ctrl+Enter hint shows in the desktop studio, and the sidebar column
 * runs the full height of a long page. Everything is seeded in the DB; no job is queued.
 */
import { expect, test, type Page } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { seedGeneration } from "../support/seed";
import { PAGE_LOAD, YESTERDAY, card, newUser, themedContext } from "./ui-support";

test.describe.configure({ mode: "serial" });

const LONG = "x".repeat(1000);
const LONG_NAME = "N".repeat(60);
let U: Awaited<ReturnType<typeof newUser>>;
let multiId = "";
let longId = "";

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  U = await newUser(browser, baseURL!, "fixes", ["Fixes Ada", LONG_NAME]);
  const [a, long] = U.chars;
  // A long feed for the sticky-rail check (older first, so the multi-image card is on top).
  for (let i = 0; i < 6; i++) await seedGeneration(U.userId, a, { seed: 100 + i, images: [{ position: 0, arcface: 0.5 }], createdAt: YESTERDAY() });
  multiId = (await seedGeneration(U.userId, a, { numImages: 2, images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.41 }] })).id;
  longId = (await seedGeneration(U.userId, long, { prompt: LONG, images: [{ position: 0, arcface: 0.55 }] })).id;
});

test.afterAll(async () => {
  if (U) await deleteTestUsers([U.email]);
});

const problem = (status: number) => ({
  status,
  contentType: "application/problem+json",
  body: JSON.stringify({ type: "about:blank", title: "Server error", status, code: "INTERNAL", detail: "Seeded failure", requestId: "req_fixes" }),
});
const hScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test("a failed feed, photo list or character list shows the error and Try again, not an empty state", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  let failFeed = true;
  await page.route(
    (u) => u.pathname === "/api/v1/generations",
    (r) => (failFeed && r.request().method() === "GET" ? r.fulfill(problem(500)) : r.fallback()),
  );
  await page.route(
    (u) => /\/api\/v1\/characters\/[^/]+\/photos$/.test(u.pathname),
    (r) => (r.request().method() === "GET" ? r.fulfill(problem(500)) : r.fallback()),
  );
  await page.goto(`/characters/${U.chars[0]}`);
  const feed = page.getByTestId("generation-feed");
  await expect(feed.getByRole("alert")).toContainText("INTERNAL · req_fixes", { timeout: PAGE_LOAD });
  await expect(feed).not.toContainText("Nothing generated yet");
  // The photo panel says so too, and its dropzone is off while the list is unknown.
  await expect(page.getByText("Seeded failure")).toHaveCount(2);
  await expect(page.getByText(/^–\/20$/)).toBeVisible();

  failFeed = false;
  await feed.getByRole("button", { name: "Try again" }).click();
  await expect(card(page, multiId)).toBeVisible({ timeout: PAGE_LOAD });
  await expect(feed.getByRole("alert")).toHaveCount(0);

  await page.route(
    (u) => u.pathname === "/api/v1/characters" && u.searchParams.get("limit") === "50",
    (r) => r.fulfill(problem(500)),
  );
  await page.goto("/create");
  await expect(page.getByRole("alert").filter({ hasText: "INTERNAL · req_fixes" })).toBeVisible({ timeout: PAGE_LOAD });
  await expect(page.getByText("Create a character first")).toHaveCount(0);
  await ctx.close();
});

test("a non-JSON error body (a proxy's HTML 502) shows HTTP_502, not a JSON SyntaxError", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await page.route(
    (u) => u.pathname === "/api/v1/generations",
    (r) =>
      r.fulfill({ status: 502, contentType: "text/html", headers: { "x-request-id": "req_proxy" }, body: "<html><body>Bad gateway</body></html>" }),
  );
  await page.goto("/gallery");
  // (Next's route announcer is an empty role=alert too: pick ours by its text.)
  const alert = page.getByRole("alert").filter({ hasText: "HTTP_502 · req_proxy" });
  await expect(alert).toBeVisible({ timeout: PAGE_LOAD });
  await expect(alert).not.toContainText("JSON");
  await ctx.close();
});

for (const vp of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`long unbroken prompt and name never scroll the page sideways (${vp.width}px)`, async ({ browser, baseURL }) => {
    const ctx = await themedContext(browser, baseURL!, U.state, "light");
    const page = await ctx.newPage();
    await page.setViewportSize(vp);
    await page.goto(`/generations/${longId}`);
    await expect(page.getByTestId("generated-image")).toBeVisible({ timeout: PAGE_LOAD });
    expect(await hScroll(page)).toBeLessThanOrEqual(0);
    // One h1 for the page.
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Generation: xxxx");

    await page.goto(`/characters/${U.chars[1]}`);
    const c = card(page, longId);
    await expect(c).toBeVisible({ timeout: PAGE_LOAD });
    expect(await hScroll(page)).toBeLessThanOrEqual(0);
    // The card prompt wraps and clamps to 3 lines instead of running off on one.
    const prompt = c.locator("p[title]").first();
    const lines = await prompt.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
    expect(lines).toBe(3);
    await ctx.close();
  });
}

test("image links and detail thumbnails are named by their visible score (WCAG 2.5.3)", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await page.goto(`/characters/${U.chars[0]}`);
  const links = card(page, multiId).getByTestId("result-image");
  await expect(links).toHaveCount(2, { timeout: PAGE_LOAD });
  await expect(links.nth(0)).toHaveAccessibleName(/^Image 1, full size, .*0\.62/);
  await expect(links.nth(1)).toHaveAccessibleName(/^Image 2, full size, .*0\.41/);

  await page.goto(`/generations/${multiId}`);
  const thumbs = page.getByTestId("detail-thumb");
  await expect(thumbs).toHaveCount(2, { timeout: PAGE_LOAD });
  await expect(thumbs.nth(1)).toHaveAccessibleName("Image 2 0.41");
  await ctx.close();
});

test("/create at 1280x800: the stuck rail fits the viewport, so Generate stays reachable with Advanced open", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/create?character=${U.chars[0]}`);
  await expect(card(page, multiId)).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("prompt-input").fill("a portrait");
  await page.getByTestId("advanced-toggle").click();
  await page.mouse.wheel(0, 1600);
  await page.getByTestId("generate-button").focus();
  const box = (await page.getByTestId("generate-button").boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(800);
  // The Ctrl+Enter hint shows only when the composer is wide (@2xl); the 26rem rail keeps the footer clean,
  // so here it exists but stays hidden (the shortcut itself still works).
  await expect(page.getByLabel("Shortcut: Control plus Enter")).toHaveCount(1);
  await expect(page.getByLabel("Shortcut: Control plus Enter")).toBeHidden();
  await ctx.close();
});

test("phone: focus scrolled to the top clears the sticky top bar", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/characters/${U.chars[0]}`);
  await expect(card(page, multiId)).toBeVisible({ timeout: PAGE_LOAD });
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingTop)).toBe("72px");
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const target = card(page, multiId).getByRole("button", { name: "Delete", exact: true });
  await target.focus();
  const bar = (await page.locator("header").first().boundingBox())!;
  const box = (await target.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  await ctx.close();
});

test("the sidebar column runs the full height of a long page", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/characters/${U.chars[0]}`);
  await expect(card(page, multiId)).toBeVisible({ timeout: PAGE_LOAD });
  const { column, doc } = await page.evaluate(() => {
    const aside = document.querySelector("aside")!;
    return { column: aside.parentElement!.getBoundingClientRect().height, doc: document.documentElement.scrollHeight };
  });
  expect(doc).toBeGreaterThan(900);
  expect(column).toBeGreaterThanOrEqual(doc - 1);
  await ctx.close();
});
