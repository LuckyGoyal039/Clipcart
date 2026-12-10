/**
 * The GPU worker badge in the app shell, for every state. The API is stubbed with page.route, so no heartbeat row
 * is ever written (a test can never make the badge say "online" for real users).
 */
import { expect, test } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { PAGE_LOAD, newUser } from "./ui-support";

const CASES = [
  { state: "online", mode: "local", label: "GPU worker online" },
  { state: "busy", mode: "local", label: "Cloud GPU busy" },
  { state: "starting", mode: "local", label: "Cloud GPU starting" },
  { state: "paused", mode: "local", label: "Paused" },
  { state: "offline", mode: "local", label: "GPU worker offline" },
  { state: "on_demand", mode: "modal", label: "Cloud GPU on demand" },
] as const;

let U: Awaited<ReturnType<typeof newUser>>;

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  U = await newUser(browser, baseURL!, "wstatus", []);
});

test.afterAll(async () => {
  if (U) await deleteTestUsers([U.email]);
});

test("the badge shows every worker state", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: U.state });
  const page = await ctx.newPage();
  for (const c of CASES) {
    await page.unrouteAll();
    await page.route("**/api/v1/worker-status", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mode: c.mode, state: c.state, lastSeenAt: null }) }),
    );
    await page.goto("/gallery");
    const badge = page.getByTestId("worker-status");
    await expect(badge).toHaveAttribute("data-state", c.state, { timeout: PAGE_LOAD });
    await expect(badge).toHaveText(c.label);
    await expect(badge).toHaveAttribute("title", /.+/);
  }
  // the offline hint promises only what lazy expiry really does
  await page.unrouteAll();
  await page.route("**/api/v1/worker-status", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mode: "local", state: "offline", lastSeenAt: null }) }),
  );
  await page.goto("/gallery");
  await expect(page.getByTestId("worker-status")).toHaveAttribute("title", /fail.*do not count against your daily limit/, { timeout: PAGE_LOAD });
  await ctx.close();
});

test("phone width (390px): the badge shows as a dot with an accessible label, and nothing scrolls sideways", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: U.state, viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.route("**/api/v1/worker-status", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mode: "local", state: "busy", lastSeenAt: null }) }),
  );
  await page.goto("/gallery");
  const dot = page.getByTestId("worker-status-mobile");
  await expect(dot).toBeVisible({ timeout: PAGE_LOAD });
  await expect(dot).toHaveAttribute("data-state", "busy");
  await expect(page.getByRole("status", { name: "Cloud GPU busy" })).toBeVisible();
  // the label is for screen readers only at this width: the badge stays small
  const box = await dot.boundingBox();
  expect(box!.width).toBeLessThan(40);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await ctx.close();
});
