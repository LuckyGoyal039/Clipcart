/**
 * "New video from a story" (kind script), the owner's flow: sidebar Videos → New video → paste a story → the cast (a
 * picture and a voice per character) → Generate → the video's page. No worker runs in CI: the AI portraits stay queued
 * until the spec marks them succeeded in the database (with a fixture image, as the worker would), and the video's job
 * is parked at once. Also: a story over 12 minutes is cut with no warning (the video page names the line), and an
 * uploaded image with no free character slot falls back to an AI portrait and says why.
 */
import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { fmtAxe, seriousAxe } from "../leaderboard-hardening/ui/h3-helpers";
import { FIXTURE } from "../support/flow";
import { postCharacter, userIdByEmail } from "../support/seed";
import { cleanupVidUsers, parkJob, trackEmail, vdb, vidEmail } from "../support/videos";
import { PAGE_LOAD, putFixture } from "./ui-support";

test.afterAll(cleanupVidUsers);

type User = { email: string; userId: string };

async function login(page: Page, tag: string): Promise<User> {
  const email = vidEmail(tag);
  trackEmail(email);
  const r = await page.request.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Script UI" } });
  expect(r.status(), await r.text()).toBe(200);
  return { email, userId: await userIdByEmail(email) };
}

async function axeClean(page: Page, label: string) {
  const v = await seriousAxe(page);
  expect(v, `${label}\n${fmtAxe(v)}`).toEqual([]);
}

/** What the worker does for a prompt_only portrait: one image (and its thumbnail) under u/{user}/gen/{id}/, succeeded. */
async function finishPortrait(userId: string, generationId: string): Promise<string> {
  const key = `u/${userId}/gen/${generationId}/0.webp`;
  const thumb = `u/${userId}/gen/${generationId}/0-thumb.webp`;
  await putFixture(key);
  await putFixture(thumb);
  const sql = vdb();
  await sql`update jobs set run_after = now() + interval '1 day' where status = 'waiting' and payload->>'generationId' = ${generationId}`;
  const [img] = await sql<{ id: string }[]>`
    insert into generation_images (generation_id, position, seed, storage_key, thumb_key, width, height, face_detected, arcface_score)
    values (${generationId}, 0, 1000, ${key}, ${thumb}, 768, 768, true, null) returning id`;
  await sql`update generations set status = 'succeeded', stage = 'done', progress = 100, started_at = now(), completed_at = now(),
      gpu_type = 'RTX 4050 (local)', run_ms = 60000, cold_start_ms = 0, cost_usd = '0'
    where id = ${generationId} and user_id = ${userId}`;
  return img.id;
}

const STORY = [
  "@ a small café, morning",
  "Anna (a woman in her 30s): You're late again.",
  "Ben (a tall man with a grey beard): The train stopped twice.",
  "Anna smiles and pours the coffee.",
].join("\n");

const row = (page: Page, key: string) => page.locator(`[data-testid="script-cast-row"][data-key="${key}"]`);

