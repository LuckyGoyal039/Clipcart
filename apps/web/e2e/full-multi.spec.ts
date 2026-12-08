import { expect, test, type Page } from "@playwright/test";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { createCharacter, signUp } from "./support/flow";

// Needs the local GPU worker running (opt-in): pnpm --filter web test:e2e:full
// prompt_only with 2 images, then instantid with 1 image for the same character, 768 px, 12 steps.
const email = testEmail("full-multi-");

test.afterAll(async () => {
  if (!process.env.E2E_KEEP_DATA) await deleteTestUsers([email]);
});

async function generate(page: Page, method: "prompt_only" | "instantid", n: number, prompt: string) {
  await page.getByTestId(`method-${method}`).click();
  await page.getByTestId(`num-images-${n}`).click();
  await page.getByTestId("prompt-input").fill(prompt);
  const [res] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/generations" && r.request().method() === "POST"),
    page.getByTestId("generate-button").click(),
  ]);
  expect(res.status()).toBe(202);
  const g = (await res.json()) as { id: string; faceMethod: string; numImages: number };
  expect(g.faceMethod).toBe(method);
  expect(g.numImages).toBe(n);
  return g;
}

test("prompt_only x2 and instantid x1 both finish with a score per image", async ({ page }) => {
  test.setTimeout(30 * 60_000);
  await signUp(page, email);
  await createCharacter(page, "Full Multi Face");

  // 768x768, 12 steps for both runs.
  await page.getByTestId("advanced-toggle").click();
  await page.getByLabel("Width").selectOption("768");
  await page.getByLabel("Height").selectOption("768");
  await page.locator("#steps").fill("12");
  await expect(page.getByTestId("advanced-toggle")).toContainText("12 steps");

  const prompt = "portrait photo of a person in a sunlit park, 50mm, natural light";
  const po = await generate(page, "prompt_only", 2, prompt);
  const card = page.locator(`[data-testid="generation-card"][data-generation-id="${po.id}"]`);
  await expect(card).toHaveAttribute("data-status", "succeeded", { timeout: 14 * 60_000 });
  await expect(card.getByTestId("result-image")).toHaveCount(2);
  await expect(card.getByTestId("score-badge")).toHaveCount(2);
  await expect(card.getByTestId("partial-notice")).toHaveCount(0);

  const iid = await generate(page, "instantid", 1, prompt);
  const card2 = page.locator(`[data-testid="generation-card"][data-generation-id="${iid.id}"]`);
  await expect(card2).toHaveAttribute("data-status", "succeeded", { timeout: 14 * 60_000 });
  await expect(card2.getByTestId("generated-image")).toBeVisible();
  await expect(card2.getByTestId("score-badge")).toBeVisible();

  const scores = async (id: string) =>
    ((await (await page.request.get(`/api/v1/generations/${id}`)).json()).images as { scores: { arcface: number | null } }[]).map(
      (i) => i.scores.arcface,
    );
  console.log(JSON.stringify({ promptOnly: await scores(po.id), instantid: await scores(iid.id) }));

  await page.goto(`/generations/${po.id}`);
  await expect(page.getByTestId("detail-thumb")).toHaveCount(2);
  await expect(page.getByTestId("detail-method")).toContainText("Prompt only");
});
