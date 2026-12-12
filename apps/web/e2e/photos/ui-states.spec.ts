/**
 * Hostile tester 2: photo status UI states, in the light and the dark theme.
 * Plan: try1-planB.md §4 "UI" (photo-status-badge, character-readiness, character-photos),
 * A7 (reference rule), A6 (holdouts), §3 step 6 (final failure -> "check failed, retry").
 */
import {
  apiCharacter,
  apiPhotos,
  characterWith,
  expect,
  expectedReference,
  expectReadable,
  expectTheme,
  photoLi,
  seedCheckFailed,
  settle,
  statusOf,
  test,
  upload,
  webpA,
} from "./ui-helpers";

const REASONS = {
  no_face: { label: "No face found", fix: /clearly visible/ },
  multiple_faces: { label: "More than one face", fix: /only this person/ },
  face_too_small: { label: "Face too small", fix: /closer photo/ },
  too_blurry: { label: "Too blurry", fix: /sharper photo/ },
  duplicate: { label: "Duplicate", fix: /same picture/ },
  different_person: { label: "Looks like a different person", fix: /someone else/ },
  unreadable: { label: "Can't read file", fix: /JPEG, PNG or WebP/ },
  too_small: { label: "Photo too small (at least 256 × 256 px)", fix: /bigger photo: at least 256 px/ },
} as const;