test("sidebar → Videos → New video → story → cast (AI portraits, a voice changed) → Generate → the video page", async ({ page }) => {
  const u = await login(page, "script-flow");
  await page.goto("/home");
  const nav = page.getByRole("navigation", { name: "Main" }).first();
  await nav.getByTestId("nav-videos").click();
  await page.waitForURL("**/videos", { timeout: PAGE_LOAD });
  await expect(nav.getByTestId("nav-videos")).toHaveAttribute("aria-current", "page");
  await page.getByTestId("videos-new").click();
  await page.waitForURL("**/videos/new", { timeout: PAGE_LOAD });

  // Write: nothing to do until there is a story; the live line counts scenes and characters.
  await expect(page.getByTestId("script-writer")).toBeVisible({ timeout: PAGE_LOAD });
  await expect(page.getByTestId("script-next")).toBeDisabled();
  await axeClean(page, "/videos/new write");
  await page.getByTestId("script-story").fill(STORY);
  await expect(page.getByTestId("script-estimate")).toHaveText(/^about \d+ s · 3 scenes · 2 characters$/);
  await expect(page.getByTestId("script-narrator")).toBeChecked();
  await page.getByTestId("script-next").click();

  // Cast: a row per speaking character, gender from the description, a default voice each.
  await expect(page.getByTestId("script-cast-row")).toHaveCount(2);
  await expect(page.getByTestId("script-cast-name")).toHaveText(["Anna", "Ben"]);
  await expect(row(page, "anna").getByTestId("script-cast-gender-female")).toHaveAttribute("aria-checked", "true");
  await expect(row(page, "ben").getByTestId("script-cast-gender-male")).toHaveAttribute("aria-checked", "true");
  await expect(row(page, "anna").getByTestId("script-cast-voice")).toHaveValue("en_us_female");
  await expect(row(page, "ben").getByTestId("script-cast-voice")).toHaveValue("en_us_male");
  await row(page, "ben").getByTestId("script-cast-voice").selectOption("en_gb_male");
  await expect(page.getByTestId("script-generate")).toBeDisabled();
  await expect(page.getByTestId("script-cast-missing")).toHaveText("2 characters still need a picture.");

  // One request makes both AI portraits.
  const portraitsReq = page.waitForRequest((r) => r.url().endsWith("/api/v1/videos/script/portraits") && r.method() === "POST");
  const portraitsRes = page.waitForResponse((r) => r.url().endsWith("/api/v1/videos/script/portraits") && r.request().method() === "POST");
  await page.getByTestId("script-portraits-all").click();
  expect((await portraitsReq).postDataJSON()).toEqual({
    cast: [
      { name: "Anna", description: "a woman in her 30s", gender: "female" },
      { name: "Ben", description: "a tall man with a grey beard", gender: "male" },
    ],
  });
  const res = await portraitsRes;
  expect(res.status(), await res.text()).toBe(202);
  const { generations } = (await res.json()) as { generations: { id: string }[] };
  expect(generations).toHaveLength(2);
  await expect(row(page, "anna").getByTestId("script-cast-picture")).toHaveAttribute("data-state", "loading");

  // The worker's part, seeded: both portraits succeed; the rows pick them up on their next poll.
  const images = [await finishPortrait(u.userId, generations[0].id), await finishPortrait(u.userId, generations[1].id)];
  await expect(row(page, "anna")).toHaveAttribute("data-ready", "true", { timeout: 20_000 });
  await expect(row(page, "ben")).toHaveAttribute("data-ready", "true", { timeout: 20_000 });
  await expect(row(page, "anna").getByTestId("script-cast-portrait")).toHaveText("Re-roll");
  await axeClean(page, "/videos/new cast");

  // The draft lives in this browser: a reload comes back to the cast with the portraits and the changed voice.
  await page.reload();
  await expect(row(page, "ben")).toHaveAttribute("data-ready", "true", { timeout: PAGE_LOAD });
  await expect(row(page, "ben").getByTestId("script-cast-voice")).toHaveValue("en_gb_male");

  const req = page.waitForRequest((r) => r.url().endsWith("/api/v1/videos/script") && r.method() === "POST");
  await page.getByTestId("script-generate").click();
  const sent = await req;
  expect(sent.headers()["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  expect(sent.postDataJSON()).toEqual({
    story: STORY,
    cast: [
      { key: "anna", description: "a woman in her 30s", gender: "female", voice: "en_us_female", image: { kind: "generation_image", generationId: generations[0].id, imageId: images[0] } },
      { key: "ben", description: "a tall man with a grey beard", gender: "male", voice: "en_gb_male", image: { kind: "generation_image", generationId: generations[1].id, imageId: images[1] } },
    ],
    narrator: { voice: "en_narrator" },
    aspect: "landscape",
    model: "ltx_2b",
  });

  await page.waitForURL(/\/videos\/[0-9a-f-]{36}$/, { timeout: PAGE_LOAD });
  const videoId = page.url().split("/").pop()!;
  await parkJob(videoId);
  await expect(page.getByTestId("video-kind-badge")).toHaveText("Story");
  await expect(page.getByTestId("script-cast-chip")).toHaveCount(2);
  await expect(page.getByTestId("script-cast-chips")).toContainText("Ben");
  await expect(page.getByTestId("script-cast-chip-narrator")).toBeVisible();
  await expect(page.getByTestId("script-counters")).toBeVisible();
  await expect(page.getByTestId("video-script-text")).toContainText("Anna (a woman in her 30s)");
  await expect(page.getByTestId("video-step-speaking")).toHaveCount(0);
  await expect(page.getByTestId("script-cut-note")).toHaveCount(0);
  await expect(nav.getByTestId("nav-videos")).toHaveAttribute("aria-current", "page");
  await axeClean(page, "script video page");

  // The list: a story (the Story badge takes the status badge's corner once the video is done, as for every kind;
  // queued, it shows the status and the spoken "Story:" prefix), no character name, the story on one line.
  await page.goto("/videos");
  const tile = page.locator(`[data-testid="video-item"][data-video-id="${videoId}"]`);
  await expect(tile).toHaveAttribute("data-status", "queued", { timeout: PAGE_LOAD });
  await expect(tile.getByTestId("video-prompt")).toHaveText(/^Story: @ a small café, morning Anna \(a woman in her 30s\): /);
  await expect(tile).toContainText("Story video");

  // Generate cleared the draft.
  await page.goto("/videos/new");
  await expect(page.getByTestId("script-story")).toHaveValue("", { timeout: PAGE_LOAD });
});

