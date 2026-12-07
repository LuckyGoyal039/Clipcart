import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { deleteTestUsers } from "./support/cleanup";
import { FIXTURE } from "./support/flow";

// Records the end-to-end product demo (no audio). Needs the web app on :3000 and the GPU worker running.
// Output: <DEMO_VIDEO_DIR>/raw.webm + markers.json (GPU wait segments, seconds from video start),
// which scripts/demo/postprocess_demo.py turns into the final MP4.
const OUT_DIR = path.resolve(process.env.DEMO_VIDEO_DIR ?? path.join(__dirname, "../../../demoVideo/raw"));
const VIEWPORT = { width: 1440, height: 900 };
const email = `demo-${Date.now()}@demo.clipcart.local`;

test.afterAll(async () => {
  if (!process.env.DEMO_KEEP_DATA) await deleteTestUsers([email]);
});

async function typeLikeAPerson(page: Page, testId: string, text: string) {
  const field = page.getByTestId(testId);
  await field.click();
  await field.pressSequentially(text, { delay: 28 });
}

test("ClipCart end-to-end demo", async ({ browser, baseURL }) => {
  test.setTimeout(20 * 60_000);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const context = await browser.newContext({
    baseURL,
    viewport: VIEWPORT,
    recordVideo: { dir: OUT_DIR, size: VIEWPORT },
  });
  const t0 = Date.now();
  const at = () => (Date.now() - t0) / 1000;
  const waits: { start: number; end: number }[] = [];
  const page = await context.newPage();

  // 1. Landing page
  await page.goto("/");
  await page.waitForTimeout(2500);
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(1500);
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(800);

  // 2. Sign up
  await page.getByRole("link", { name: /create your first character/i }).first().click();
  await page.getByTestId("auth-name").waitFor();
  await typeLikeAPerson(page, "auth-name", "Maya");
  await typeLikeAPerson(page, "auth-email", email);
  await typeLikeAPerson(page, "auth-password", "demo-password-123");
  await page.waitForTimeout(600);
  await page.getByTestId("auth-submit").click();
  await page.waitForURL("**/create", { timeout: 30_000 });
  await page.waitForTimeout(1500);

  // 3. Create a character (synthetic face, consent recorded)
  const newLink = page.getByRole("link", { name: /^new$/i }).first();
  if (await newLink.isVisible().catch(() => false)) {
    await newLink.click();
  } else {
    await page.goto("/characters/new");
  }
  await page.getByTestId("character-name-input").waitFor();
  await typeLikeAPerson(page, "character-name-input", "Ava");
  await page.waitForTimeout(500);
  await page.getByTestId("consent-checkbox").check({ force: true });
  await page.waitForTimeout(700);
  await page.getByTestId("photo-input").setInputFiles(FIXTURE);
  await expect(page.locator('[data-testid="upload-grid"] li[data-status="ready"]')).toHaveCount(1, { timeout: 60_000 });
  await page.waitForTimeout(1500);
  await page.getByTestId("create-character").click();
  await page.waitForURL(/\/characters\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  await page.waitForTimeout(2000);

  // 4. Two prompts, two scenes, same face
  const prompts = [
    "cinematic photo of her as an astronaut inside a space station, soft blue light, 35mm",
    "candid photo of her laughing at a street cafe in Paris, golden hour, 50mm",
  ];
  const ids: string[] = [];
  for (const prompt of prompts) {
    const input = page.getByTestId("prompt-input");
    await input.click();
    await input.fill("");
    await input.pressSequentially(prompt, { delay: 22 });
    await page.waitForTimeout(700);
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/v1/generations") && r.request().method() === "POST"),
      page.getByTestId("generate-button").click(),
    ]);
    expect(res.status()).toBe(202);
    ids.push(((await res.json()) as { id: string }).id);
    await page.waitForTimeout(2500);
  }

  // 5. Live progress (the GPU wait is sped up in post-processing)
  await page.waitForTimeout(5000);
  const waitStart = at();
  for (const id of ids) {
    const card = page.locator(`[data-testid="generation-card"][data-generation-id="${id}"]`);
    await expect(card).toHaveAttribute("data-status", "succeeded", { timeout: 15 * 60_000 });
  }
  waits.push({ start: waitStart, end: at() });
  await page.waitForTimeout(2500);

  // 6. Results with face-match scores
  const firstCard = page.locator(`[data-testid="generation-card"][data-generation-id="${ids[0]}"]`);
  await firstCard.scrollIntoViewIfNeeded();
  await page.waitForTimeout(2500);
  await firstCard.getByTestId("score-badge").hover();
  await page.waitForTimeout(2500);
  await page.mouse.wheel(0, 500);
  await page.waitForTimeout(2500);

  // 7. Gallery and the detail view
  await page.getByRole("link", { name: /gallery/i }).first().click();
  await page.waitForURL("**/gallery");
  await expect(page.locator('[data-testid="gallery-item"][data-status="succeeded"]')).toHaveCount(2, { timeout: 30_000 });
  await page.waitForTimeout(3000);
  await page.locator('[data-testid="gallery-item"][data-status="succeeded"]').first().click();
  await expect(page.getByTestId("generated-image")).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(3000);
  await page.mouse.wheel(0, 500);
  await page.waitForTimeout(3000);
  await page.mouse.wheel(0, -500);
  await page.waitForTimeout(2000);

  const video = page.video();
  await context.close();
  const rawPath = video ? await video.path() : null;
  if (rawPath) fs.renameSync(rawPath, path.join(OUT_DIR, "raw.webm"));
  fs.writeFileSync(path.join(OUT_DIR, "markers.json"), JSON.stringify({ waits, generationIds: ids }, null, 2));
});
