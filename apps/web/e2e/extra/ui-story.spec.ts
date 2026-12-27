/**
 * Story page (long story), two steps. Write: the story text is parsed live (sequences, "@" places, problems), the
 * look and the voiceover. Storyboard: one keyframe per scene line (POST /api/v1/packs/storyboard, exact payload), the
 * draft survives a reload, re-roll a card (POST /api/v1/generations), use one of your images for a card, seam
 * pickers with sequence defaults (Continue off across sequences), the speech-too-long warning, then Make video with
 * the exact payload, and the video page (Scenes, the coherency card for a seeded report). No worker runs in CI: the
 * keyframes stay queued, the cards use seeded images, and the story's job is parked at once.
 */
import { expect, test, type Page } from "@playwright/test";
import { addReferencePhoto, postCharacter, userIdByEmail } from "../support/seed";
import { cleanupVidUsers, parkJob, seedImage, trackEmail, vdb, vidEmail, type VidUser } from "../support/videos";

test.afterAll(cleanupVidUsers);

async function login(page: Page, tag: string, opts: { photo?: boolean } = {}): Promise<VidUser> {
  const email = vidEmail(tag);
  trackEmail(email);
  const r = await page.request.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Story UI" } });
  expect(r.status(), await r.text()).toBe(200);
  const charId = await postCharacter(page.request, `Story ${tag}`);
  const userId = await userIdByEmail(email);
  const photoId = opts.photo === false ? "" : await addReferencePhoto(userId, charId);
  return { email, ctx: page.request, userId, charId, photoId };
}

const card = (page: Page, i: number) => page.getByTestId("story-card").nth(i);
const seam = (page: Page, i: number) => page.getByTestId("story-seam").nth(i);

async function pickMine(page: Page, i: number, imageId: string) {
  await card(page, i).getByTestId("story-card-pick").click();
  const dialog = page.getByTestId("story-picker");
  await expect(dialog).toBeVisible();
  await dialog.locator(`[data-testid="story-picker-item"][data-id="${imageId}"]`).click();
  await expect(dialog).toBeHidden();
  await expect(card(page, i)).toHaveAttribute("data-ready", "true");
}

const TEXT = ["@ a small kitchen", "She pours coffee", "She reads a letter", "", "@ a rainy street", "She runs home"].join("\n");

test("Write: the text is parsed live; problems name their line; nothing to make until it is valid", async ({ page }) => {
  await login(page, "story-write");
  await page.goto("/story");
  await expect(page.getByTestId("story-writer")).toBeVisible();
  await expect(page.getByTestId("story-make-storyboard")).toBeDisabled();
  await expect(page.getByTestId("story-use-existing")).toBeDisabled();

  await page.getByTestId("story-text").fill("She pours coffee\n@ too late\nShe smiles");
  await expect(page.getByTestId("story-text-problem")).toHaveText(["Line 2: Put the @ place line first in its sequence (after a blank line)."]);
  await expect(page.getByTestId("story-make-storyboard")).toBeDisabled();

  await page.getByTestId("story-text").fill(TEXT);
  await expect(page.getByTestId("story-text-problem")).toHaveCount(0);
  await expect(page.getByTestId("story-text-summary")).toHaveText("2 sequences · 3 scenes · about 14 s");
  await expect(page.getByTestId("story-make-storyboard")).toBeEnabled();
  await expect(page.getByTestId("story-make-storyboard")).toContainText("Make storyboard (3 images)");
  // The default style pushes no stillness.
  await expect(page.getByTestId("story-style")).toHaveValue("cinematic, natural light, consistent colours");
});

