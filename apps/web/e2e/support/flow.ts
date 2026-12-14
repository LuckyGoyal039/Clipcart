import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { characterIdFromUrl, settleAnalysis } from "./fake-analyzer";

export const FIXTURE = path.resolve(__dirname, "../../../../ai_worker/core/tests/fixtures/synthetic_face_a.webp");

export async function signUp(page: Page, email: string, password = "password123") {
  await page.goto("/sign-up");
  await page.getByTestId("auth-name").fill("E2E Tester");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(password);
  await page.getByTestId("auth-submit").click();
  await page.waitForURL("**/home", { timeout: 30_000 });
}

export async function createCharacter(page: Page, name: string) {
  await page.goto("/characters/new");
  await page.getByTestId("character-name-input").fill(name);
  await page.getByTestId("consent-checkbox").check({ force: true });
  await page.getByTestId("photo-input").setInputFiles(FIXTURE);
  await expect(page.locator('[data-testid="upload-grid"] li[data-status="ready"]')).toHaveCount(1);
  await page.getByTestId("create-character").click();
  await page.waitForURL(/\/characters\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  await expect(page.getByTestId("character-name")).toHaveText(name);
  await expect(page.locator('[data-testid="photo-list"] li')).toHaveCount(1);
  // The face check: the fake analyzer by default, the real worker with E2E_REAL_ANALYSIS=1.
  await settleAnalysis(page, characterIdFromUrl(page));
  await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
}

/** Starts a generation from the character page; returns the API response body. */
export async function startGeneration(page: Page, prompt: string) {
  await page.getByTestId("prompt-input").fill(prompt);
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/generations") && r.request().method() === "POST"),
    page.getByTestId("generate-button").click(),
  ]);
  expect(res.status()).toBe(202);
  expect(res.headers()["location"]).toMatch(/^\/api\/v1\/generations\/[0-9a-f-]{36}$/);
  return (await res.json()) as { id: string; status: string; stage: string };
}
