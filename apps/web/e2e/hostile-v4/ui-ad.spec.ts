/**
 * "Create an ad" (/ad), in the talking-ui project (CI: Chromium, TALKING_ENABLED=true, no worker). The page builds the
 * script from templates, lets the user edit it, and posts the EXISTING /api/v1/videos/talking. Every job is parked
 * right after the 202 and the video is canceled at the end: nothing ever runs.
 */
import { expect, test, type Page } from "@playwright/test";
import { addReferencePhoto, postCharacter, userIdByEmail } from "../support/seed";
import { parkJob, seedImage, type VidUser } from "../support/videos";
import { cleanupHv4Users, hv4Email, trackHv4Email } from "./support";

test.afterAll(cleanupHv4Users);

async function signUp(page: Page, tag: string): Promise<string> {
  const email = hv4Email(`ad-${tag}`);
  trackHv4Email(email);
  const r = await page.request.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Ad Tester" } });
  expect(r.status(), await r.text()).toBe(200);
  return email;
}

async function login(page: Page, tag: string): Promise<VidUser> {
  const email = await signUp(page, tag);
  const charId = await postCharacter(page.request, `Ad ${tag}`);
  const userId = await userIdByEmail(email);
  const photoId = await addReferencePhoto(userId, charId);
  return { email, ctx: page.request, userId, charId, photoId };
}

const talkingPosts = (page: Page) => {
  const bodies: Record<string, unknown>[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/v1/videos/talking") && r.method() === "POST") bodies.push(r.postDataJSON());
  });
  return bodies;
};

async function fillAd(page: Page, f: { product: string; points: string[]; cta?: string }) {
  await page.getByTestId("ad-product").fill(f.product);
  for (const [i, p] of f.points.entries()) await page.getByTestId(`ad-point-${i + 1}`).fill(p);
  if (f.cta !== undefined) await page.getByTestId("ad-cta").fill(f.cta);
}

test("builds the script from the fields, keeps the user's edits, posts the talking API and opens the video", async ({ page }) => {
  const u = await login(page, "flow");
  const posts = talkingPosts(page);
  await page.goto("/ad");
  await expect(page.getByTestId("ad-form")).toBeVisible();
  await expect(page.getByTestId("ad-submit")).toBeDisabled();
  await expect(page.getByTestId("ad-aspect-portrait")).toHaveAttribute("aria-checked", "true");

  // The presenter: the character's accepted photo, from the picker.
  await page.getByTestId("ad-presenter-choose").click();
  const dialog = page.getByTestId("end-picker");
  await expect(dialog).toContainText("Choose the presenter");
  await dialog.locator(`[data-testid="end-picker-item"][data-id="${u.photoId}"]`).click();
  await expect(page.getByTestId("ad-presenter")).toBeVisible();

  await fillAd(page, { product: "Sunny Socks", points: ["Soft as a cloud", "warm all winter...", "Machine washable"], cta: "Order now" });
  await page.getByTestId("ad-tone-excited").click();
  const script = page.getByTestId("ad-script");
  const excited = await script.inputValue();
  expect(excited).toContain("Sunny Socks");
  expect(excited).toContain("Soft as a cloud! Warm all winter! Machine washable!");
  expect(excited).toMatch(/Order now!$/);
  await expect(page.getByTestId("ad-count")).toHaveText(`${[...excited].length} / 2500`);
  await expect(page.getByTestId("ad-form")).toContainText(/You can edit the words\. About \d+ s\./);

  // Deterministic: another tone and back gives the same words.
  await page.getByTestId("ad-tone-professional").click();
  const professional = await script.inputValue();
  expect(professional).not.toBe(excited);
  expect(professional).toMatch(/Order now\.$/);
  await page.getByTestId("ad-tone-excited").click();
  await expect(script).toHaveValue(excited);

  // Edits stick: a later field change does not overwrite them, until Rebuild.
  const edited = `${excited} See you soon.`;
  await script.fill(edited);
  await page.getByTestId("ad-cta").fill("Buy one today");
  await expect(script).toHaveValue(edited);
  await page.getByTestId("ad-script-rebuild").click();
  await expect(script).toHaveValue(/Buy one today!$/);
  await script.fill(edited);

  await page.getByTestId("voice-option-en_us_male").check();
  await expect(page.getByTestId("ad-submit")).toBeEnabled();
  const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/v1/videos/talking")), page.getByTestId("ad-submit").click()]);
  expect(res.status(), await res.text()).toBe(202);
  const id = (await res.json()).id as string;
  await parkJob(id);
  expect(posts).toEqual([{ source: { kind: "character_photo", photoId: u.photoId }, script: edited, voice: "en_us_male", aspect: "portrait" }]);

  await page.waitForURL(`**/videos/${id}`);
  // The words show under the player as the video's script (the caption block of every talking video).
  await expect(page.getByTestId("video-transcript")).toHaveText(edited);
  await page.request.post(`/api/v1/videos/${id}/cancel`);
});

test("a generated image can present; non-English fields block the button and nothing is sent", async ({ page }) => {
  const u = await login(page, "gen");
  const img = await seedImage(u, "ad presenter portrait");
  const posts = talkingPosts(page);
  await page.goto("/ad");
  await page.getByTestId("ad-presenter-choose").click();
  await page.getByTestId("end-picker-tab-generated").click();
  await page.locator(`[data-testid="end-picker-item"][data-id="${img.imageId}"]`).click();
  await expect(page.getByTestId("ad-presenter")).toBeVisible();

  await fillAd(page, { product: "Chai Time", points: ["Fresh every morning", "नमस्ते"] });
  await expect(page.getByTestId("ad-form")).toContainText("English only for now with this voice");
  await expect(page.getByTestId("ad-submit")).toBeDisabled();
  await page.getByTestId("ad-submit").click({ force: true }).catch(() => {});
  await page.waitForTimeout(300);
  expect(posts).toHaveLength(0);

  await page.getByTestId("ad-point-2").fill("Made with real spices");
  const script = await page.getByTestId("ad-script").inputValue();
  expect(script).toMatch(/Try it today!$/); // the default call to action
  await page.getByTestId("ad-aspect-square").click();
  const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/v1/videos/talking")), page.getByTestId("ad-submit").click()]);
  expect(res.status(), await res.text()).toBe(202);
  const id = (await res.json()).id as string;
  await parkJob(id);
  expect(posts).toEqual([{ source: { kind: "generation_image", imageId: img.imageId }, script, voice: "en_us_female", aspect: "square" }]);
  await page.waitForURL(`**/videos/${id}`);
  await page.request.post(`/api/v1/videos/${id}/cancel`);
});

test("no character yet: the page says to add one; home and the videos page link to /ad", async ({ page }) => {
  await signUp(page, "empty");
  await page.goto("/home");
  await expect(page.getByTestId("use-case-ad")).toHaveAttribute("href", "/ad");
  await expect(page.getByTestId("use-case-ad")).toHaveAttribute("data-ready", "true");
  await page.goto("/videos");
  await page.getByTestId("videos-create-ad").click();
  await page.waitForURL("**/ad");
  await expect(page.getByTestId("ad-no-character")).toBeVisible();
  await expect(page.getByTestId("ad-form")).toHaveCount(0);
});
