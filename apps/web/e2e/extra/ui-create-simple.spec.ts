/**
 * The simpler Create page: Image | Video | Talking tabs (?tab=), "Who's in it?" (Nobody · One photo · saved
 * characters), How many / Layout reaching the request, the result card's Details disclosure, "Make another like
 * this" (new seed), the one-screen new-character page and the too-small photo label. No worker: generations stay
 * queued, the face check is the fake analyzer.
 */
import { expect, test, type Page } from "@playwright/test";
import type { Generation } from "../../src/lib/api-types";
import { deleteTestUsers } from "../support/cleanup";
import { FakeAnalyzer, type Outcome } from "../support/fake-analyzer";
import { FIXTURE } from "../support/flow";
import { seedGeneration } from "../support/seed";
import { PAGE_LOAD, YESTERDAY, card, newUser, themedContext } from "./ui-support";

test.describe.configure({ mode: "default" });

let U: Awaited<ReturnType<typeof newUser>>; // one saved character (with a reference photo) and seeded generations
let N: Awaited<ReturnType<typeof newUser>>; // no characters at all
const g: Record<string, { id: string; seed: number }> = {};

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  U = await newUser(browser, baseURL!, "simple", ["Simple Face"]);
  N = await newUser(browser, baseURL!, "nobody", []);
  const t = YESTERDAY().getTime();
  g.done = await seedGeneration(U.userId, U.chars[0], {
    numImages: 2, seed: 4242, prompt: "a seeded studio portrait", images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.48 }], createdAt: new Date(t),
  });
  g.plain = await seedGeneration(U.userId, null, { faceMethod: "prompt_only", seed: 55, prompt: "a plain landscape", images: [{ position: 0, arcface: null }], createdAt: new Date(t + 1000) });
});

test.afterAll(async () => {
  await deleteTestUsers([U?.email, N?.email].filter(Boolean) as string[]);
});

/** The face check of the hidden "One photo" character, by the fake analyzer (no page of that character is open). */
async function settle(characterId: string, decide: () => Outcome = () => ({ status: "accepted" })) {
  const fake = new FakeAnalyzer();
  try {
    await fake.release(await fake.claim(characterId), decide);
  } finally {
    await fake.close();
  }
}

const postedGeneration = (page: Page) =>
  page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/generations" && r.request().method() === "POST", { timeout: PAGE_LOAD });

test("tabs: Image by default, ?tab= picks Video / Talking, clicking a tab updates the query, old video URLs redirect", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await page.goto("/create");
  const tabs = page.getByRole("tablist", { name: "What to make" });
  await expect(tabs).toBeVisible({ timeout: PAGE_LOAD });
  await expect(tabs.getByRole("tab")).toHaveText(["Image", "Video", "Talking", "Photoshoot pack"]);
  await expect(page.getByTestId("create-tab-image")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("composer")).toBeVisible();

  await page.getByTestId("create-tab-video").click();
  await expect(page).toHaveURL(/\/create\?tab=video$/);
  await expect(page.getByTestId("source-picker")).toBeVisible();
  await expect(page.getByTestId("composer")).toHaveCount(0);
  await page.getByTestId("create-tab-talking").click();
  await expect(page).toHaveURL(/\/create\?tab=talking$/);
  await expect(page.getByTestId("source-picker")).toBeVisible();

  await page.goto("/create?tab=video");
  await expect(page.getByTestId("create-tab-video")).toHaveAttribute("aria-selected", "true", { timeout: PAGE_LOAD });
  await page.goto("/create?tab=nonsense");
  await expect(page.getByTestId("create-tab-image")).toHaveAttribute("aria-selected", "true", { timeout: PAGE_LOAD });

  // Only images of a character can start a video: the plain (no-character) one is not offered.
  await page.goto("/create?tab=video");
  const options = page.getByTestId("source-picker").getByTestId("source-option");
  await expect(options.first()).toBeVisible({ timeout: PAGE_LOAD });
  await expect(page.locator('[data-testid="source-option"][data-kind="generation_image"]')).toHaveCount(2);
  await expect(page.locator('[data-testid="source-option"][data-kind="character_photo"]')).toHaveCount(1);
  await expect(page.locator(`[data-testid="source-option"][href*="${g.plain.id}"]`)).toHaveCount(0);
  await page.locator('[data-testid="source-option"][data-kind="generation_image"]').first().click();
  await expect(page).toHaveURL(new RegExp(`tab=video&generationId=${g.done.id}&imageId=`));
  await expect(page.getByTestId("animate-form")).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("source-change").click();
  await expect(page.getByTestId("source-picker")).toBeVisible();

  // The old pages keep working: they open the matching tab with the same source.
  await page.goto(`/videos/new?generationId=${g.done.id}&imageId=00000000-0000-4000-8000-000000000000`);
  await expect(page).toHaveURL(new RegExp(`/create\\?tab=video&generationId=${g.done.id}&imageId=`));
  await expect(page.getByTestId("animate-notice")).toBeVisible({ timeout: PAGE_LOAD });
  await page.goto("/videos/talk");
  await expect(page).toHaveURL(/\/create\?tab=talking$/);
  await expect(page.getByTestId("create-tab-talking")).toHaveAttribute("aria-selected", "true", { timeout: PAGE_LOAD });
  await ctx.close();
});

