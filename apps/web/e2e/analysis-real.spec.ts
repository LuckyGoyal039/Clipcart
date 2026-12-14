import { expect, test } from "@playwright/test";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { FIXTURE, signUp } from "./support/flow";
import { noFacePng } from "./support/fake-analyzer";

/**
 * Real face check (project `analysis`): needs the CPU analyzer running, e.g. from ai_worker/local_gpu
 *   uv run --frozen --no-sync clipcart-local-worker --types analyze_photos --user-email-like "e2e-%@test.clipcart.local"
 * Uploads fixture A and a flat PNG and waits (up to 3 min) for the real verdicts.
 */
const email = testEmail("pa-real-");

test.afterAll(async () => {
  await deleteTestUsers([email]);
});

test("the real analyzer accepts fixture A and rejects a flat image as no_face", async ({ page }) => {
  test.setTimeout(240_000);
  await signUp(page, email);
  await page.goto("/characters/new");
  await page.getByTestId("character-name-input").fill("Real analysis");
  await page.getByTestId("consent-checkbox").check({ force: true });
  await page.getByTestId("photo-input").setInputFiles([FIXTURE, noFacePng()]);
  await expect(page.locator('[data-testid="upload-grid"] li[data-status="ready"]')).toHaveCount(2);
  await page.getByTestId("create-character").click();
  await page.waitForURL(/\/characters\/[0-9a-f-]{36}$/, { timeout: 60_000 });

  const statuses = page.getByTestId("photo-status");
  await expect(statuses).toHaveCount(2);
  await expect(page.locator('[data-testid="photo-status"][data-status="accepted"]')).toHaveCount(1, { timeout: 180_000 });
  await expect(page.locator('[data-testid="photo-status"][data-reason="no_face"]')).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByTestId("photo-ref")).toHaveCount(1);
  await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready", { timeout: 30_000 });

  // The worker's 256 px thumbnail replaces the original in the grid.
  const src = await page.locator('[data-testid="photo-list"] li img').first().getAttribute("src");
  expect(src).toContain("-thumb.webp");
});
