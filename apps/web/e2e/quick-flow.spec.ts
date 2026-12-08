import { expect, test } from "@playwright/test";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { createCharacter, signUp, startGeneration } from "./support/flow";

const email = testEmail();

test.afterAll(async () => {
  await deleteTestUsers([email]);
});

test("sign up, create a character with a photo, and queue a generation", async ({ page }) => {
  await signUp(page, email);
  await createCharacter(page, "Test Face A");

  const gen = await startGeneration(page, "studio portrait, soft window light, 85mm photo");
  expect(gen.status).toBe("queued");
  expect(gen.stage).toBe("queued");
  // Any signed-in user may generate: there is no invite list.
  await expect(page.getByText(/invite list/i)).toHaveCount(0);

  const card = page.locator(`[data-testid="generation-card"][data-generation-id="${gen.id}"]`);
  await expect(card).toBeVisible();
  // The worker may already have picked it up; anything but a failure is fine here.
  await expect(card).toHaveAttribute("data-status", /queued|running|succeeded/);
  await expect(card.getByTestId("live-progress").or(card.getByTestId("generated-image"))).toBeVisible();

  // It is listed in the gallery.
  await page.goto("/gallery");
  await expect(page.getByTestId("gallery-item").first()).toBeVisible();

  // Cancel so a local worker does not spend GPU time on test data (409 if it already started).
  const res = await page.request.post(`/api/v1/generations/${gen.id}/cancel`);
  expect([200, 409]).toContain(res.status());
});
