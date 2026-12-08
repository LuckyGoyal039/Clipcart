/**
 * Hostile tester 2: live status / polling of the photo check.
 * Plan: try1-planB.md §4 hooks/use-photo-polling.ts: "Polls GET /photos every 2 s, then every 4 s
 * after 30 s, while any photo is uploaded/analyzing. It pauses on a hidden tab and stops when
 * nothing is pending. After 10 min it stops and shows 'Still checking. Is the worker running?'
 * with a retry button. When it settles it calls onChanged() so the character readiness refreshes."
 */
import type { Page } from "@playwright/test";
import {
  allowConsole,
  apiPhotos,
  characterWith,
  expect,
  expectReadable,
  isPhotosGet,
  photoLi,
  settle,
  statusOf,
  test,
  webpA,
} from "./ui-helpers";

/** Records the time of every GET /characters/{id}/photos the page sends. */
function photoGets(page: Page) {
  const times: number[] = [];
  page.on("request", (r) => {
    if (isPhotosGet(r.url(), r.method())) times.push(Date.now());
  });
  return times;
}
const gaps = (t: number[]) => t.slice(1).map((x, i) => x - t[i]);

test.describe("polling", () => {
  test("P1: polls about every 2 s while a photo is Queued", async ({ page }) => {
    const c = await characterWith(page, "P1", [webpA()]);
    const times = photoGets(page);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("Queued");
    await page.waitForTimeout(16_000);
    // first request is the initial load; the next one is scheduled 2 s after each response
    const g = gaps(times.slice(1));
    expect(g.length, `gaps: ${g.join(",")}`).toBeGreaterThanOrEqual(3);
    for (const x of g) expect(x, `gaps: ${g.join(",")}`).toBeGreaterThanOrEqual(1_900);
    const sorted = [...g].sort((a, b) => a - b);
    expect(sorted[Math.floor(sorted.length / 2)], `gaps: ${g.join(",")}`).toBeLessThan(4_500);
  });

  test("P2: slows to about every 4 s after 30 s", async ({ page }) => {
    test.setTimeout(150_000);
    const c = await characterWith(page, "P2", [webpA()]);
    const times = photoGets(page);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("Queued");
    const t0 = Date.now();
    await page.waitForTimeout(50_000);
    const late = times.filter((t) => t - t0 > 33_000);
    expect(late.length).toBeGreaterThanOrEqual(2);
    for (const x of gaps(late)) {
      expect(x).toBeGreaterThanOrEqual(3_900);
      expect(x).toBeLessThan(6_000);
    }
  });

  test("P3: stops polling once nothing is pending", async ({ page, fake }) => {
    const c = await characterWith(page, "P3", [webpA()]);
    const times = photoGets(page);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("Queued");
    await settle(fake, c.id);
    await expect(statusOf(page, c.ids[0])).toHaveText("OK");
    await page.waitForTimeout(1_000);
    const n = times.length;
    await page.waitForTimeout(8_000);
    expect(times.length - n).toBe(0);
  });

  test("P4: a page opened with every photo settled does not poll", async ({ page, fake }) => {
    const c = await characterWith(page, "P4", [webpA()]);
    await settle(fake, c.id);
    const times = photoGets(page);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("OK");
    await page.waitForTimeout(7_000);
    expect(times.length).toBe(1);
  });

  test("P5: pauses while the tab is hidden and resumes at once when it is visible again", async ({ page, fake }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __h2hidden: boolean };
      w.__h2hidden = false;
      Object.defineProperty(Document.prototype, "hidden", { configurable: true, get: () => w.__h2hidden });
      Object.defineProperty(Document.prototype, "visibilityState", { configurable: true, get: () => (w.__h2hidden ? "hidden" : "visible") });
    });
    const c = await characterWith(page, "P5", [webpA()]);
    const times = photoGets(page);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("Queued");
    await page.evaluate(() => {
      (window as unknown as { __h2hidden: boolean }).__h2hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(3_000); // at most one tick that was already scheduled
    const n = times.length;
    await page.waitForTimeout(7_000);
    expect(times.length - n, "requests while hidden").toBe(0);
    // While hidden the photo is accepted; the page must catch up as soon as it is visible.
    await settle(fake, c.id);
    await page.waitForTimeout(500);
    const before = times.length;
    const t = Date.now();
    await page.evaluate(() => {
      (window as unknown as { __h2hidden: boolean }).__h2hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(statusOf(page, c.ids[0])).toHaveText("OK", { timeout: 5_000 });
    expect(times.length).toBeGreaterThan(before);
    expect(times[before] - t).toBeLessThan(1_000);
  });

  for (const theme of ["light", "dark"] as const) {
    test.describe(`stall (${theme})`, () => {
      test.use({ theme });
      test(`P6 ${theme}: after 10 min it stops, says "Still checking. Is the worker running?", Retry resumes`, async ({ page, fake }) => {
        const c = await characterWith(page, `P6 ${theme}`, [webpA()]);
        await page.clock.install();
        const times = photoGets(page);
        await page.goto(`/characters/${c.id}`);
        await expect(statusOf(page, c.ids[0])).toHaveText("Queued");
        await expect(page.getByTestId("photo-check-stalled")).toHaveCount(0);
        await page.clock.fastForward("10:30");
        await page.clock.fastForward("00:05");
        const banner = page.getByTestId("photo-check-stalled");
        await expect(banner).toBeVisible();
        await expect(banner).toContainText("Still checking. Is the worker running?");
        await expectReadable(banner.locator("span"));
        const n = times.length;
        await page.clock.fastForward("00:30");
        await page.waitForTimeout(1_000);
        expect(times.length - n, "no polling once stalled").toBe(0);
        await settle(fake, c.id);
        await banner.getByRole("button", { name: "Retry" }).click();
        await expect(statusOf(page, c.ids[0])).toHaveText("OK");
        await expect(banner).toHaveCount(0);
        await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
      });
    });
  }

  test("P7: a failing poll (500) does not stop the live status", async ({ page, fake }) => {
    const c = await characterWith(page, "P7", [webpA()]);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("Queued");
    allowConsole(page, /status of 500/);
    let failed = 0;
    await page.route(/\/api\/v1\/characters\/[0-9a-f-]{36}\/photos$/, async (route) => {
      if (route.request().method() === "GET" && failed < 2) {
        failed++;
        return route.fulfill({ status: 500, contentType: "application/problem+json", body: JSON.stringify({ title: "boom", status: 500, code: "INTERNAL" }) });
      }
      return route.continue();
    });
    await expect.poll(() => failed, { timeout: 15_000 }).toBe(2);
    await settle(fake, c.id);
    await expect(statusOf(page, c.ids[0])).toHaveText("OK", { timeout: 15_000 });
    await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
  });

  test("P8: slow network: polls never overlap and the verdict still arrives", async ({ page, fake }) => {
    const c = await characterWith(page, "P8", [webpA()]);
    let inFlight = 0;
    let maxInFlight = 0;
    await page.route(/\/api\/v1\/characters\/[0-9a-f-]{36}\/photos$/, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 3_500));
      try {
        await route.continue();
      } finally {
        inFlight--;
      }
    });
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("Queued", { timeout: 20_000 });
    await page.waitForTimeout(9_000);
    await settle(fake, c.id);
    await expect(statusOf(page, c.ids[0])).toHaveText("OK", { timeout: 25_000 });
    expect(maxInFlight).toBe(1);
  });

  test("P9: reload while Checking keeps the state and still gets the verdict", async ({ page, fake }) => {
    const c = await characterWith(page, "P9", [webpA()]);
    await page.goto(`/characters/${c.id}`);
    const claim = await fake.claim(c.id);
    await expect(statusOf(page, c.ids[0])).toHaveText("Checking");
    await page.reload();
    await expect(statusOf(page, c.ids[0])).toHaveText("Checking");
    await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "analyzing");
    await fake.release(claim);
    await expect(statusOf(page, c.ids[0])).toHaveText("OK");
    await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready");
  });

  test("P10: back navigation to a character still being checked resumes the live status", async ({ page, fake }) => {
    const c = await characterWith(page, "P10", [webpA()]);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("Queued");
    await page.getByRole("link", { name: "Characters", exact: true }).first().click();
    await page.waitForURL(/\/characters$/);
    await expect(page.getByTestId("character-card").filter({ hasText: "P10" })).toContainText("checking photos");
    const claim = await fake.claim(c.id);
    await page.goBack();
    await page.waitForURL(new RegExp(`/characters/${c.id}$`));
    await expect(statusOf(page, c.ids[0])).toHaveText("Checking");
    await fake.release(claim);
    await expect(statusOf(page, c.ids[0])).toHaveText("OK");
    await expect(page.getByTestId("readiness-state")).toHaveText("Ready to generate");
    await page.goForward();
    await page.waitForURL(/\/characters$/);
    await expect(page.getByTestId("character-card").filter({ hasText: "P10" })).toContainText("ready to generate");
  });

  test("P11: two tabs on the same character both get the verdict live", async ({ page, fake, context }) => {
    const c = await characterWith(page, "P11", [webpA(), webpA()]);
    const other = await context.newPage();
    await page.goto(`/characters/${c.id}`);
    await other.goto(`/characters/${c.id}`);
    await settle(fake, c.id, { [c.ids[1]]: { status: "rejected", reason: "different_person" } });
    for (const p of [page, other]) {
      await expect(statusOf(p, c.ids[0])).toHaveText("OK");
      await expect(statusOf(p, c.ids[1])).toHaveText("Looks like a different person");
      await expect(p.getByTestId("readiness-state")).toHaveText("Ready to generate");
    }
    await other.close();
  });

  test("P12: leaving the page stops the polling", async ({ page }) => {
    const c = await characterWith(page, "P12", [webpA()]);
    const times = photoGets(page);
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("Queued");
    await page.getByRole("link", { name: "Characters", exact: true }).first().click();
    await page.waitForURL(/\/characters$/);
    await page.waitForTimeout(500);
    const n = times.length;
    await page.waitForTimeout(6_000);
    expect(times.length - n).toBe(0);
  });

  test("P14: verdict lands between the character load and the photo-list load -> header readiness still refreshes", async ({ page, fake }) => {
    // Seen with the real worker (R5): the header loaded "Checking 1 photo…", the photo list loaded
    // already settled, so the polling hook never saw pending > 0 and never called onChanged().
    const c = await characterWith(page, "P14", [webpA()]);
    const claim = await fake.claim(c.id);
    let held = false;
    await page.route(/\/api\/v1\/characters\/[0-9a-f-]{36}\/photos$/, async (route) => {
      if (route.request().method() === "GET" && !held) {
        held = true;
        // The header (GET /characters/{id}) has answered "analyzing" by now; the verdict lands now.
        await fake.release(claim);
      }
      return route.continue();
    });
    await page.goto(`/characters/${c.id}`);
    await expect(statusOf(page, c.ids[0])).toHaveText("OK");
    // Plan §4: "When it settles it calls onChanged() so the character readiness refreshes."
    await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await page.getByTestId("prompt-input").fill("studio portrait");
    await expect(page.getByTestId("generate-button")).toBeEnabled();
  });

  test("P13: test hooks are stable: one li[data-photo-id] and one photo-status per API photo, data-status mirrors the API", async ({ page, fake }) => {
    const c = await characterWith(page, "P13", [webpA(), webpA(), webpA()]);
    await settle(fake, c.id, {
      [c.ids[1]]: { status: "rejected", reason: "multiple_faces" },
      [c.ids[2]]: { status: "accepted", role: "holdout" },
    });
    await page.goto(`/characters/${c.id}`);
    const api = await apiPhotos(page.request, c.id);
    await expect(page.locator('[data-testid="photo-list"] li')).toHaveCount(api.length);
    await expect(page.getByTestId("photo-status")).toHaveCount(api.length);
    for (const p of api) {
      await expect(photoLi(page, p.id)).toHaveAttribute("data-status", p.status);
      await expect(statusOf(page, p.id)).toHaveAttribute("data-status", p.status);
      await expect(statusOf(page, p.id)).toHaveAttribute("data-reason", p.rejectReason ?? "");
      if (p.isReference) await expect(photoLi(page, p.id).getByTestId("photo-ref")).toBeVisible();
    }
    await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", /^(analyzing|ready|needs_photos)$/);
  });
});
