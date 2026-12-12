/**
 * Story page (story mode): build a story from the user's character images (pick, motion, camera, add, move up,
 * remove, voiceover), submit, land on /videos/<id> with the scenes shown, and see the Story label in the list. The
 * job is parked at once (no worker runs in CI).
 */
import { expect, test, type Page } from "@playwright/test";
import { postCharacter, userIdByEmail } from "../support/seed";
import { cleanupVidUsers, parkJob, seedImage, trackEmail, vdb, vidEmail, type VidUser } from "../support/videos";

test.afterAll(cleanupVidUsers);

async function login(page: Page, tag: string): Promise<VidUser> {
  const email = vidEmail(tag);
  trackEmail(email);
  const r = await page.request.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Story UI" } });
  expect(r.status(), await r.text()).toBe(200);
  const charId = await postCharacter(page.request, `Story ${tag}`);
  const userId = await userIdByEmail(email);
  return { email, ctx: page.request, userId, charId, photoId: "" };
}

const scene = (page: Page, i: number) => page.getByTestId("story-scene").nth(i);

async function pick(page: Page, i: number, imageId: string) {
  await scene(page, i).getByTestId("story-scene-pick").click();
  const dialog = page.getByTestId("story-picker");
  await expect(dialog).toBeVisible();
  await dialog.locator(`[data-testid="story-picker-item"][data-id="${imageId}"]`).click();
  await expect(dialog).toBeHidden();
}

test("no images of a character yet: the picker says so and the button stays off", async ({ page }) => {
  await login(page, "story-empty");
  await page.goto("/story");
  await expect(page.getByTestId("story-form")).toBeVisible();
  await expect(page.getByTestId("story-scene")).toHaveCount(2);
  await expect(page.getByTestId("story-submit")).toBeDisabled();
  await scene(page, 0).getByTestId("story-scene-pick").click();
  await expect(page.getByTestId("story-picker-empty")).toBeVisible();
});

test("build, reorder and remove scenes, add a voiceover, submit: exact payload, then the story's page and tile", async ({ page }) => {
  const u = await login(page, "story-build");
  const imgs = [await seedImage(u, "first"), await seedImage(u, "second"), await seedImage(u, "third")];
  await page.goto("/story");
  await expect(page.getByTestId("story-form")).toBeVisible();
  await expect(page.getByTestId("story-estimate")).toContainText("2 scenes · about 8 s");
  await expect(scene(page, 0).getByTestId("story-scene-remove")).toBeDisabled();
  await expect(scene(page, 0).getByTestId("story-scene-up")).toBeDisabled();

  await pick(page, 0, imgs[0].imageId);
  await scene(page, 0).getByTestId("story-scene-motion").fill("she opens her eyes");
  await scene(page, 0).getByTestId("story-scene-camera").selectOption("dolly_in");
  await pick(page, 1, imgs[1].imageId);
  await scene(page, 1).getByTestId("story-scene-motion").fill("walking to the park");
  await expect(page.getByTestId("story-submit")).toBeEnabled();

  await page.getByTestId("story-add-scene").click();
  await expect(page.getByTestId("story-scene")).toHaveCount(3);
  await expect(page.getByTestId("story-estimate")).toContainText("3 scenes · about 12 s");
  await expect(page.getByTestId("story-submit")).toBeDisabled(); // scene 3 has no image yet
  await pick(page, 2, imgs[2].imageId);
  await scene(page, 2).getByTestId("story-scene-motion").fill("the sun comes up");

  // Move scene 3 up: it becomes scene 2 (its inputs move with it).
  await scene(page, 2).getByTestId("story-scene-up").click();
  await expect(scene(page, 1).getByTestId("story-scene-motion")).toHaveValue("the sun comes up");
  await expect(scene(page, 2).getByTestId("story-scene-motion")).toHaveValue("walking to the park");
  // Remove the last scene: back to 2, and removing is off again.
  await scene(page, 2).getByTestId("story-scene-remove").click();
  await expect(page.getByTestId("story-scene")).toHaveCount(2);
  await expect(scene(page, 1).getByTestId("story-scene-remove")).toBeDisabled();

  // A voiceover shows the voice picker.
  await expect(page.getByTestId("talk-voice")).toHaveCount(0);
  await page.getByTestId("story-script").fill("Ada wakes early and watches the sunrise.");
  await expect(page.getByTestId("talk-voice")).toBeVisible();
  await page.getByTestId("voice-option-en_us_male").click();

  const req = page.waitForRequest((r) => r.url().endsWith("/api/v1/videos/story") && r.method() === "POST");
  await page.getByTestId("story-submit").click();
  const body = (await req).postDataJSON();
  expect(body).toEqual({
    scenes: [
      { imageId: imgs[0].imageId, motion: "she opens her eyes", camera: "dolly_in" },
      { imageId: imgs[2].imageId, motion: "the sun comes up", camera: "auto" },
    ],
    aspect: "source",
    script: "Ada wakes early and watches the sunrise.",
    voice: "en_us_male",
  });

  await page.waitForURL(/\/videos\/[0-9a-f-]{36}$/);
  const videoId = page.url().split("/").pop()!;
  await parkJob(videoId);
  const [job] = await vdb()<{ type: string }[]>`select type from jobs where payload->>'videoId' = ${videoId}`;
  expect(job.type).toBe("generate_story");

  await expect(page.getByTestId("video-kind-badge")).toHaveText("Story");
  await expect(page.getByTestId("video-story-scene")).toHaveCount(2);
  await expect(page.getByTestId("video-story-scenes")).toContainText("she opens her eyes");
  await expect(page.getByTestId("video-story-scenes")).toContainText("Dolly in");
  await expect(page.getByTestId("video-transcript")).toHaveText("Ada wakes early and watches the sunrise.");

  await page.goto("/videos");
  const tile = page.locator(`[data-testid="video-item"][data-video-id="${videoId}"]`);
  await expect(tile).toBeVisible();
  await expect(tile.getByTestId("video-prompt")).toContainText("Story:");
});
