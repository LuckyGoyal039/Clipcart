/**
 * Talking video UI end to end (project `videos-ui`, branded Edge: Playwright's bundled Chromium cannot play H.264).
 * Make a photo talk, watch it queue with the "Making the voice" step, run the REAL talking worker for that one job
 * with the CPU placeholders (tones + audiopulse; support/talking.ts), then play it UNMUTED and check that audio was
 * decoded. Needs a server with TALKING_ENABLED=true and VIDEO_ENABLED=true and a DB with 0008_talking_videos.
 * Users are e2e-v4-*; jobs are parked right after the submit and only runTalkingWorker un-parks them.
 */
import { expect, test, type Page } from "@playwright/test";
import { characterIdFromUrl } from "../support/fake-analyzer";
import { createCharacter, signUp } from "../support/flow";
import { cleanupTalkUsers, runTalkingWorker, trackV4Email, v4Email } from "../support/talking";
import { jobOf, parkJob, vdb, type VidUser } from "../support/videos";

test.afterAll(cleanupTalkUsers);
// Lets a test call play() with sound without a user gesture (harmless for the other specs in this project).
test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

async function setup(page: Page, tag: string): Promise<VidUser> {
  const email = v4Email(tag);
  trackV4Email(email);
  await signUp(page, email);
  await createCharacter(page, `Talk ${tag}`);
  const charId = characterIdFromUrl(page);
  const [row] = await vdb()<{ user_id: string; photo_id: string }[]>`
    select c.user_id, p.id as photo_id from characters c join character_photos p on p.character_id = c.id
     where c.id = ${charId} and p.status = 'accepted' limit 1`;
  return { email, ctx: page.request, userId: row.user_id, charId, photoId: row.photo_id };
}

async function submit(page: Page): Promise<string> {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/videos/talking") && r.request().method() === "POST"),
    page.getByTestId("talk-submit").click(),
  ]);
  expect([200, 202]).toContain(res.status());
  const id = (await res.json()).id as string;
  await parkJob(id);
  return id;
}

test("make a photo talk: queued with a voice step -> real worker -> plays with sound -> transcript -> delete", async ({ page }) => {
  const u = await setup(page, "flow");
  await page.goto(`/characters/${u.charId}`);
  const talk = page.getByTestId("photo-talk").first();
  await expect(talk).toHaveAccessibleName("Make this photo talk");
  await talk.click();
  await expect(page.getByTestId("talk-form")).toBeVisible();

  const script = "Hello there! I am a talking photo. \u{1F600}";
  await page.getByTestId("talk-script").fill(script);
  await expect(page.getByTestId("talk-count")).toHaveText(`${[...script].length} / 2500`);
  await page.getByTestId("voice-option-en_us_male").check();
  await page.getByTestId("talk-aspect-square").click();
  const id = await submit(page);

  await page.waitForURL(`**/videos/${id}`);
  await expect(page.getByTestId("video-progress")).toHaveAttribute("data-status", "queued");
  await expect(page.getByTestId("video-step-speaking")).toHaveText(/Making the voice/);
  await expect(page.getByTestId("video-transcript")).toHaveText(script);

  const run = await runTalkingWorker((await jobOf(id))!.id);
  expect(run.code, run.tail).toBe(0);
  await expect(page.getByTestId("video-detail")).toHaveAttribute("data-status", "succeeded", { timeout: 30_000 });

  const player = page.getByTestId("video-player");
  await expect(player).toHaveAccessibleName("Talking video");
  const transcriptId = await page.getByTestId("video-transcript").getAttribute("id");
  await expect(player).toHaveAttribute("aria-describedby", transcriptId!);
  expect(await player.evaluate((v: HTMLVideoElement) => v.muted)).toBe(false);
  await player.evaluate((v: HTMLVideoElement) => v.play());
  await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(1);
  expect(await player.evaluate((v: HTMLVideoElement) => v.muted)).toBe(false);
  // Chromium's own counter of decoded audio bytes: proof that the clip carries a real audio track.
  await expect
    .poll(() => player.evaluate((v: HTMLVideoElement) => (v as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount ?? 0))
    .toBeGreaterThan(0);
  const [{ audio_duration_ms }] = await vdb()<{ audio_duration_ms: number }[]>`select audio_duration_ms from videos where id = ${id}`;
  const duration = await player.evaluate((v: HTMLVideoElement) => v.duration);
  expect(Math.abs(duration * 1000 - audio_duration_ms)).toBeLessThan(200);
  await expect(page.getByText("Male", { exact: true })).toBeVisible();

  await page.getByTestId("video-delete").click();
  await page.getByTestId("video-delete-confirm").getByRole("button", { name: "Delete" }).click();
  await page.waitForURL("**/videos");
});

test("markup in a script is shown as text and never becomes an element", async ({ page }) => {
  const u = await setup(page, "xss");
  let dialogs = 0;
  page.on("dialog", (d) => {
    dialogs += 1;
    void d.dismiss();
  });
  await page.goto(`/videos/talk?characterId=${u.charId}&photoId=${u.photoId}`);
  const script = "<b>hi</b><img src=x onerror=alert(1)>";
  await page.getByTestId("talk-script").fill(script);
  const id = await submit(page);
  await page.waitForURL(`**/videos/${id}`);
  const t = page.getByTestId("video-transcript");
  await expect(t).toHaveText(script);
  expect(await t.evaluate((el) => el.querySelectorAll("b, img").length)).toBe(0);
  expect(dialogs).toBe(0);
});

test("non-English scripts are refused in the form before anything is sent", async ({ page }) => {
  const u = await setup(page, "lang");
  await page.goto(`/videos/talk?characterId=${u.charId}&photoId=${u.photoId}`);
  await page.getByTestId("talk-script").fill("Hello مرحبا");
  await expect(page.getByText("English only for now with this voice")).toBeVisible();
  await expect(page.getByTestId("talk-submit")).toBeDisabled();
  // 2499 emoji + "a" is 2500 code points (allowed); one more emoji is 2501 (blocked)
  await page.getByTestId("talk-script").fill("\u{1F600}".repeat(2499) + "a");
  await expect(page.getByTestId("talk-submit")).toBeEnabled();
  await page.getByTestId("talk-script").press("End");
  await page.keyboard.type("\u{1F600}");
  await expect(page.getByTestId("talk-submit")).toBeDisabled();
});

test("a double click on Make it talk queues one video", async ({ page }) => {
  const u = await setup(page, "dbl");
  await page.goto(`/videos/talk?characterId=${u.charId}&photoId=${u.photoId}`);
  await page.getByTestId("talk-script").fill("Just one, please.");
  const posts: number[] = [];
  page.on("response", (r) => {
    if (r.url().endsWith("/api/v1/videos/talking") && r.request().method() === "POST") posts.push(r.status());
  });
  await page.getByTestId("talk-submit").dblclick();
  await page.waitForURL(/\/videos\/[0-9a-f-]{36}$/);
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId} and kind = 'talking'`;
  expect(n).toBe(1);
  const [v] = await vdb()<{ id: string }[]>`select id from videos where user_id = ${u.userId}`;
  await parkJob(v.id);
});
