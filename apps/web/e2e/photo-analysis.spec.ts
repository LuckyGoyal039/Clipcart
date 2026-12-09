import fs from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { FIXTURE, signUp } from "./support/flow";
import { FakeAnalyzer, byContentType, characterIdFromUrl, noFacePng, waitForChecks } from "./support/fake-analyzer";

/**
 * Upload -> Queued/Checking -> OK (Ref) / "No face found", readiness, re-check and delete, in the
 * light and the dark theme. The fake analyzer plays the worker (see support/fake-analyzer.ts);
 * if a real analyzer takes the job first, only the final states are asserted.
 */

/** WCAG contrast of an element's text against its effective (composited) background. */
async function contrast(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const chain: string[] = [];
    for (let n: Element | null = node; n; n = n.parentElement) chain.push(getComputedStyle(n).backgroundColor);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 1, 1);
    for (const bg of chain.reverse()) {
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, 1, 1);
    }
    const bg = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
    ctx.fillStyle = getComputedStyle(node).color;
    ctx.fillRect(0, 0, 1, 1);
    const fg = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
    const lum = ([r, g, b]: number[]) => {
      const f = (v: number) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
}

async function expectReadable(badges: Locator) {
  const n = await badges.count();
  expect(n).toBeGreaterThan(0);
  for (let i = 0; i < n; i++) {
    const ratio = await contrast(badges.nth(i));
    expect(ratio, `badge ${i} contrast`).toBeGreaterThanOrEqual(3);
  }
}

const photoLi = (page: Page, contentType: "webp" | "png", ids: Record<string, string>) =>
  page.locator(`[data-testid="photo-list"] li[data-photo-id="${ids[contentType]}"]`);

for (const theme of ["light", "dark"] as const) {
  test.describe(`photo analysis (${theme} theme)`, () => {
    const email = testEmail(`pa-${theme}-`);
    let fake: FakeAnalyzer;

    test.beforeAll(() => {
      fake = new FakeAnalyzer();
    });
    test.afterAll(async () => {
      await fake?.close();
      await deleteTestUsers([email]);
    });

    test("upload, checking, accepted and rejected, readiness, re-check and delete", async ({ page }) => {
      test.setTimeout(240_000); // many round trips; a dev server on a busy laptop can take 2 s each
      if (theme === "dark") {
        await page.addInitScript(() => localStorage.setItem("clipcart-theme", "dark"));
      }
      page.on("dialog", (d) => void d.accept());
      await signUp(page, email);
      await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);

      // Create a character with fixture A and a flat PNG (no face).
      await page.goto("/characters/new");
      await page.getByTestId("character-name-input").fill(`Analysis ${theme}`);
      await page.getByTestId("consent-checkbox").check({ force: true });
      await page.getByTestId("photo-input").setInputFiles([FIXTURE, noFacePng()]);
      await expect(page.locator('[data-testid="upload-grid"] li[data-status="ready"]')).toHaveCount(2);
      await page.getByTestId("create-character").click();
      await page.waitForURL(/\/characters\/[0-9a-f-]{36}$/, { timeout: 60_000 });
      const characterId = characterIdFromUrl(page);
      await expect(page.locator('[data-testid="photo-list"] li')).toHaveCount(2, { timeout: 30_000 });

      const claim = await fake.claim(characterId);
      const ids: Record<string, string> = {};
      const list = await page.request.get(`/api/v1/characters/${characterId}/photos`);
      for (const p of (await list.json()).data as { id: string; contentType: string }[]) {
        ids[p.contentType === "image/png" ? "png" : "webp"] = p.id;
      }

      if (!claim.realWorker) {
        // While the check runs: both photos are Queued/Checking, generation is blocked with a reason.
        const statuses = page.getByTestId("photo-status");
        await expect(statuses).toHaveCount(2);
        for (const s of await statuses.all()) await expect(s).toHaveAttribute("data-status", /^(uploaded|analyzing)$/);
        await expect(page.getByTestId("photo-status").first()).toHaveText(/Checking|Queued/);
        await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "analyzing");
        await expect(page.getByTestId("readiness-state")).toHaveText(/Checking 2 photos/);
        await page.getByTestId("prompt-input").fill("studio portrait");
        await expect(page.getByTestId("generate-button")).toBeDisabled();
        await expect(page.getByText("Photos are still being checked")).toBeVisible();
        await expectReadable(page.getByTestId("photo-status"));
      }

      await fake.release(claim, byContentType);
      await waitForChecks(page);

      const a = photoLi(page, "webp", ids);
      const flat = photoLi(page, "png", ids);
      await expect(a.getByTestId("photo-status")).toHaveAttribute("data-status", "accepted");
      await expect(a.getByTestId("photo-status")).toHaveText("OK");
      await expect(a.getByTestId("photo-ref")).toBeVisible();
      await expect(flat.getByTestId("photo-status")).toHaveAttribute("data-status", "rejected");
      await expect(flat.getByTestId("photo-status")).toHaveAttribute("data-reason", "no_face");
      await expect(flat.getByTestId("photo-status")).toHaveText("No face found");
      await expect(flat.getByTestId("photo-ref")).toHaveCount(0);
      await expect(flat.getByTestId("photo-status")).toHaveAttribute("title", /clearly visible/);
      await expectReadable(page.getByTestId("photo-status"));

      // Readiness flips to ready; the composer is no longer blocked.
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
      await expect(page.getByTestId("readiness-counts")).toHaveText(/1 accepted · 1 rejected · 0 checking · 0 holdout/);
      await page.getByTestId("prompt-input").fill("studio portrait");
      await expect(page.getByTestId("generate-button")).toBeEnabled();

      // Re-check the rejected photo: back to Queued/Checking (asserted while the fake holds the job), then the verdict again.
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/photos/analyze") && r.request().method() === "POST"),
        flat.getByTestId("photo-recheck").click(),
      ]);
      const again = await fake.claim(characterId);
      if (!again.realWorker) {
        await expect(flat.getByTestId("photo-status")).toHaveAttribute("data-status", /^(uploaded|analyzing)$/);
      }
      await fake.release(again, byContentType);
      await expect(flat.getByTestId("photo-status")).toHaveAttribute("data-reason", "no_face", { timeout: 30_000 });
      await expect(a.getByTestId("photo-status")).toHaveAttribute("data-status", "accepted");

      // Delete the rejected photo: the list and the counts update.
      await flat.hover();
      await flat.getByRole("button", { name: "Delete photo" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
      await expect(page.locator('[data-testid="photo-list"] li')).toHaveCount(1);
      await expect(page.getByTestId("readiness-counts")).toHaveText(/1 accepted · 0 rejected · 0 checking/);
      await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
    });
  });
}

