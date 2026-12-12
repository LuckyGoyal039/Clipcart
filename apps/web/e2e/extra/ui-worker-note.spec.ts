/**
 * The cloud GPU's state shows only where it explains a wait: one line under a queued job ("Waking the GPU, about
 * 1-2 min", or why nothing can start). The shell has no always-on GPU badge any more. /api/v1/worker-status is
 * stubbed with page.route, so no heartbeat row is ever written. Seeded generations have no job row (never picked up).
 */
import { expect, test, type Page } from "@playwright/test";
import { WORKER_JOB_NOTE, type WorkerState } from "../../src/lib/worker-status";
import { deleteTestUsers } from "../support/cleanup";
import { seedGeneration } from "../support/seed";
import { PAGE_LOAD, newUser } from "./ui-support";

let U: Awaited<ReturnType<typeof newUser>>;
let queuedId: string;
let doneId: string;

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  U = await newUser(browser, baseURL!, "wnote", ["Waiting"]);
  queuedId = (await seedGeneration(U.userId, U.chars[0], { status: "queued" })).id;
  doneId = (await seedGeneration(U.userId, U.chars[0], { status: "succeeded", images: [{ position: 0, arcface: 0.5 }] })).id;
});

test.afterAll(async () => {
  if (U) await deleteTestUsers([U.email]);
});

async function stub(page: Page, state: WorkerState, counter?: { n: number }) {
  await page.route("**/api/v1/worker-status", (route) => {
    if (counter) counter.n++;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mode: "modal", state, lastSeenAt: null }) });
  });
}

test("the shell shows no GPU badge (desktop and phone)", async ({ browser, baseURL }) => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const ctx = await browser.newContext({ baseURL, storageState: U.state, viewport });
    const page = await ctx.newPage();
    await stub(page, "on_demand");
    await page.goto("/gallery");
    await expect(page.getByRole("heading", { name: "Gallery", level: 1 })).toBeVisible({ timeout: PAGE_LOAD });
    await page.waitForTimeout(1000);
    await expect(page.getByTestId("worker-status")).toHaveCount(0);
    await expect(page.getByTestId("worker-status-mobile")).toHaveCount(0);
    await expect(page.getByText("Cloud GPU on demand")).toHaveCount(0);
    await ctx.close();
  }
});

for (const state of ["starting", "on_demand"] as const) {
  test(`queued job, GPU ${state}: "Waking the GPU" line under the progress`, async ({ browser, baseURL }) => {
    const ctx = await browser.newContext({ baseURL, storageState: U.state });
    const page = await ctx.newPage();
    await stub(page, state);
    await page.goto(`/generations/${queuedId}`);
    const note = page.getByTestId("live-progress").getByTestId("worker-job-note");
    await expect(note).toHaveAttribute("data-state", state, { timeout: PAGE_LOAD });
    await expect(note).toHaveText(WORKER_JOB_NOTE[state]!);
    await expect(note).toContainText("Waking the GPU");
    await ctx.close();
  });
}

for (const state of ["paused_budget", "paused_owner", "unavailable"] as const) {
  test(`queued job, ${state}: the line says why nothing starts`, async ({ browser, baseURL }) => {
    const ctx = await browser.newContext({ baseURL, storageState: U.state });
    const page = await ctx.newPage();
    await stub(page, state);
    await page.goto(`/generations/${queuedId}`);
    const note = page.getByTestId("worker-job-note");
    await expect(note).toHaveAttribute("data-state", state, { timeout: PAGE_LOAD });
    await expect(note).toHaveText(WORKER_JOB_NOTE[state]!);
    await ctx.close();
  });
}

test("queued job with a warm or busy GPU: no line (the wait is the queue, not the GPU)", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: U.state });
  const page = await ctx.newPage();
  const c = { n: 0 };
  for (const state of ["warm", "busy"] as const) {
    await page.unrouteAll();
    await stub(page, state, c);
    const before = c.n;
    await page.goto(`/generations/${queuedId}`);
    await expect(page.getByTestId("live-progress")).toBeVisible({ timeout: PAGE_LOAD });
    await expect.poll(() => c.n).toBeGreaterThan(before);
    await page.waitForTimeout(500);
    await expect(page.getByTestId("worker-job-note")).toHaveCount(0);
  }
  await ctx.close();
});

test("a finished job never asks for the GPU state", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: U.state });
  const page = await ctx.newPage();
  const c = { n: 0 };
  await stub(page, "on_demand", c);
  await page.goto(`/generations/${doneId}`);
  await expect(page.getByTestId("detail-method")).toBeVisible({ timeout: PAGE_LOAD });
  await page.waitForTimeout(1500);
  expect(c.n).toBe(0);
  await expect(page.getByTestId("worker-job-note")).toHaveCount(0);
  await ctx.close();
});

test("a broken status endpoint never breaks the page (no line, no uncaught error)", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: U.state });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/api/v1/worker-status", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{not json" }));
  await page.goto(`/generations/${queuedId}`);
  await expect(page.getByTestId("live-progress")).toBeVisible({ timeout: PAGE_LOAD });
  await page.waitForTimeout(1500);
  await page.unrouteAll();
  await page.route("**/api/v1/worker-status", (r) => r.abort("failed"));
  await page.reload();
  await expect(page.getByTestId("live-progress")).toBeVisible({ timeout: PAGE_LOAD });
  await page.waitForTimeout(1500);
  await expect(page.getByTestId("worker-job-note")).toHaveCount(0);
  expect(errors).toEqual([]);
  await ctx.close();
});
