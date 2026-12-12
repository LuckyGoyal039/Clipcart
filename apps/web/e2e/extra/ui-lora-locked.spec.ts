/**
 * M4 LoRA panel while LoRA training is switched off (the default): the locked note shows, Train is disabled, the
 * presets still show their estimates, and the composer offers no LoRA method.
 */
import { expect, test } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { PAGE_LOAD, newUser } from "./ui-support";

let user: Awaited<ReturnType<typeof newUser>>;

test.beforeAll(async ({ browser, baseURL }) => {
  user = await newUser(browser, baseURL!, "lora-locked", ["Locked LoRA"], testEmail("lora-locked-ui-"));
});

test.afterAll(async () => {
  await deleteTestUsers([user.email]);
});

test("locked note, disabled Train, no LoRA chips", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: user.state });
  const page = await ctx.newPage();
  await page.goto(`/characters/${user.chars[0]}`);
  const panel = page.getByTestId("lora-panel");
  await expect(panel).toBeVisible({ timeout: PAGE_LOAD });
  await expect(panel.getByTestId("lora-blocked")).toHaveText("LoRA training is locked until the cloud GPU is switched on");
  await expect(panel.getByTestId("lora-train")).toBeDisabled();
  await expect(panel.getByTestId("lora-preset-quick")).toContainText("about 6 min");
  await expect(panel.getByTestId("lora-preset-standard")).toContainText("about 26 min");
  await expect(panel.getByTestId("lora-status")).toHaveCount(0);
  await page.getByTestId("advanced-toggle").click();
  await expect(page.getByTestId("method-instantid")).toBeVisible();
  await expect(page.getByTestId("method-lora")).toHaveCount(0);
  await expect(page.getByTestId("method-lora_instantid")).toHaveCount(0);
  await ctx.close();
});
