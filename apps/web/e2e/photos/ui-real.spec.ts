/**
 * Hostile tester 2: the real CPU analyzer behind the UI. Needs
 *   clipcart-local-worker --types analyze_photos --user-email-like "e2e-h2-%@test.clipcart.local"
 * Plan: try1-planB.md §1 (reject rules in order, set rules: duplicate, different_person), §4 UI
 * labels, A9 (256 px WebP thumbnail used by the grid), §5 ("EXIF rotation must not cause a false
 * no_face"), A4 (re-check of analysed photos is finalize-only).
 */
import { apiPhotos, characterWith, expect, expectTheme, img, photoLi, statusOf, test, webpA, webpB } from "./ui-helpers";

const VERDICT = 180_000;

const cases: { name: string; file: [string, string]; status: string; reason?: RegExp; label: RegExp }[] = [
  { name: "R1 blurred A", file: ["a_blur.png", "image/png"], status: "rejected", reason: /^too_blurry$/, label: /^Too blurry$/ },
  { name: "R2 A twice side by side", file: ["a_twice.png", "image/png"], status: "rejected", reason: /^multiple_faces$/, label: /^More than one face$/ },
  { name: "R3 tiny face in a 1536 canvas", file: ["a_tiny.png", "image/png"], status: "rejected", reason: /^(face_too_small|no_face)$/, label: /^(Face too small|No face found)$/ },
  { name: "R4 flat gradient", file: ["gradient.png", "image/png"], status: "rejected", reason: /^no_face$/, label: /^No face found$/ },
  { name: "R5 corrupt JPEG", file: ["corrupt.jpg", "image/jpeg"], status: "rejected", reason: /^unreadable$/, label: /^Can't read file$/ },
  { name: "R6 EXIF-rotated A (orientation 6)", file: ["a_exif6.jpg", "image/jpeg"], status: "accepted", label: /^OK$/ },
];

for (const [i, k] of cases.entries()) {
  const theme = i % 2 ? "dark" : "light";
  test.describe(`real ${theme}`, () => {
    test.use({ theme });
    test(`${k.name} -> ${k.label.source} (${theme})`, async ({ page }) => {
      test.setTimeout(VERDICT + 60_000);
      const c = await characterWith(page, `${k.name} ${theme}`, [img(...k.file)]);
      await page.goto(`/characters/${c.id}`);
      await expectTheme(page, theme);
      const badge = statusOf(page, c.ids[0]);
      await expect(badge).toHaveAttribute("data-status", k.status, { timeout: VERDICT });
      if (k.reason) await expect(badge).toHaveAttribute("data-reason", k.reason);
      await expect(badge).toHaveText(k.label);
      const state = k.status === "accepted" ? "ready" : "needs_photos";
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", state);
      if (k.status === "accepted") await expect(photoLi(page, c.ids[0]).getByTestId("photo-ref")).toBeVisible();
      else await expect(photoLi(page, c.ids[0]).getByTestId("photo-recheck")).toBeVisible();
    });
  });
}

test.describe("real sets", () => {
  test.use({ theme: "dark" });

  test("R7 {A, A mirrored, B}: B looks like a different person, both A are OK and one of them is Ref", async ({ page }) => {
    test.setTimeout(VERDICT + 60_000);
    const c = await characterWith(page, "R7 identity", [webpA(), img("a_mirror.png", "image/png"), webpB()]);
    await page.goto(`/characters/${c.id}`);
    const [a, am, b] = c.ids;
    await expect(statusOf(page, b)).toHaveAttribute("data-reason", "different_person", { timeout: VERDICT });
    await expect(statusOf(page, b)).toHaveText("Looks like a different person");
    await expect(statusOf(page, a)).toHaveText("OK");
    await expect(statusOf(page, am)).toHaveText("OK");
    await expect(page.getByTestId("photo-ref")).toHaveCount(1);
    await expect(photoLi(page, b).getByTestId("photo-ref")).toHaveCount(0);
    await expect(page.getByTestId("readiness-counts")).toHaveText("2 accepted · 1 rejected · 0 checking · 0 holdout");
  });

  test("R8 the same file twice: one OK, the other Duplicate", async ({ page }) => {
    test.setTimeout(VERDICT + 60_000);
    const c = await characterWith(page, "R8 duplicate", [webpA(), webpA()]);
    await page.goto(`/characters/${c.id}`);
    await expect(page.locator('[data-testid="photo-status"][data-reason="duplicate"]')).toHaveCount(1, { timeout: VERDICT });
    await expect(page.locator('[data-testid="photo-status"][data-reason="duplicate"]')).toHaveText("Duplicate");
    await expect(page.locator('[data-testid="photo-status"][data-status="accepted"]')).toHaveCount(1);
  });
});

test.describe("real thumbnails and re-check", () => {
  test("R9 the grid and the cover use the worker's -thumb.webp after the check (A9)", async ({ page }) => {
    test.setTimeout(VERDICT + 60_000);
    const c = await characterWith(page, "R9 thumbs", [webpA()]);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("OK", { timeout: VERDICT });
    await page.reload();
    await expect(photoLi(page, c.ids[0]).locator("img")).toHaveAttribute("src", new RegExp(`/photos/${c.ids[0]}-thumb\\.webp`));
    const header = page.locator("h1[data-testid=character-name]").locator("xpath=../..").locator("img").first();
    await expect(header).toHaveAttribute("src", /-thumb\.webp/);
    // The thumbnail is really there and loads (natural size about 256 px).
    const w = await photoLi(page, c.ids[0]).locator("img").evaluate(async (el: HTMLImageElement) => {
      if (!el.complete) await new Promise((r) => el.addEventListener("load", r, { once: true }));
      return Math.max(el.naturalWidth, el.naturalHeight);
    });
    expect(w).toBeLessThanOrEqual(256);
    expect(w).toBeGreaterThan(64);
  });

  test("R10 Re-check of a rejected photo with the real worker comes back with the same verdict", async ({ page }) => {
    test.setTimeout(2 * VERDICT + 60_000);
    const c = await characterWith(page, "R10 recheck", [webpA(), img("gradient.png", "image/png")]);
    await page.goto(`/characters/${c.id}`);
    const flat = statusOf(page, c.ids[1]);
    await expect(flat).toHaveAttribute("data-reason", "no_face", { timeout: VERDICT });
    await photoLi(page, c.ids[1]).getByTestId("photo-recheck").click();
    await expect(flat).toHaveAttribute("data-reason", "no_face", { timeout: VERDICT });
    await expect(statusOf(page, c.ids[0])).toHaveText("OK");
    await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
    const api = await apiPhotos(page.request, c.id);
    expect(api.find((p) => p.id === c.ids[1])?.rejectReason).toBe("no_face");
  });
});