for (const theme of ["light", "dark"] as const) {
  test.describe(`states (${theme})`, () => {
    test.use({ theme });

    test(`S1 ${theme}: a new photo is Queued, readiness says Checking, generate is blocked with a reason`, async ({ page }) => {
      const c = await characterWith(page, `S1 ${theme}`, [webpA()]);
      await page.goto(`/characters/${c.id}`);
      await expectTheme(page, theme);
      const badge = statusOf(page, c.ids[0]);
      await expect(badge).toHaveAttribute("data-status", "uploaded");
      await expect(badge).toHaveText("Queued");
      await expect(badge).toHaveAttribute("data-reason", "");
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "analyzing");
      await expect(page.getByTestId("readiness-state")).toHaveText(/Checking 1 photo…/);
      await expect(page.getByTestId("readiness-counts")).toHaveText("0 accepted · 0 rejected · 1 checking · 0 holdout");
      await expect(page.getByTestId("photo-ref")).toHaveCount(0);
      await page.getByTestId("prompt-input").fill("studio portrait");
      await expect(page.getByTestId("generate-button")).toBeDisabled();
      await expect(page.getByText("Photos are still being checked")).toBeVisible();
      await expect(photoLi(page, c.ids[0]).getByTestId("photo-recheck")).toHaveCount(0);
      await expectReadable(page.getByTestId("photo-status"));
      await expectReadable(page.getByTestId("readiness-state"));
    });

    test(`S2 ${theme}: Queued -> Checking (spinner) -> OK + Ref live, without a reload`, async ({ page, fake }) => {
      const c = await characterWith(page, `S2 ${theme}`, [webpA()]);
      await page.goto(`/characters/${c.id}`);
      const badge = statusOf(page, c.ids[0]);
      await expect(badge).toHaveText("Queued");
      const claim = await fake.claim(c.id);
      await expect(badge).toHaveAttribute("data-status", "analyzing", { timeout: 10_000 });
      await expect(badge).toHaveText("Checking");
      await expect(badge.locator("svg.animate-spin")).toHaveCount(1);
      await expectReadable(page.getByTestId("photo-status"));
      await fake.release(claim);
      await expect(badge).toHaveAttribute("data-status", "accepted", { timeout: 10_000 });
      await expect(badge).toHaveText("OK");
      await expect(photoLi(page, c.ids[0]).getByTestId("photo-ref")).toBeVisible();
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
      await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate");
      await expect(page.getByTestId("readiness-counts")).toHaveText("1 accepted · 0 rejected · 0 checking · 0 holdout");
      await page.getByTestId("prompt-input").fill("studio portrait");
      await expect(page.getByTestId("generate-button")).toBeEnabled();
      await expectReadable(page.getByTestId("photo-status"));
    });

    test(`S3 ${theme}: every reject reason has its human label, a fix tooltip and a Re-check button`, async ({ page, fake }) => {
      const reasons = Object.keys(REASONS) as (keyof typeof REASONS)[];
      const c = await characterWith(page, `S3 ${theme}`, [webpA(), ...reasons.map(() => webpA())]);
      const outcomes = Object.fromEntries(reasons.map((r, i) => [c.ids[i + 1], { status: "rejected" as const, reason: r }]));
      await settle(fake, c.id, outcomes);
      await page.goto(`/characters/${c.id}`);
      for (const [i, r] of reasons.entries()) {
        const id = c.ids[i + 1];
        const badge = statusOf(page, id);
        await expect(badge).toHaveAttribute("data-status", "rejected");
        await expect(badge).toHaveAttribute("data-reason", r);
        await expect(badge).toHaveText(REASONS[r].label);
        await expect(badge).toHaveAttribute("title", REASONS[r].fix);
        await expect(photoLi(page, id).getByTestId("photo-recheck")).toBeVisible();
        await expect(photoLi(page, id).getByTestId("photo-ref")).toHaveCount(0);
        await expect(photoLi(page, id).locator("img")).toHaveClass(/grayscale/);
      }
      await expect(photoLi(page, c.ids[0]).getByTestId("photo-recheck")).toHaveCount(0);
      await expect(page.getByTestId("photo-ref")).toHaveCount(1);
      await expect(page.getByTestId("readiness-counts")).toHaveText("1 accepted · 8 rejected · 0 checking · 0 holdout");
      await expectReadable(page.getByTestId("photo-status"));
    });

    test(`S4 ${theme}: all photos rejected -> "Needs at least one accepted photo", generate blocked`, async ({ page, fake }) => {
      const c = await characterWith(page, `S4 ${theme}`, [webpA(), webpA()]);
      await settle(fake, c.id, {
        [c.ids[0]]: { status: "rejected", reason: "no_face" },
        [c.ids[1]]: { status: "rejected", reason: "too_blurry" },
      });
      await page.goto(`/characters/${c.id}`);
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "needs_photos");
      await expect(page.getByTestId("readiness-state")).toHaveText("Needs at least one accepted photo");
      await expect(page.getByTestId("readiness-counts")).toHaveText("0 accepted · 2 rejected · 0 checking · 0 holdout");
      await page.getByTestId("prompt-input").fill("studio portrait");
      await expect(page.getByTestId("generate-button")).toBeDisabled();
      await expect(page.getByText("This character needs an accepted photo first")).toBeVisible();
      await expect(page.getByTestId("photo-ref")).toHaveCount(0);
      await expect(page.getByTestId("reanalyze-all")).toBeVisible();
      await expectReadable(page.getByTestId("readiness-state"));
    });

    test(`S5 ${theme}: holdout pill, Ref never on the holdout, counts and the scoring/LoRA note`, async ({ page, fake }) => {
      const c = await characterWith(page, `S5 ${theme}`, [webpA(), webpA(), webpA(), webpA(), webpA()]);
      const [h, t1, t2, best, t4] = c.ids;
      await settle(fake, c.id, {
        [h]: { status: "accepted", role: "holdout", quality: 0.99 },
        [t1]: { status: "accepted", quality: 0.3 },
        [t2]: { status: "accepted", quality: 0.4 },
        [best]: { status: "accepted", quality: 0.8 },
        [t4]: { status: "accepted", quality: 0.5 },
      });
      await page.goto(`/characters/${c.id}`);
      await expect(photoLi(page, h).getByTestId("photo-holdout")).toHaveText("Holdout");
      await expect(page.getByTestId("photo-holdout")).toHaveCount(1);
      await expect(photoLi(page, h).getByTestId("photo-ref")).toHaveCount(0);
      await expect(photoLi(page, best).getByTestId("photo-ref")).toBeVisible();
      await expect(page.getByTestId("photo-ref")).toHaveCount(1);
      await expect(page.getByTestId("readiness-counts")).toHaveText("5 accepted · 0 rejected · 0 checking · 1 holdout");
      await expect(page.getByTestId("readiness-note")).toContainText("Scores use 1 held-out photo; 4 photos can be the face reference.");
      await expect(page.getByTestId("readiness-note")).toContainText("LoRA training needs 10 accepted photos (5/10)");
      await expect(page.getByTestId("photo-recheck")).toHaveCount(0);
      await expectReadable(page.getByTestId("photo-holdout"));
      const ch = await apiCharacter(page.request, c.id);
      expect(ch.readiness.referencePhotoId).toBe(best);
      expect(ch.photos.holdout).toBe(1);
    });

    test(`S6 ${theme}: the Ref star follows the best quality (A7) and is the cover on the header and the list`, async ({ page, fake }) => {
      const c = await characterWith(page, `S6 ${theme}`, [webpA(), webpA(), webpA()]);
      await settle(fake, c.id, {
        [c.ids[0]]: { status: "accepted", quality: 0.2 },
        [c.ids[1]]: { status: "accepted", quality: 0.9 },
        [c.ids[2]]: { status: "accepted", quality: 0.5 },
      });
      const list = await apiPhotos(page.request, c.id);
      expect(expectedReference(list)).toBe(c.ids[1]);
      expect(list.filter((p) => p.isReference).map((p) => p.id)).toEqual([c.ids[1]]);
      await page.goto(`/characters/${c.id}`);
      await expect(photoLi(page, c.ids[1]).getByTestId("photo-ref")).toBeVisible();
      await expect(page.getByTestId("photo-ref")).toHaveCount(1);
      // Plan §4: "The cover photo is the reference photo."
      const header = page.locator("h1[data-testid=character-name]").locator("xpath=../..").locator("img").first();
      await expect(header).toHaveAttribute("src", new RegExp(`/photos/${c.ids[1]}[.-]`));
      await page.goto("/characters");
      const card = page.getByTestId("character-card").filter({ hasText: `S6 ${theme}` });
      await expect(card.locator("img")).toHaveAttribute("src", new RegExp(`/photos/${c.ids[1]}[.-]`));
      await expect(card).toContainText("3 photos · ready to generate");
    });

    test(`S7 ${theme}: equal quality -> the oldest accepted photo is the Ref (A7 tie-break)`, async ({ page, fake }) => {
      const c = await characterWith(page, `S7 ${theme}`, [webpA()]);
      await settle(fake, c.id, { [c.ids[0]]: { status: "accepted", quality: 0.6 } });
      await new Promise((r) => setTimeout(r, 1100));
      const second = await upload(page.request, c.id, [webpA()]);
      await settle(fake, c.id, { [second.ids[0]]: { status: "accepted", quality: 0.6 } });
      await page.goto(`/characters/${c.id}`);
      await expect(photoLi(page, c.ids[0]).getByTestId("photo-ref")).toBeVisible();
      await expect(photoLi(page, second.ids[0]).getByTestId("photo-ref")).toHaveCount(0);
      const ch = await apiCharacter(page.request, c.id);
      expect(ch.readiness.referencePhotoId).toBe(c.ids[0]);
    });

    test(`S8 ${theme}: the character list says checking / ready / needs a clear photo`, async ({ page, fake }) => {
      const checking = await characterWith(page, `S8 checking ${theme}`, [webpA()]);
      const ready = await characterWith(page, `S8 ready ${theme}`, [webpA()]);
      await settle(fake, ready.id);
      const bad = await characterWith(page, `S8 bad ${theme}`, [webpA()]);
      await settle(fake, bad.id, { [bad.ids[0]]: { status: "rejected", reason: "no_face" } });
      await page.goto("/characters");
      await expectTheme(page, theme);
      await expect(page.getByTestId("character-card").filter({ hasText: `S8 checking ${theme}` })).toContainText("1 photo · checking photos");
      await expect(page.getByTestId("character-card").filter({ hasText: `S8 ready ${theme}` })).toContainText("1 photo · ready to generate");
      await expect(page.getByTestId("character-card").filter({ hasText: `S8 bad ${theme}` })).toContainText("1 photo · needs a clear photo");
      void checking;
    });

    test(`S9 ${theme}: a final check failure shows "Check failed" with Re-check, not a spinner`, async ({ page }) => {
      const c = await characterWith(page, `S9 ${theme}`, [webpA()]);
      await seedCheckFailed(c.id, c.ids[0]);
      await page.goto(`/characters/${c.id}`);
      const badge = statusOf(page, c.ids[0]);
      await expect(badge).toHaveText("Check failed");
      await expect(badge).toHaveAttribute("data-error", "STORAGE_ERROR");
      await expect(badge).toHaveAttribute("title", /Re-check/);
      await expect(badge.locator("svg.animate-spin")).toHaveCount(0);
      await expect(photoLi(page, c.ids[0]).getByTestId("photo-recheck")).toBeVisible();
      await expectReadable(page.getByTestId("photo-status"));
    });

    test(`S10 ${theme}: Re-check on a failed photo puts it back to Queued (re-analyze resets to uploaded)`, async ({ page, fake }) => {
      const c = await characterWith(page, `S10 ${theme}`, [webpA()]);
      await seedCheckFailed(c.id, c.ids[0]);
      await page.goto(`/characters/${c.id}`);
      const badge = statusOf(page, c.ids[0]);
      await expect(badge).toHaveText("Check failed");
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/photos/analyze") && r.request().method() === "POST"),
        photoLi(page, c.ids[0]).getByTestId("photo-recheck").click(),
      ]);
      expect(res.status()).toBe(202);
      // Plan §4: analyze "resets those photos to uploaded" and §4 UI: uploaded shows "Queued".
      await expect(badge).toHaveText(/Queued|Checking/, { timeout: 8_000 });
      await expect(badge).not.toHaveAttribute("data-error", /.+/);
      const claim = await fake.claim(c.id);
      await expect(badge).toHaveAttribute("data-status", "analyzing", { timeout: 10_000 });
      await fake.release(claim);
      await expect(badge).toHaveAttribute("data-status", "accepted", { timeout: 15_000 });
    });
  });
}
