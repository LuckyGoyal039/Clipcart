import { expect, test } from "@playwright/test";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { createCharacter, signUp, startGeneration } from "./support/flow";

// Needs the local GPU worker running. Run with: pnpm --filter web test:e2e:full
const email = testEmail("full-");

test.afterAll(async () => {
  if (!process.env.E2E_KEEP_DATA) await deleteTestUsers([email]);
});

test("generation finishes and shows the image with a face-match score", async ({ page }) => {
  test.setTimeout(14 * 60_000);
  await signUp(page, email);
  await createCharacter(page, "Full Flow Face");
  const gen = await startGeneration(page, "portrait photo of a person in a sunlit park, 50mm, natural light");

  const card = page.locator(`[data-testid="generation-card"][data-generation-id="${gen.id}"]`);
  await expect(card).toHaveAttribute("data-status", "succeeded", { timeout: 12 * 60_000 });
  await expect(card.getByTestId("generated-image")).toBeVisible();
  await expect(card.getByTestId("score-badge")).toBeVisible();

  await page.goto(`/generations/${gen.id}`);
  await expect(page.getByTestId("generated-image")).toBeVisible();
  await expect(page.getByTestId("score-explainer")).toBeVisible();

  await page.goto("/gallery");
  await expect(page.locator('[data-testid="gallery-item"][data-status="succeeded"]').first()).toBeVisible();
});
