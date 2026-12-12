/**
 * Hostile tester 2: user flows of the photo check, in the light and the dark theme.
 * Plan: try1-planB.md §4 (re-check, Re-analyze all, delete, readiness, composer notReady,
 * USER_QUEUE_LIMIT 429 on /photos/analyze, A7 reference after delete), §5 Playwright flows.
 */
import path from "node:path";
import {
  allowConsole,
  apiCharacter,
  characterWith,
  confirmDelete,
  expect,
  expectTheme,
  FIXTURE_A,
  h2Email,
  photoLi,
  seedCheckFailed,
  settle,
  statusOf,
  test,
  webpA,
} from "./ui-helpers";
import { deleteTestUsers } from "../support/cleanup";
import { noFacePng } from "../support/fake-analyzer";

const analyzePost = (url: string, method: string) => url.endsWith("/photos/analyze") && method === "POST";

for (const theme of ["light", "dark"] as const) {
  test.describe(`flows (${theme})`, () => {
    test.use({ theme });

    test(`F1 ${theme}: Re-check a rejected photo -> button busy, Queued, header "checking 1", verdict again`, async ({ page, fake }) => {
      const c = await characterWith(page, `F1 ${theme}`, [webpA(), webpA()]);
      const [ok, bad] = c.ids;
      await settle(fake, c.id, { [bad]: { status: "rejected", reason: "no_face" } });
      await page.goto(`/characters/${c.id}`);
      await expect(statusOf(page, bad)).toHaveText("No face found");
      // Slow network on the re-check call: the button is disabled and spins while it is in flight.
      await page.route("**/photos/analyze", async (route) => {
        await new Promise((r) => setTimeout(r, 2500));
        await route.continue();
      });
      const btn = photoLi(page, bad).getByTestId("photo-recheck");
      const resP = page.waitForResponse((r) => analyzePost(r.url(), r.request().method()));
      await btn.click();
      await expect(btn).toBeDisabled();
      await expect(btn.locator("svg")).toHaveClass(/animate-spin/);
      expect((await resP).status()).toBe(202);
      await expect(statusOf(page, bad)).toHaveAttribute("data-status", /^(uploaded|analyzing)$/);
      await expect(statusOf(page, bad)).toHaveText(/Queued|Checking/);
      await expect(photoLi(page, bad).getByTestId("photo-recheck")).toHaveCount(0);
      await expect(statusOf(page, ok)).toHaveText("OK");
      await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate · checking 1");
      await expect(page.getByTestId("readiness-counts")).toHaveText("1 accepted · 0 rejected · 1 checking · 0 holdout");
      const claim = await fake.claim(c.id);
      await expect(statusOf(page, bad)).toHaveText("Checking");
      await fake.release(claim, (p) => (p.id === bad ? { status: "rejected", reason: "no_face" } : { status: "accepted" }));
      await expect(statusOf(page, bad)).toHaveText("No face found");
      await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate");
    });

    test(`F2 ${theme}: Re-analyze all -> toast, every photo Queued, generation blocked, then settles`, async ({ page, fake }) => {
      const c = await characterWith(page, `F2 ${theme}`, [webpA(), webpA()]);
      await settle(fake, c.id, { [c.ids[1]]: { status: "rejected", reason: "duplicate" } });
      await page.goto(`/characters/${c.id}`);
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
      const [res] = await Promise.all([
        page.waitForResponse((r) => analyzePost(r.url(), r.request().method())),
        page.getByTestId("reanalyze-all").click(),
      ]);
      expect(res.status()).toBe(202);
      await expect(page.getByText("Checking the photos again")).toBeVisible();
      for (const id of c.ids) await expect(statusOf(page, id)).toHaveText("Queued");
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "analyzing");
      await expect(page.getByTestId("readiness-state")).toHaveText(/Checking 2 photos…/);
      await expect(page.getByTestId("readiness-counts")).toHaveText("0 accepted · 0 rejected · 2 checking · 0 holdout");
      await page.getByTestId("prompt-input").fill("studio portrait");
      await expect(page.getByTestId("generate-button")).toBeDisabled();
      await expect(page.getByText("Photos are still being checked")).toBeVisible();
      await settle(fake, c.id, { [c.ids[1]]: { status: "rejected", reason: "duplicate" } });
      await expect(statusOf(page, c.ids[0])).toHaveText("OK");
      await expect(statusOf(page, c.ids[1])).toHaveText("Duplicate");
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
      await expect(page.getByTestId("generate-button")).toBeEnabled();
    });

    test(`F3 ${theme}: keyboard: Tab from Delete reaches Re-check, Enter re-checks; Space on Re-analyze all`, async ({ page, fake }) => {
      const c = await characterWith(page, `F3 ${theme}`, [webpA(), webpA()]);
      const [ok, bad] = c.ids;
      await settle(fake, c.id, { [bad]: { status: "rejected", reason: "too_blurry" } });
      await page.goto(`/characters/${c.id}`);
      const del = photoLi(page, bad).getByRole("button", { name: "Delete photo" });
      await del.focus();
      await expect(del).toBeFocused();
      await expect(del).toHaveCSS("opacity", "1");
      await page.keyboard.press("Tab");
      const recheck = photoLi(page, bad).getByTestId("photo-recheck");
      await expect(recheck).toBeFocused();
      await expect(recheck).toHaveAccessibleName("Re-check photo");
      const [res] = await Promise.all([
        page.waitForResponse((r) => analyzePost(r.url(), r.request().method())),
        page.keyboard.press("Enter"),
      ]);
      expect(res.status()).toBe(202);
      await expect(statusOf(page, bad)).toHaveText("Queued");
      await settle(fake, c.id, { [bad]: { status: "rejected", reason: "too_blurry" } });
      await expect(statusOf(page, bad)).toHaveText("Too blurry");
      const all = page.getByTestId("reanalyze-all");
      await all.focus();
      const [res2] = await Promise.all([
        page.waitForResponse((r) => analyzePost(r.url(), r.request().method())),
        page.keyboard.press("Space"),
      ]);
      expect(res2.status()).toBe(202);
      await expect(statusOf(page, ok)).toHaveText("Queued");
    });

    test(`F4 ${theme}: deleting the Ref photo moves the Ref star and the cover to the next best (A7)`, async ({ page, fake }) => {
      const c = await characterWith(page, `F4 ${theme}`, [webpA(), webpA(), webpA()]);
      const [best, mid, low] = c.ids;
      await settle(fake, c.id, {
        [best]: { status: "accepted", quality: 0.9 },
        [mid]: { status: "accepted", quality: 0.5 },
        [low]: { status: "accepted", quality: 0.2 },
      });
      await page.goto(`/characters/${c.id}`);
      await expect(photoLi(page, best).getByTestId("photo-ref")).toBeVisible();
      await photoLi(page, best).hover();
      await photoLi(page, best).getByRole("button", { name: "Delete photo" }).click();
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/photos/${best}`) && r.request().method() === "DELETE"),
        confirmDelete(page),
      ]);
      expect(res.status()).toBe(204);
      await expect(page.locator('[data-testid="photo-list"] li')).toHaveCount(2);
      await expect(photoLi(page, mid).getByTestId("photo-ref")).toBeVisible();
      await expect(page.getByTestId("photo-ref")).toHaveCount(1);
      await expect(page.getByTestId("readiness-counts")).toHaveText("2 accepted · 0 rejected · 0 checking · 0 holdout");
      await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate");
      const header = page.locator("h1[data-testid=character-name]").locator("xpath=../..").locator("img").first();
      await expect(header).toHaveAttribute("src", new RegExp(`/photos/${mid}[.-]`));
      expect((await apiCharacter(page.request, c.id)).readiness.referencePhotoId).toBe(mid);
    });

    test(`F5 ${theme}: deleting the last photo -> 0 photos, needs a photo, no Re-analyze all`, async ({ page, fake }) => {
      const c = await characterWith(page, `F5 ${theme}`, [webpA()]);
      await settle(fake, c.id);
      await page.goto(`/characters/${c.id}`);
      await expect(page.getByTestId("reanalyze-all")).toBeVisible();
      await photoLi(page, c.ids[0]).hover();
      await photoLi(page, c.ids[0]).getByRole("button", { name: "Delete photo" }).click();
      await confirmDelete(page);
      await expect(page.locator('[data-testid="photo-list"] li')).toHaveCount(0);
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "needs_photos");
      await expect(page.getByTestId("readiness-state")).toHaveText("Needs at least one accepted photo");
      await expect(page.getByTestId("readiness-counts")).toHaveText("0 accepted · 0 rejected · 0 checking · 0 holdout");
      await expect(page.getByTestId("reanalyze-all")).toHaveCount(0);
      await expect(page.getByText("0 photos", { exact: true })).toBeVisible();
      await page.getByTestId("prompt-input").fill("studio portrait");
      await expect(page.getByTestId("generate-button")).toBeDisabled();
      await expect(page.getByText("This character needs an accepted photo first")).toBeVisible();
    });

    test(`F6 ${theme}: adding a photo to a ready character: Queued tile, "Ready to generate · checking 1", generate stays enabled`, async ({ page, fake }) => {
      const c = await characterWith(page, `F6 ${theme}`, [webpA()]);
      await settle(fake, c.id);
      await page.goto(`/characters/${c.id}`);
      await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate");
      await page.getByTestId("photo-input").setInputFiles(FIXTURE_A);
      await page.getByRole("button", { name: /^Upload 1 photo$/ }).click();
      await expect(page.getByText("1 photo added")).toBeVisible();
      await expect(page.locator('[data-testid="photo-list"] li')).toHaveCount(2);
      await expect(page.locator('[data-testid="photo-status"][data-status="uploaded"]')).toHaveText("Queued");
      await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate · checking 1");
      await page.getByTestId("prompt-input").fill("studio portrait");
      await expect(page.getByTestId("generate-button")).toBeEnabled();
      await settle(fake, c.id);
      await expect(page.getByTestId("readiness-counts")).toHaveText("2 accepted · 0 rejected · 0 checking · 0 holdout");
      await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate");
    });

    test(`F7 ${theme}: Re-analyze all over the per-user queue limit -> 429 toast, photos unchanged`, async ({ page, fake }) => {
      for (let i = 0; i < 3; i++) await characterWith(page, `F7 busy ${i} ${theme}`, [webpA()]);
      const c = await characterWith(page, `F7 ${theme}`, [webpA()]);
      await settle(fake, c.id);
      await page.goto(`/characters/${c.id}`);
      allowConsole(page, /status of 429/);
      const [res] = await Promise.all([
        page.waitForResponse((r) => analyzePost(r.url(), r.request().method())),
        page.getByTestId("reanalyze-all").click(),
      ]);
      expect(res.status()).toBe(429);
      expect((await res.json()).code).toBe("USER_QUEUE_LIMIT");
      await expect(page.getByText("Too many photo checks waiting")).toBeVisible();
      await expect(statusOf(page, c.ids[0])).toHaveText("OK");
      await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate");
      await expect(page.getByTestId("reanalyze-all")).toBeEnabled();
    });

    test(`F8 ${theme}: a failing re-check call shows an error toast and re-enables the button`, async ({ page, fake }) => {
      const c = await characterWith(page, `F8 ${theme}`, [webpA()]);
      await settle(fake, c.id, { [c.ids[0]]: { status: "rejected", reason: "face_too_small" } });
      await page.goto(`/characters/${c.id}`);
      allowConsole(page, /status of 503/);
      await page.route("**/photos/analyze", (route) =>
        route.fulfill({
          status: 503,
          contentType: "application/problem+json",
          body: JSON.stringify({ type: "about:blank", title: "Service unavailable", status: 503, code: "INTERNAL", detail: "try later", requestId: "req_h2" }),
        }),
      );
      const btn = photoLi(page, c.ids[0]).getByTestId("photo-recheck");
      await btn.click();
      await expect(page.getByText("Service unavailable")).toBeVisible();
      await expect(btn).toBeEnabled();
      await expect(statusOf(page, c.ids[0])).toHaveText("Face too small");
    });

    test(`F9 ${theme}: on /create the composer blocks an analyzing character, and Ctrl+Enter sends nothing`, async ({ page }) => {
      const c = await characterWith(page, `F9 ${theme}`, [webpA()]);
      await page.goto(`/create?character=${c.id}`);
      await expectTheme(page, theme);
      await page.getByTestId("prompt-input").fill("studio portrait");
      await expect(page.getByTestId("generate-button")).toBeDisabled();
      await expect(page.getByText("Photos are still being checked")).toBeVisible();
      let posted = 0;
      page.on("request", (r) => {
        if (r.url().endsWith("/api/v1/generations") && r.method() === "POST") posted++;
      });
      await page.getByTestId("prompt-input").press("Control+Enter");
      await page.waitForTimeout(1500);
      expect(posted).toBe(0);
    });

    test(`F10 ${theme}: create a character in the UI -> both photos checked -> OK + Ref and "No face found"`, async ({ page, fake }) => {
      // The worker's shared user is already past the 5-character cap (the suite seeds its extra characters over
      // SQL), and the UI create answers 429 CHARACTER_LIMIT there. This test creates through the UI, so it signs up
      // a fresh user of its own in the same browser context.
      const email = h2Email(`f10${theme}`);
      await page.context().clearCookies();
      const signUp = await page.request.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "H2 F10" } });
      expect(signUp.status(), await signUp.text()).toBe(200);
      try {
        await page.goto("/characters/new");
        await expect(page.getByRole("button", { name: "Photo tips" })).toBeVisible(); // the tips sit behind a "?"
        await page.getByTestId("character-name-input").fill(`F10 ${theme}`);
        await page.getByTestId("consent-checkbox").check({ force: true });
        await page.getByTestId("photo-input").setInputFiles([FIXTURE_A, noFacePng()]);
        await expect(page.locator('[data-testid="upload-grid"] li[data-status="ready"]')).toHaveCount(2);
        await page.getByTestId("create-character").click();
        await page.waitForURL(/\/characters\/[0-9a-f-]{36}$/, { timeout: 60_000 });
        await expect(page.getByText("Checking the faces now.")).toBeVisible();
        const id = page.url().split("/").pop()!;
        await expect(page.getByTestId("photo-status")).toHaveCount(2);
        for (const s of await page.getByTestId("photo-status").all()) await expect(s).toHaveText(/Queued|Checking/);
        const claim = await fake.claim(id);
        await fake.release(claim);
        await expect(page.locator('[data-testid="photo-status"][data-status="accepted"]')).toHaveText("OK");
        await expect(page.locator('[data-testid="photo-status"][data-reason="no_face"]')).toHaveText("No face found");
        await expect(page.getByTestId("photo-ref")).toHaveCount(1);
        await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
      } finally {
        await deleteTestUsers([email]);
      }
      void path;
    });

    test(`F11 ${theme}: deleting a photo while its check runs leaves a consistent list and counts`, async ({ page, fake }) => {
      const c = await characterWith(page, `F11 ${theme}`, [webpA(), webpA()]);
      await page.goto(`/characters/${c.id}`);
      const claim = await fake.claim(c.id);
      await expect(statusOf(page, c.ids[1])).toHaveText("Checking");
      await photoLi(page, c.ids[1]).hover();
      await photoLi(page, c.ids[1]).getByRole("button", { name: "Delete photo" }).click();
      await confirmDelete(page);
      await expect(page.locator('[data-testid="photo-list"] li')).toHaveCount(1);
      await fake.release(claim);
      await expect(statusOf(page, c.ids[0])).toHaveText("OK");
      await expect(page.getByTestId("readiness-counts")).toHaveText("1 accepted · 0 rejected · 0 checking · 0 holdout");
      await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate");
      await expect(page.getByText("1 photo", { exact: true })).toBeVisible();
    });
  });
}

test.describe("flows (light only)", () => {
  test("F12: with only a failed check left, the header does not keep spinning 'Checking' (plan §3.6 / risk register)", async ({ page }) => {
    const c = await characterWith(page, "F12", [webpA()]);
    await seedCheckFailed(c.id, c.ids[0]);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("Check failed");
    // The photo says "Check failed"; nothing is being checked, so the header must not claim it is.
    await expect(page.getByTestId("readiness-state").locator("svg.animate-spin")).toHaveCount(0);
    await expect(page.getByTestId("readiness-state")).not.toHaveText(/Checking/);
  });
});