test("no characters: Create still renders with Nobody picked; How many and Layout reach the request; the card appears", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, N.state, "dark");
  const page = await ctx.newPage();
  await page.goto("/create");
  await expect(page.getByTestId("composer")).toBeVisible({ timeout: PAGE_LOAD });
  await expect(page.getByText("Create a character first")).toHaveCount(0);
  const who = page.getByRole("radiogroup", { name: "Who's in it?" });
  await expect(who.getByRole("radio")).toHaveText(["Nobody", "One photo"]);
  await expect(page.getByTestId("who-nobody")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("composer")).toHaveAttribute("data-subject", "nobody");

  // Nobody has no face to lock: the method override is not offered at all.
  await page.getByTestId("advanced-toggle").click();
  await expect(page.getByTestId("method-picker")).toHaveCount(0);

  await page.getByTestId("num-images-2").click();
  await page.getByLabel("Layout", { exact: true }).selectOption("Wide");
  await page.getByTestId("prompt-input").fill("a lighthouse at dusk, long exposure");
  const [res] = await Promise.all([postedGeneration(page), page.getByTestId("generate-button").click()]);
  const body = res.request().postDataJSON() as Record<string, unknown>;
  expect(body).not.toHaveProperty("characterId");
  expect(body).toMatchObject({ faceMethod: "prompt_only", numImages: 2, settings: { width: 1216, height: 768 } });
  expect(res.status()).toBe(202);
  const gen = (await res.json()) as Generation;
  expect(gen.characterId).toBeNull();
  const c = card(page, gen.id);
  await expect(c).toBeVisible();
  await expect(c.getByTestId("result-pending")).toHaveCount(2);
  await page.request.post(`/api/v1/generations/${gen.id}/cancel`);
  await ctx.close();
});

test("One photo: the photo becomes a character behind the scenes, is checked, then the image is made with it", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const ctx = await themedContext(browser, baseURL!, N.state, "light");
  const page = await ctx.newPage();
  await page.goto("/create?who=photo");
  await expect(page.getByTestId("quick-photo")).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("prompt-input").fill("reading in a sunlit library");
  await expect(page.getByTestId("generate-button")).toBeDisabled();
  await expect(page.getByTestId("composer")).toContainText("Add a photo");
  await page.getByTestId("photo-input").setInputFiles(FIXTURE);
  await expect(page.locator('[data-testid="upload-grid"] li[data-status="ready"]')).toHaveCount(1);
  await expect(page.getByTestId("composer")).toContainText("Confirm consent");
  await page.getByTestId("consent-checkbox").check({ force: true });
  await expect(page.getByTestId("generate-button")).toBeEnabled();

  const created = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/characters" && r.request().method() === "POST" && r.status() !== 409); // 409: same-minute name, retried
  const generated = postedGeneration(page);
  await page.getByTestId("generate-button").click();
  const charRes = await created;
  expect(charRes.status()).toBe(201);
  const charId = (await charRes.json()).id as string;
  await expect(page.getByTestId("quick-photo-status")).toHaveText("Checking the photo…", { timeout: PAGE_LOAD });
  await settle(charId);

  const res = await generated;
  expect(res.status()).toBe(202);
  expect(res.request().postDataJSON()).toMatchObject({ characterId: charId, faceMethod: "instantid" });
  const gen = (await res.json()) as Generation;
  // The quick character is now picked, and its generation is on top.
  await expect(page).toHaveURL(new RegExp(`character=${charId}`));
  await expect(page.getByRole("radiogroup", { name: "Who's in it?" }).getByTestId("character-chip")).toContainText(/Quick photo/);
  await expect(card(page, gen.id)).toBeVisible();
  await page.request.post(`/api/v1/generations/${gen.id}/cancel`);
  await ctx.close();
});