test("storyboard, re-roll, my images, seams, voiceover warning, Make video: exact payloads, then the video page", async ({ page }) => {
  const u = await login(page, "story-board");
  const imgs = [await seedImage(u, "kitchen 1"), await seedImage(u, "kitchen 2"), await seedImage(u, "street")];
  await page.goto("/story");
  await page.getByTestId("story-text").fill(TEXT);
  await page.getByTestId("story-outfit").fill("a red coat");
  await page.getByTestId("story-aspect-landscape").click();

  const boardReq = page.waitForRequest((r) => r.url().endsWith("/api/v1/packs/storyboard") && r.method() === "POST");
  await page.getByTestId("story-make-storyboard").click();
  expect((await boardReq).postDataJSON()).toEqual({
    characterId: u.charId,
    layout: "landscape",
    scenes: [
      { line: "She pours coffee", place: "a small kitchen", seq: 0 },
      { line: "She reads a letter", place: "a small kitchen", seq: 0 },
      { line: "She runs home", place: "a rainy street", seq: 1 },
    ],
    look: { style: "cinematic, natural light, consistent colours", outfit: "a red coat" },
  });
  await expect(page.getByTestId("storyboard")).toBeVisible();
  await expect(page.getByTestId("story-card")).toHaveCount(3);
  await expect(page.getByTestId("story-sequence")).toHaveText(["Sequence 1 · a small kitchen", "Sequence 2 · a rainy street"]);
  // No worker: every keyframe is still being made, so nothing can be sent yet.
  await expect(page.getByTestId("story-card-frame").first()).toHaveAttribute("data-state", "loading");
  await expect(page.getByTestId("story-submit")).toBeDisabled();
  await expect(page.getByTestId("story-missing")).toHaveText("3 scenes still need a keyframe.");

  // The draft lives in this browser: a reload comes back to the storyboard.
  await page.reload();
  await expect(page.getByTestId("story-card")).toHaveCount(3);

  // Seams: cut inside a sequence, dissolve between sequences; Continue is off across them.
  await expect(seam(page, 0)).toHaveAttribute("data-value", "cut");
  await expect(seam(page, 1)).toHaveAttribute("data-value", "dissolve");
  await expect(seam(page, 1).getByTestId("story-seam-continue")).toBeDisabled();
  await seam(page, 0).getByTestId("story-seam-continue").click();
  await expect(seam(page, 0)).toHaveAttribute("data-value", "continue");

  // Re-roll card 1: one more keyframe candidate, from the storyboard keyframe's own prompt.
  const rerollReq = page.waitForRequest((r) => r.url().endsWith("/api/v1/generations") && r.method() === "POST");
  await card(page, 0).getByTestId("story-card-reroll").click();
  const reroll = (await rerollReq).postDataJSON();
  expect(reroll).toMatchObject({ characterId: u.charId, numImages: 1, prompt: "She pours coffee, a small kitchen, a red coat, cinematic, natural light, consistent colours" });
  await expect(card(page, 0).getByTestId("story-candidate")).toHaveCount(2);

  // Use my own images for every card.
  for (const [i, im] of imgs.entries()) await pickMine(page, i, im.imageId);
  await card(page, 1).getByTestId("story-card-motion").fill("she reads the letter and gasps");
  await card(page, 2).getByTestId("story-card-camera").selectOption("dolly_in");
  await expect(page.getByTestId("story-estimate")).toContainText("3 scenes · 2 sequences");
  await expect(page.getByTestId("story-estimate")).toContainText("about 14 s");
  await expect(page.getByTestId("story-submit")).toBeEnabled();

  // A voiceover longer than the story warns (it is not refused).
  await page.getByTestId("story-back").click();
  const script = "Ada wakes early, makes coffee and reads a letter from her sister. ".repeat(4).trim();
  await page.getByTestId("story-script").fill(script);
  await page.getByTestId("voice-option-en_us_male").click();
  await expect(page.getByTestId("story-speech-warning")).toBeVisible();
  await page.getByTestId("story-back-to-board").click();
  await expect(page.getByTestId("story-speech-warning")).toBeVisible();

  const req = page.waitForRequest((r) => r.url().endsWith("/api/v1/videos/story") && r.method() === "POST");
  await page.getByTestId("story-submit").click();
  expect((await req).postDataJSON()).toEqual({
    scenes: [
      { imageId: imgs[0].imageId, motion: "She pours coffee", camera: "auto", seq: 0, join: "cut", place: "a small kitchen" },
      { imageId: imgs[1].imageId, motion: "she reads the letter and gasps", camera: "auto", seq: 0, join: "continue", place: "a small kitchen" },
      { imageId: imgs[2].imageId, motion: "She runs home", camera: "dolly_in", seq: 1, join: "dissolve", place: "a rainy street" },
    ],
    look: { style: "cinematic, natural light, consistent colours", outfit: "a red coat" },
    aspect: "landscape",
    script,
    voice: "en_us_male",
  });

  await page.waitForURL(/\/videos\/[0-9a-f-]{36}$/);
  const videoId = page.url().split("/").pop()!;
  await parkJob(videoId);
  await expect(page.getByTestId("video-kind-badge")).toHaveText("Story");
  await expect(page.getByTestId("video-story-scene")).toHaveCount(3);
  await expect(page.getByTestId("video-story-scenes")).toContainText("a rainy street");
  await expect(page.getByTestId("story-coherency")).toHaveCount(0);

  // The worker's report (seeded): the coherency card shows the score, its band and the weak / fallback counts.
  const coherency = {
    v: 1,
    score: 64,
    identity: 0.58,
    weak: 2,
    scenes: [
      { status: "ok", tries: 1, face: 0.6, flicker: 0.01, frozen: false, black: false, join: "cut", seam: null },
      { status: "weak", tries: 2, face: 0.4, flicker: 0.03, frozen: false, black: false, join: "continue", seam: 3.2 },
      { status: "fallback", tries: 3, face: null, flicker: 0, frozen: false, black: false, join: "dissolve", seam: 9.9 },
    ],
  };
  await vdb()`update videos set coherency = ${vdb().json(coherency)} where id = ${videoId}`;
  await page.reload();
  await expect(page.getByTestId("story-coherency")).toHaveAttribute("data-band", "Fair");
  await expect(page.getByTestId("story-coherency-score")).toHaveText("64");
  await expect(page.getByTestId("story-coherency-counts")).toContainText("1 weak · 1 fallback");

  // The draft was cleared by the successful Make.
  await page.goto("/story");
  await expect(page.getByTestId("story-writer")).toBeVisible();
  await expect(page.getByTestId("story-text")).toHaveValue("");
});
