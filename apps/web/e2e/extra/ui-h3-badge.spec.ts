/** (Adopted from the hostile round.)
 * The worker badge in the app shell (plan §3.3): stubbed with page.route, both themes, desktop card + mobile header,
 * 60 s polling that pauses while the tab is hidden.
 */
import { expect, test, type Page } from "@playwright/test";
import { PAGE_LOAD, THEMES, assertTheme, cleanupUsers, colorsOf, contrast, newUser, themedContext, type U } from "./h3-support";

let user: U;
test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  user = await newUser(browser, baseURL!, "badge");
});
test.afterAll(async () => {
  await cleanupUsers();
});

async function stub(page: Page, state: string, mode = "local", counter?: { n: number }) {
  await page.route("**/api/v1/worker-status", (route) => {
    if (counter) counter.n++;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mode, state, lastSeenAt: null }) });
  });
}

const LABELS: Record<string, string> = {
  online: "GPU worker online",
  busy: "Cloud GPU busy",
  starting: "Cloud GPU starting",
  paused: "Paused",
  offline: "GPU worker offline",
  on_demand: "Cloud GPU on demand",
};

for (const theme of THEMES) {
  test(`[${theme}] desktop badge: every state has its label, a title, a decorative dot, and is readable`, async ({ browser, baseURL }) => {
    const ctx = await themedContext(browser, baseURL!, user.state, theme);
    const page = await ctx.newPage();
    for (const [state, label] of Object.entries(LABELS)) {
      await page.unrouteAll();
      await stub(page, state, state === "on_demand" ? "modal" : "local");
      await page.goto("/characters");
      await assertTheme(page, theme);
      const badge = page.getByTestId("worker-status");
      await expect(badge).toHaveAttribute("data-state", state, { timeout: PAGE_LOAD });
      await expect(badge).toBeVisible();
      await expect(badge).toHaveText(label);
      await expect(badge).toHaveAttribute("title", /.{10,}/);
      await expect(badge.locator("span[aria-hidden]")).toHaveCount(1);
      const { fg, bg } = await colorsOf(page, '[data-testid="worker-status"]');
      const ratio = contrast(fg, bg);
      // 11px text: WCAG AA asks 4.5:1; fail loudly below 3:1 (unreadable) and record the measured value.
      test.info().annotations.push({ type: "contrast", description: `${theme}/${state}: ${ratio.toFixed(2)}` });
      expect(ratio, `${theme}/${state} badge contrast`).toBeGreaterThanOrEqual(3);
    }
    await ctx.close();
  });
}

test("badge colors follow the theme (dark badge text differs from light)", async ({ browser, baseURL }) => {
  const colors: Record<string, string> = {};
  for (const theme of THEMES) {
    const ctx = await themedContext(browser, baseURL!, user.state, theme);
    const page = await ctx.newPage();
    await stub(page, "online");
    await page.goto("/characters");
    const badge = page.getByTestId("worker-status");
    await expect(badge).toHaveAttribute("data-state", "online", { timeout: PAGE_LOAD });
    colors[theme] = await badge.evaluate((el) => getComputedStyle(el).color);
    await ctx.close();
  }
  expect(colors.light).not.toBe(colors.dark);
});

test("offline title is the plan's exact sentence", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: user.state });
  const page = await ctx.newPage();
  await stub(page, "offline");
  await page.goto("/gallery");
  await expect(page.getByTestId("worker-status")).toHaveAttribute(
    "title",
    "New images wait in the queue. If no worker starts within 30 minutes they fail, and failed images do not count against your daily limit.",
    { timeout: PAGE_LOAD },
  );
  await ctx.close();
});

for (const theme of THEMES) {
  test(`[${theme}] mobile header (700 px): badge visible with data-state, no horizontal scroll`, async ({ browser, baseURL }) => {
    const ctx = await themedContext(browser, baseURL!, user.state, theme, { width: 700, height: 900 });
    const page = await ctx.newPage();
    await stub(page, "busy");
    await page.goto("/gallery");
    await assertTheme(page, theme);
    const mobile = page.getByTestId("worker-status-mobile");
    await expect(mobile).toBeVisible({ timeout: PAGE_LOAD });
    await expect(mobile).toHaveAttribute("data-state", "busy");
    await expect(mobile).toHaveText("Cloud GPU busy");
    await expect(page.getByTestId("worker-status")).toBeHidden(); // desktop card is hidden below md
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await ctx.close();
  });
}