test("One photo: a photo under 256 px is refused in plain words and nothing is generated", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const ctx = await themedContext(browser, baseURL!, N.state, "dark");
  const page = await ctx.newPage();
  let generations = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/v1/generations" && r.method() === "POST") generations++;
  });
  await page.goto("/create?who=photo");
  await expect(page.getByTestId("quick-photo")).toBeVisible({ timeout: PAGE_LOAD });
  await page.getByTestId("photo-input").setInputFiles(FIXTURE);
  await expect(page.locator('[data-testid="upload-grid"] li[data-status="ready"]')).toHaveCount(1);
  await page.getByTestId("consent-checkbox").check({ force: true });
  await page.getByTestId("prompt-input").fill("a portrait");
  const created = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/characters" && r.request().method() === "POST" && r.status() !== 409); // 409: same-minute name, retried
  await page.getByTestId("generate-button").click();
  const charRes = await created;
  expect(charRes.status(), await charRes.text()).toBe(201);
  const charId = (await charRes.json()).id as string;
  await settle(charId, () => ({ status: "rejected", reason: "too_small" }));

  const problem = page.getByTestId("quick-photo-problem");
  await expect(problem).toContainText("Photo too small (at least 256 × 256 px)", { timeout: PAGE_LOAD });
  await expect(problem).toContainText("at least 256 px on each side");
  await expect(page.getByTestId("generate-button")).toBeDisabled(); // pick another photo
  expect(generations).toBe(0);
  // The refused photo's hidden character is removed again.
  await expect.poll(async () => (await page.request.get(`/api/v1/characters/${charId}`)).status()).toBe(404);
  await ctx.close();
});

test("result card: Details is closed by default; 'Took' shows; Make another like this copies the prompt with a NEW seed", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await page.goto(`/create?character=${U.chars[0]}`);
  const c = card(page, g.done.id);
  await expect(c).toBeVisible({ timeout: PAGE_LOAD });
  await expect(c.getByTestId("score-badge").first()).toBeVisible();
  await expect(c.getByTestId("took")).toHaveText(/^\s*Took \S+/);
  const toggle = c.getByTestId("details-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(c.getByTestId("generation-details")).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(c.getByTestId("generation-details")).toBeVisible();
  await expect(c.getByTestId("meta-method")).toContainText("InstantID");
  await expect(c.getByTestId("best-match")).toContainText("0.62");
  await toggle.click();
  await expect(c.getByTestId("generation-details")).toHaveCount(0);

  await expect(c.getByRole("button", { name: "Reuse settings" })).toHaveCount(0);
  await c.getByRole("button", { name: "Make another like this" }).click();
  await expect(page.getByTestId("prompt-input")).toHaveValue("a seeded studio portrait");
  await expect(page.getByTestId("num-images-2")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("advanced-toggle").click();
  await expect(page.getByTestId("seed-input")).toHaveValue("");

  let posted: Record<string, unknown> | null = null;
  const queued = (await (await page.request.get(`/api/v1/generations/${g.done.id}`)).json()) as Generation;
  await page.route(
    (url) => url.pathname === "/api/v1/generations",
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      posted = route.request().postDataJSON();
      await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify(queued) });
    },
  );
  await page.getByTestId("generate-button").click();
  await expect.poll(() => posted).not.toBeNull();
  expect(posted).toMatchObject({ prompt: "a seeded studio portrait", numImages: 2, characterId: U.chars[0] });
  expect(posted).not.toHaveProperty("seed"); // a new random seed, not 4242
  await ctx.close();
});

test("new character page fits one 1440×900 screen; photo tips sit behind a ? next to Photos", async ({ browser, baseURL }) => {
  const ctx = await themedContext(browser, baseURL!, U.state, "light");
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/characters/new");
  await expect(page.getByTestId("character-name-input")).toBeVisible({ timeout: PAGE_LOAD });
  await expect(page.getByTestId("consent-checkbox")).toBeAttached();
  await expect(page.getByTestId("photo-dropzone")).toBeVisible();
  await expect(page.getByText("Consent version", { exact: false })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  expect(overflow, "vertical scroll at 1440x900").toBeLessThanOrEqual(0);
  await expect(page.getByTestId("create-character")).toBeInViewport();

  await expect(page.getByText("Different days and outfits help")).toHaveCount(0);
  await page.getByRole("button", { name: "Photo tips" }).click();
  await expect(page.getByTestId("photo-tips")).toContainText("Different days and outfits help");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("photo-tips")).toHaveCount(0);
  await ctx.close();
});