// ---------------------------------------------------------------- regressions (hostile round 1)
test.describe("photo analysis regressions", () => {
  const email = testEmail("pa-reg-");
  let fake: FakeAnalyzer;
  test.beforeAll(() => {
    fake = new FakeAnalyzer();
  });
  test.afterAll(async () => {
    await fake?.close();
    await deleteTestUsers([email]);
  });

  /** A character with fixture A uploaded through the API (its check is queued, not settled). */
  async function characterWithA(page: Page, name: string) {
    const res = await page.request.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } });
    expect(res.status()).toBe(201);
    const id = (await res.json()).id as string;
    const data = fs.readFileSync(FIXTURE);
    const t = await page.request.post(`/api/v1/characters/${id}/photos/uploads`, {
      data: { files: [{ fileName: "a.webp", contentType: "image/webp", sizeBytes: data.length }] },
    });
    const [u] = (await t.json()).uploads as { photoId: string; uploadUrl: string; headers: Record<string, string> }[];
    expect((await page.request.fetch(u.uploadUrl, { method: "PUT", data, headers: u.headers })).ok()).toBeTruthy();
    expect((await page.request.post(`/api/v1/characters/${id}/photos/complete`, { data: { photoIds: [u.photoId] } })).status()).toBe(202);
    return { id, photoId: u.photoId };
  }

  test("the header refreshes when the verdict lands between the character load and the photo-list load", async ({ page }) => {
    test.setTimeout(180_000);
    await signUp(page, email);
    const c = await characterWithA(page, "Race header");
    const claim = await fake.claim(c.id);
    let held = false;
    await page.route(/\/api\/v1\/characters\/[0-9a-f-]{36}\/photos$/, async (route) => {
      if (route.request().method() === "GET" && !held) {
        held = true;
        await fake.release(claim); // the header already said "analyzing"; the verdict lands now
      }
      return route.continue();
    });
    await page.goto(`/characters/${c.id}`);
    await expect(page.getByTestId("photo-status")).toHaveText("OK");
    await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await page.getByTestId("prompt-input").fill("studio portrait");
    await expect(page.getByTestId("generate-button")).toBeEnabled();
  });

  test("re-check of a failed check goes back to Queued and polls to the verdict; the header never spins for it", async ({ page }) => {
    test.setTimeout(180_000);
    await page.goto("/sign-in");
    await page.getByTestId("auth-email").fill(email);
    await page.getByTestId("auth-password").fill("password123");
    await page.getByTestId("auth-submit").click();
    await page.waitForURL("**/create", { timeout: 30_000 });
    const c = await characterWithA(page, "Failed check");
    await fake.failCheck(c.id, c.photoId, "STORAGE_ERROR");
    await page.goto(`/characters/${c.id}`);
    const badge = page.getByTestId("photo-status");
    await expect(badge).toHaveText("Check failed");
    await expect(page.getByTestId("readiness-state").locator("svg.animate-spin")).toHaveCount(0);
    await expect(page.getByTestId("readiness-state")).not.toHaveText(/Checking/);

    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/photos/analyze") && r.request().method() === "POST"),
      page.getByTestId("photo-recheck").click(),
    ]);
    const claim = await fake.claim(c.id);
    if (!claim.realWorker) await expect(badge).toHaveText(/Queued|Checking/);
    await expect(badge).not.toHaveAttribute("data-error", /.+/);
    await fake.release(claim);
    await expect(badge).toHaveText("OK", { timeout: 30_000 });
    await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
  });
});
