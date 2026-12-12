/**
 * Create > Photoshoot pack (?tab=pack): the tab and the home use case, the pack cards with their 5 scene labels, the
 * Layout reaching the request, one click making 5 cards, and "See the pack in Gallery" showing the 5 with a
 * "Pack: <name>" chip. No worker: the generations stay queued (and are cancelled at the end).
 */
import { expect, test } from "@playwright/test";
import { PACK_ETA_TEXT, PHOTO_PACKS } from "../../src/lib/ui-config/photo-packs";
import { deleteTestUsers } from "../support/cleanup";
import { PAGE_LOAD, THEMES, newUser, themedContext } from "./ui-support";

test.describe.configure({ mode: "default" });

let U: Awaited<ReturnType<typeof newUser>>; // one saved character with a reference photo
let N: Awaited<ReturnType<typeof newUser>>; // no characters

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  U = await newUser(browser, baseURL!, "packs", ["Pack Face"]);
  N = await newUser(browser, baseURL!, "packsnone", []);
});

test.afterAll(async () => {
  await deleteTestUsers([U?.email, N?.email].filter(Boolean) as string[]);
});

for (const theme of THEMES) {
  test(`pack tab (${theme}): opens from home, shows the 5 packs with their scenes, the time note and Make 5 photos`, async ({ browser, baseURL }) => {
    const ctx = await themedContext(browser, baseURL!, U.state, theme);
    const page = await ctx.newPage();
    await page.goto("/home");
    const useCase = page.getByTestId("use-case-pack");
    await expect(useCase).toHaveAttribute("data-ready", "true", { timeout: PAGE_LOAD });
    await useCase.click();
    await expect(page).toHaveURL(/\/create\?tab=pack$/);
    await expect(page.getByTestId("create-tab-pack")).toHaveAttribute("aria-selected", "true", { timeout: PAGE_LOAD });
    const panel = page.getByTestId("pack-panel");
    await expect(panel).toBeVisible({ timeout: PAGE_LOAD });
    for (const p of PHOTO_PACKS) {
      const option = page.getByTestId(`pack-option-${p.id}`);
      await expect(option).toBeVisible();
      const card = page.locator("label").filter({ has: option });
      await expect(card).toContainText(p.name);
      for (const s of p.scenes) await expect(card).toContainText(s.label);
    }
    await expect(page.getByTestId(`pack-option-${PHOTO_PACKS[0].id}`)).toBeChecked();
    await expect(page.getByTestId("pack-character")).toHaveCount(1);
    await expect(page.getByTestId("pack-eta")).toHaveText(PACK_ETA_TEXT);
    await expect(page.getByTestId("pack-submit")).toHaveText("Make 5 photos");
    await expect(page.getByTestId("pack-submit")).toBeEnabled();
    await ctx.close();
  });
}

test("a user without characters is told a pack needs a face", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, N.state, "light");
  const page = await ctx.newPage();
  await page.goto("/create?tab=pack");
  const empty = page.getByTestId("pack-no-characters");
  await expect(empty).toBeVisible({ timeout: PAGE_LOAD });
  await expect(empty.getByRole("link", { name: "Create a character" })).toHaveAttribute("href", "/characters/new");
  await expect(page.getByTestId("pack-submit")).toHaveCount(0);
  await ctx.close();
});

test("submit: one click makes 5 cards; the Gallery link shows the 5 with a Pack chip", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "dark");
  const page = await ctx.newPage();
  await page.goto("/create?tab=pack");
  await expect(page.getByTestId("pack-panel")).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("pack-option-festive").check();
  await page.getByTestId("pack-layout-select").selectOption("portrait");

  const posted = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/packs" && r.request().method() === "POST", { timeout: PAGE_LOAD });
  await page.getByTestId("pack-submit").click();
  const res = await posted;
  expect(res.status()).toBe(202);
  expect(res.request().postDataJSON()).toEqual({ characterId: U.chars[0], packId: "festive", layout: "portrait" });
  expect(res.request().headers()["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  const body = (await res.json()) as { packId: string; generations: { id: string; settings: { width: number; height: number } }[] };
  expect(body.generations).toHaveLength(5);
  expect(body.generations[0].settings).toMatchObject({ width: 896, height: 1152 });

  const results = page.getByTestId("pack-results");
  await expect(results).toBeVisible();
  await expect(results.getByTestId("generation-card")).toHaveCount(5);
  for (const g of body.generations) await expect(results.locator(`[data-testid="generation-card"][data-generation-id="${g.id}"]`)).toBeVisible();
  await expect(results.getByRole("heading", { name: "Festive" })).toBeVisible();

  // A second pack while this one is queued: the API says no, the page shows the reason in a toast.
  const second = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/packs" && r.request().method() === "POST", { timeout: PAGE_LOAD });
  await page.getByTestId("pack-submit").click();
  expect((await second).status()).toBe(429);
  await expect(page.getByText("You can have 1 photoshoot pack queued or running at once", { exact: false }).first()).toBeVisible();

  const link = page.getByTestId("pack-gallery-link");
  await expect(link).toHaveAttribute("href", `/gallery?pack=${body.packId}`);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/gallery\\?pack=${body.packId}$`));
  await expect(page.getByTestId("gallery-pack-filter")).toContainText("Festive", { timeout: PAGE_LOAD });
  const items = page.getByTestId("gallery-item");
  await expect(items).toHaveCount(5);
  const chips = page.getByTestId("pack-chip");
  await expect(chips).toHaveCount(5);
  await expect(chips.first()).toHaveText("Pack: Festive");

  for (const g of body.generations) await page.request.post(`/api/v1/generations/${g.id}/cancel`);
  await ctx.close();
});
