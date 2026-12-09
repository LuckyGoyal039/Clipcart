/**
 * M4 LoRA panel and composer with LORA_ENABLED=true (modal-ui project of playwright.modal.config.ts; fake wake on
 * loopback). Train -> queued -> (SQL) training step -> progress -> (SQL) ready -> both LoRA chips and the LoRA
 * strength slider. The training job is parked at once; no worker ever runs it.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type BrowserContext } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FakeWake } from "../support/fake-wake";
import { parkTraining, seedLoraPhotos, setLora } from "../support/lora-seed";
import { closeDb, userIdOf } from "../support/modal-db";
import { WAKE_PORT } from "../support/modal-env";

const fake = new FakeWake(WAKE_PORT);
const email = testEmail("lora-ui-");
let api: APIRequestContext;
let ctx: BrowserContext;
let charId: string;
let userId: string;

test.beforeAll(async ({ playwright, browser, baseURL }) => {
  await fake.start();
  api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  const res = await api.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "LoRA UI" } });
  expect(res.status()).toBe(200);
  userId = await userIdOf(email);
  const ch = await api.post("/api/v1/characters", {
    data: { name: `LoRA UI ${randomUUID().slice(0, 6)}`, consent: { accepted: true, version: "2026-12-v1" } },
  });
  expect(ch.status()).toBe(201);
  charId = (await ch.json()).id;
  await seedLoraPhotos(userId, charId, { train: 8, holdout: 2 });
  ctx = await browser.newContext({ baseURL, storageState: await api.storageState() });
});

test.afterAll(async () => {
  await ctx?.close();
  await api?.dispose();
  await deleteTestUsers([email]);
  await closeDb();
  await fake.close();
});

test("train -> queued -> progress -> ready -> LoRA methods and the strength slider", async () => {
  const page = await ctx.newPage();
  await page.goto(`/characters/${charId}`);
  const panel = page.getByTestId("lora-panel");
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("method-lora")).toHaveCount(0);
  await expect(panel.getByTestId("lora-preset-quick")).toContainText("min");
  await panel.getByTestId("lora-preset-quick").click();
  const train = panel.getByTestId("lora-train");
  await expect(train).toBeEnabled();

  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith(`/api/v1/characters/${charId}/loras`) && r.request().method() === "POST"),
    train.click(),
  ]);
  expect(res.status()).toBe(202);
  const lora = await res.json();
  await parkTraining(lora.id);
  expect(lora.preset).toBe("quick");
  await expect(panel.getByTestId("lora-status")).toHaveText("queued");
  await expect(train).toBeDisabled();
  await expect(panel.getByTestId("lora-blocked")).toHaveText("A training is already running");

  await setLora(lora.id, { status: "training", step: 200 });
  await expect(panel.getByTestId("lora-status")).toHaveText("training", { timeout: 20_000 });
  await expect(panel.getByTestId("lora-steps")).toContainText("step 200/400");
  await expect(panel.getByTestId("lora-progress")).toHaveAttribute("aria-valuenow", "50");

  await setLora(lora.id, { status: "ready", step: 400, volumePath: `u/${userId}/c/${charId}/${lora.id}.safetensors` });
  await expect(panel.getByTestId("lora-status")).toHaveText("ready", { timeout: 20_000 });
  // the character reloads on finish: the composer now offers both LoRA methods
  await expect(page.getByTestId("method-lora")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("method-lora_instantid")).toBeVisible();
  await page.getByTestId("method-lora").click();
  await page.getByTestId("advanced-toggle").click();
  await expect(page.getByTestId("lora-strength")).toBeVisible();
  // a <fieldset disabled> is not "disabled" to Playwright itself; its slider is
  await expect(page.locator("#identity")).toBeDisabled();
  await page.getByTestId("method-lora_instantid").click();
  await expect(page.locator("#identity")).toBeEnabled();
  await expect(page.getByTestId("lora-strength")).toBeVisible();
});
