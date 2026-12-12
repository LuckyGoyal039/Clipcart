/**
 * "Try it free" in the browser (src/server/guests.ts): the landing page's button starts a guest session and opens
 * Create with One photo picked; the guest makes one image (sent through the API with no character, which it still accepts), sees the sign-up banner, gets "Sign up" instead of Profile
 * and a "Sign up to …" notice on Video; signing up keeps the image, which then shows in the account's Gallery.
 * No worker runs on CI, so the image is finished by hand (a fixture under the guest's prefix, as the worker writes it).
 */
import { expect, test } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { userIdByEmail } from "../support/seed";
import { PAGE_LOAD, h2Email, putFixture, withSql } from "./ui-support";


test("Try it free → Create (One photo) → one image → banner → sign up → the image is in the account's Gallery", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const email = h2Email("guest");
  const ctx = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  let guestId: string | null = null;
  try {
    await page.goto("/");
    await page.getByTestId("landing-try-free").click();
    await page.waitForURL(/\/create\?who=photo$/, { timeout: PAGE_LOAD });
    await expect(page.getByTestId("guest-banner")).toBeVisible({ timeout: PAGE_LOAD });
    await expect(page.getByTestId("composer")).toBeVisible({ timeout: PAGE_LOAD });
    await expect(page.getByTestId("who-photo")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("who-nobody")).toHaveCount(0);

    // The UI's One photo path needs the photo check (a worker); the guest's one image is sent straight to the API
    // here (no character: prompt_only), with the guest's own session.
    const res = await page.request.post("/api/v1/generations", {
      headers: { "Idempotency-Key": crypto.randomUUID() },
      data: { baseModel: "sdxl", faceMethod: "prompt_only", numImages: 1, prompt: "a lighthouse at dusk, long exposure" },
    });
    expect(res.status(), await res.text()).toBe(202);
    const gen = (await res.json()) as { id: string; numImages: number };
    expect(gen.numImages).toBe(1);
    guestId = await withSql(async (sql) => (await sql<{ user_id: string }[]>`select user_id from generations where id = ${gen.id}`)[0].user_id);

    // The guest's menu offers Sign up instead of Profile, and never shows the made-up email.
    await page.getByTestId("user-menu").click();
    await expect(page.getByTestId("user-menu-sign-up")).toBeVisible();
    await expect(page.getByTestId("user-menu-profile")).toHaveCount(0);
    await expect(page.getByText("anonymous", { exact: false })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Videos need an account.
    await page.goto("/create?tab=video");
    await expect(page.getByTestId("sign-up-notice")).toBeVisible({ timeout: PAGE_LOAD });
    await expect(page.getByTestId("sign-up-notice-link")).toHaveAttribute("href", "/sign-up");

    // Finish the image as the worker would: files under the guest's prefix, then the row.
    const key = `u/${guestId}/gen/${gen.id}/0.webp`;
    const thumb = `u/${guestId}/gen/${gen.id}/0-thumb.webp`;
    await putFixture(key);
    await putFixture(thumb);
    await withSql(async (sql) => {
      await sql`delete from jobs where payload->>'generationId' = ${gen.id}`;
      await sql`insert into generation_images (generation_id, position, seed, storage_key, thumb_key, width, height, face_detected, arcface_score)
                values (${gen.id}, 0, 1, ${key}, ${thumb}, 768, 768, false, null)`;
      await sql`update generations set status = 'succeeded', stage = 'done', progress = 100, started_at = now(), completed_at = now()
                 where id = ${gen.id}`;
    });

    await page.getByTestId("guest-banner-sign-up").click();
    await page.waitForURL("**/sign-up", { timeout: PAGE_LOAD });
    await page.getByTestId("auth-name").fill("Was A Guest");
    await page.getByTestId("auth-email").fill(email);
    await page.getByTestId("auth-password").fill("password123");
    await page.getByTestId("auth-submit").click();
    await page.waitForURL("**/home", { timeout: 30_000 });
    await expect(page.getByTestId("guest-banner")).toHaveCount(0);

    const userId = await userIdByEmail(email);
    await page.goto("/gallery");
    const tile = page.locator(`[data-testid="gallery-item"][href="/generations/${gen.id}"]`);
    await expect(tile).toBeVisible({ timeout: PAGE_LOAD });
    // The file moved with the row: the thumbnail is served from the account's own prefix and loads.
    const img = tile.locator("img").first();
    await expect(img).toHaveAttribute("src", new RegExp(`u/${userId}/gen/${gen.id}/0-thumb\\.webp`));
    await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: PAGE_LOAD }).toBeGreaterThan(0);
    const [{ n }] = await withSql((sql) => sql<{ n: number }[]>`select count(*)::int as n from "user" where id = ${guestId!}`);
    expect(n).toBe(0);
  } finally {
    await ctx.close();
    await deleteTestUsers([email]).catch(() => 0);
    if (guestId) await withSql((sql) => sql`delete from "user" where id = ${guestId!}`).catch(() => {});
  }
});