test("a story longer than 12 minutes: the estimate stops at 12 min with no warning; the video page names the cut line", async ({ page }) => {
  await login(page, "script-cut");
  await page.goto("/videos/new");
  // Nobody speaks: all narration, no pictures to make. 200 action lines of 5 s each is far past 12 minutes.
  const story = Array.from({ length: 200 }, (_, i) => `The lighthouse beam sweeps across the dark sea, turn ${i + 1}.`).join("\n");
  await page.getByTestId("script-story").fill(story);
  // Up to the 12-minute cap (the last scene that fits may end a few seconds short of 12:00), never above it.
  await expect(page.getByTestId("script-estimate")).toHaveText(/^about (11 min \d+ s|12 min) · \d+ scenes · 0 characters$/);
  // No warning in the writer (the page-wide getByRole("alert") would also match Next.js's empty route announcer).
  await expect(page.getByTestId("script-writer").getByRole("alert")).toHaveCount(0);
  await expect(page.getByTestId("script-narrator")).toBeDisabled();
  await page.getByTestId("script-next").click();
  await expect(page.getByTestId("script-cast-none")).toBeVisible();
  await page.getByTestId("script-generate").click();
  await page.waitForURL(/\/videos\/[0-9a-f-]{36}$/, { timeout: PAGE_LOAD });
  await parkJob(page.url().split("/").pop()!);
  await expect(page.getByTestId("script-cut-note")).toHaveText(/^Story cut at line \d+ \(12-minute limit\)$/);
});

test("an image with no free character slot: the row says so and offers an AI portrait instead", async ({ page }) => {
  const u = await login(page, "script-slots");
  for (let i = 1; i <= 5; i++) await postCharacter(page.request, `Slot ${i}`);
  expect(u.userId).toBeTruthy();
  await page.goto("/videos/new");
  await page.getByTestId("script-story").fill("Anna (a woman with short hair): Hello there.");
  await page.getByTestId("script-image-input").setInputFiles({ name: "Anna.webp", mimeType: "image/webp", buffer: fs.readFileSync(FIXTURE) });
  await expect(page.getByTestId("script-next")).toBeDisabled();
  await page.getByTestId("script-consent").check();
  await expect(page.getByTestId("script-next")).toBeEnabled({ timeout: 20_000 });
  await page.getByTestId("script-next").click();
  await expect(row(page, "anna").getByTestId("script-cast-notice")).toContainText("No free character slot — use an AI portrait", { timeout: 30_000 });
  await expect(row(page, "anna").getByTestId("script-cast-source-ai")).toHaveAttribute("aria-checked", "true");
  await expect(row(page, "anna").getByTestId("script-cast-portrait")).toHaveText("Make portrait");
  // No "Anna (story)" character was made.
  const [n] = await vdb()<{ n: number }[]>`select count(*)::int as n from characters where user_id = ${u.userId}`;
  expect(n.n).toBe(5);
});
