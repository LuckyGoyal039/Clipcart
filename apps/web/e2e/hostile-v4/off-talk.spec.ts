/**
 * Hostile V4, server started with TALKING_ENABLED off (VIDEO_ENABLED and GENERATION_ENABLED on).
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { addReferencePhoto, postCharacter, userIdByEmail } from "../support/seed";
import { parkJob, seedImage, vdb } from "../support/videos";
import { cleanupHv4Users, hv4Email, trackHv4Email } from "./support";

test.afterAll(cleanupHv4Users);

test("TALKING off: 503 TALKING_DISABLED (even with a replayed key), no Make it talk anywhere, the page explains, old talking videos still show, animate still works", async ({ page }) => {
  const email = hv4Email("off");
  trackHv4Email(email);
  expect((await page.request.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "HV4 Off" } })).status()).toBe(200);
  const charId = await postCharacter(page.request, "HV4 Off");
  const userId = await userIdByEmail(email);
  const photoId = await addReferencePhoto(userId, charId);

  const body = { source: { kind: "character_photo", photoId }, script: "Hello there", voice: "en_us_female" };
  await expectProblem(await page.request.post("/api/v1/videos/talking", { data: body }), 503, "TALKING_DISABLED");
  // A bad body is still 503 first (the switch is checked before the body), and no row is made.
  expect((await page.request.post("/api/v1/videos/talking", { data: { nope: 1 } })).status()).toBe(503);
  // Seed an existing talking video (made while it was on) with a key: a replay must not bypass the switch with a new row.
  const vid = randomUUID();
  const key = randomUUID();
  await vdb()`insert into videos (id, user_id, character_id, source_kind, source_photo_id, source_storage_key, prompt, duration_s, motion, aspect, seed, status, stage, progress, kind, voice, idempotency_key, error_code, error_message, completed_at)
    values (${vid}, ${userId}, ${charId}, 'character_photo', ${photoId}, 'x', 'Old talking words', 3, 'auto', 'source', 1, 'failed', 'queued', 0, 'talking', 'en_us_male', ${key}, 'NO_SPEECH', 'The voice could not read this script. Use words in English.', now())`;
  await expectProblem(await page.request.post("/api/v1/videos/talking", { data: body, headers: { "Idempotency-Key": key } }), 503, "TALKING_DISABLED");
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${userId}`;
  expect(n).toBe(1);

  await page.goto("/videos/talk");
  await expect(page.getByTestId("talking-off")).toBeVisible();
  await page.goto(`/videos/talk?characterId=${charId}&photoId=${photoId}`);
  await expect(page.getByTestId("talking-off")).toBeVisible();
  await expect(page.getByTestId("talk-form")).toHaveCount(0);
  await page.goto(`/characters/${charId}`);
  await expect(page.getByTestId("photo-animate").first()).toBeVisible();
  await expect(page.getByTestId("photo-talk")).toHaveCount(0);
  const { generationId } = await seedImage({ email, ctx: page.request, userId, charId, photoId });
  await page.goto(`/generations/${generationId}`);
  await expect(page.getByTestId("animate-image")).toBeVisible();
  await expect(page.getByTestId("talk-image")).toHaveCount(0);
  // Old talking video still visible.
  await page.goto(`/videos/${vid}`);
  await expect(page.getByText("Old talking words").first()).toBeVisible();
  await page.goto("/videos");
  await expect(page.locator(`a[href="/videos/${vid}"]`).first()).toBeVisible();
  // Animate still works.
  const a = await page.request.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId }, prompt: "push in" } });
  expect(a.status()).toBe(202);
  const aid = (await a.json()).id;
  await parkJob(aid);
  expect((await page.request.post(`/api/v1/videos/${aid}/cancel`)).status()).toBe(200);
  // Nothing in the HTML leaks the env value names.
  expect(await page.content()).not.toContain("TALKING_ENABLED");
});
