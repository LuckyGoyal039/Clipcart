import { expect, test } from "@playwright/test";
import { otherPublishedRuns } from "../support/bench-seed";
import { isDark, noHorizontalScroll, shot } from "./shots";

// Runs BEFORE the seed project. Meaningless once a real run is published, so it skips then.
test.beforeAll(async () => {
  test.skip((await otherPublishedRuns()) > 0, "a real run is published: the empty state cannot show");
});

test("no published run: an honest empty state, the method still explained, no login", async ({ page, request }) => {
  const res = await page.goto("/leaderboard");
  expect(res?.status()).toBe(200);
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByRole("heading", { level: 1, name: "Face-lock test results" })).toBeVisible();
  const empty = page.getByTestId("leaderboard-empty");
  await expect(empty.getByRole("heading", { name: "No published run yet" })).toBeVisible();
  await expect(empty.getByText(/^The full comparison is not on this site yet/)).toBeVisible();
  await expect(empty.getByTestId("leaderboard-empty-how-link")).toHaveAttribute("href", "/how-it-works");
  await expect(empty.getByRole("heading", { name: "What will be measured" })).toBeVisible();
  for (const m of ["Identity pass rate", "ArcFace mean", "SFace mean", "Face-detect rate", "CLIP score", "Pose-copy rate", "Diversity"]) {
    await expect(empty.getByText(m, { exact: true })).toBeVisible();
  }
  await expect(page.getByTestId("methodology")).toContainText("crossed cluster bootstrap");
  await expect(page.getByTestId("method-table")).toHaveCount(0);
  expect(await isDark(page)).toBe(false);
  await shot(page, "empty-light-desktop");

  await page.getByTestId("theme-toggle").click();
  expect(await isDark(page)).toBe(true);
  await shot(page, "empty-dark-desktop");

  const list = await request.get("/api/v1/benchmarks/runs");
  expect(list.status()).toBe(200);
  const body = await list.json();
  expect(body.data.filter((r: { name: string }) => !r.name.startsWith("e2e-lb-"))).toEqual([]);
});

test("empty state on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/leaderboard");
  await expect(page.getByText("No published run yet")).toBeVisible();
  expect(await noHorizontalScroll(page)).toBe(true);
  await shot(page, "empty-light-mobile");
});