test("phone width (390 px): the mobile header shows the badge (plan §3.3: badge in the mobile header)", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, user.state, "light", { width: 390, height: 844 });
  const page = await ctx.newPage();
  await stub(page, "offline");
  await page.goto("/gallery");
  await expect(page.getByRole("link", { name: "Account" })).toBeVisible({ timeout: PAGE_LOAD });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, "no horizontal scroll at phone width").toBeLessThanOrEqual(0);
  await expect(page.getByTestId("worker-status-mobile")).toBeVisible();
  await ctx.close();
});

test("polls again after 60 s (plan §3.3: polls every 60 s)", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: user.state });
  const page = await ctx.newPage();
  await page.clock.install();
  const c = { n: 0 };
  await stub(page, "online", "local", c);
  await page.goto("/gallery");
  await expect(page.getByTestId("worker-status")).toHaveAttribute("data-state", "online", { timeout: PAGE_LOAD });
  const first = c.n;
  expect(first).toBeGreaterThan(0);
  await page.clock.fastForward(30_000);
  await page.waitForTimeout(500);
  expect(c.n, "no poll before 60 s").toBe(first);
  // state changes on the server: the badge follows on the next poll
  await page.unrouteAll();
  await stub(page, "paused", "local", c);
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId("worker-status")).toHaveAttribute("data-state", "paused");
  expect(c.n).toBeGreaterThan(first);
  await ctx.close();
});

test("no polling while the tab is hidden; one poll when it becomes visible again (plan §3.3)", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: user.state });
  await ctx.addInitScript(() => {
    (window as unknown as { __h3hidden: boolean }).__h3hidden = false;
    Object.defineProperty(Document.prototype, "hidden", { configurable: true, get: () => (window as unknown as { __h3hidden: boolean }).__h3hidden });
    Object.defineProperty(Document.prototype, "visibilityState", {
      configurable: true,
      get: () => ((window as unknown as { __h3hidden: boolean }).__h3hidden ? "hidden" : "visible"),
    });
  });
  const page = await ctx.newPage();
  await page.clock.install();
  const c = { n: 0 };
  await stub(page, "online", "local", c);
  await page.goto("/gallery");
  await expect(page.getByTestId("worker-status")).toHaveAttribute("data-state", "online", { timeout: PAGE_LOAD });
  await page.evaluate(() => {
    (window as unknown as { __h3hidden: boolean }).__h3hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const before = c.n;
  await page.clock.fastForward(5 * 60_000);
  await page.waitForTimeout(500);
  expect(c.n, "no request while hidden").toBe(before);
  await page.evaluate(() => {
    (window as unknown as { __h3hidden: boolean }).__h3hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => c.n).toBeGreaterThan(before);
  await ctx.close();
});

test("a failing status endpoint never crashes the shell (page still usable, no uncaught error)", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: user.state });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/api/v1/worker-status", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{not json" }));
  await page.goto("/gallery");
  await expect(page.getByRole("link", { name: "Account" }).first()).toBeVisible({ timeout: PAGE_LOAD });
  await page.waitForTimeout(1500);
  expect(errors).toEqual([]);
  await page.unrouteAll();
  await page.route("**/api/v1/worker-status", (r) => r.abort("failed"));
  await page.reload();
  await expect(page.getByRole("link", { name: "Account" }).first()).toBeVisible({ timeout: PAGE_LOAD });
  await page.waitForTimeout(1500);
  expect(errors).toEqual([]);
  await ctx.close();
});

test("badge is shown on the Account page too (it lives in the shared app shell)", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: user.state });
  const page = await ctx.newPage();
  await stub(page, "starting");
  await page.goto("/account");
  await expect(page.getByTestId("worker-status")).toHaveAttribute("data-state", "starting", { timeout: PAGE_LOAD });
  await ctx.close();
});
