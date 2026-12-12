/** (Adopted from the hostile round.)
 * Profile page (was /account) + delete dialog (plan §2.2, §2.1 error codes, §5 e2e-extra), light and dark.
 * Non-destructive tests share one user per theme; error paths that would delete use page.route stubs.
 * Real deletes use their own users.
 */
import { expect, test, type Page, type Route } from "@playwright/test";
import {
  PAGE_LOAD,
  PASSWORD,
  THEMES,
  assertTheme,
  cleanupUsers,
  colorsOf,
  contrast,
  newUser,
  themedContext,
  userExists,
  type Theme,
  type U,
} from "./h3-support";

const users: Partial<Record<Theme, U>> = {};

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  for (const t of THEMES) users[t] = await newUser(browser, baseURL!, `acct-${t}`);
});
test.afterAll(async () => {
  await cleanupUsers();
});

const problem = (status: number, code: string, detail: string) => (route: Route) =>
  route.fulfill({
    status,
    contentType: "application/problem+json",
    body: JSON.stringify({ type: "about:blank", title: code, status, code, detail, requestId: "req_h3" }),
  });

async function openAccount(page: Page, theme?: Theme) {
  await page.goto("/profile");
  if (theme) await assertTheme(page, theme);
  await expect(page.getByTestId("account-delete-open")).toBeVisible({ timeout: PAGE_LOAD });
}

async function openDialog(page: Page) {
  await page.getByTestId("account-delete-open").click();
  const dialog = page.getByRole("dialog", { name: "Delete your account?" });
  await expect(dialog).toBeVisible();
  return dialog;
}

function countDeletes(page: Page) {
  const c = { n: 0 };
  page.on("request", (r) => {
    if (r.method() === "DELETE" && new URL(r.url()).pathname === "/api/v1/account") c.n++;
  });
  return c;
}

test("signed out: /profile (and the old /account) redirect to /sign-in", async ({ page }) => {
  await page.goto("/account");
  await page.waitForURL("**/sign-in", { timeout: PAGE_LOAD });
  await page.goto("/profile");
  await page.waitForURL("**/sign-in", { timeout: PAGE_LOAD });
});

for (const theme of THEMES) {
  test.describe(`[${theme}]`, () => {
    test("page: header 'Profile', the user's email, Danger zone card, Profile in the avatar menu", async ({ browser, baseURL }) => {
      const u = users[theme]!;
      const ctx = await themedContext(browser, baseURL!, u.state, theme);
      const page = await ctx.newPage();
      await openAccount(page, theme);
      await expect(page.getByRole("heading", { name: "Profile", level: 1 })).toBeVisible();
      await expect(page.getByTestId("account-email")).toHaveText(u.email);
      const dz = page.getByTestId("danger-zone");
      await expect(dz).toContainText("Danger zone");
      await expect(dz).toContainText("cannot be undone");
      // No Account link in the sidebar any more: Profile is in the avatar menu.
      await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Account" })).toHaveCount(0);
      await page.getByTestId("user-menu").click();
      await expect(page.getByTestId("user-menu-profile")).toHaveAttribute("href", "/profile");
      await page.keyboard.press("Escape");
      await expect(page).toHaveTitle(/Profile/);
      await ctx.close();
    });

    test("Danger zone heading and dialog text are readable (contrast >= 4.5:1)", async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, users[theme]!.state, theme);
      const page = await ctx.newPage();
      await openAccount(page, theme);
      const h = await colorsOf(page, '[data-testid="danger-zone"] h2');
      expect(contrast(h.fg, h.bg), "danger zone heading").toBeGreaterThanOrEqual(4.5);
      await openDialog(page);
      const t = await colorsOf(page, "#delete-account-title");
      expect(contrast(t.fg, t.bg), "dialog title").toBeGreaterThanOrEqual(4.5);
      const warn = await colorsOf(page, "dialog p.text-bad");
      expect(contrast(warn.fg, warn.bg), "'cannot be undone' line").toBeGreaterThanOrEqual(4.5);
      // the dialog surface follows the theme
      const bg = t.bg.reduce((a, b) => a + b, 0) / 3;
      if (theme === "dark") expect(bg).toBeLessThan(80);
      else expect(bg).toBeGreaterThan(180);
      await ctx.close();
    });

    test("dialog: native modal (<dialog> via showModal), lists what is deleted, says it cannot be undone", async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, users[theme]!.state, theme);
      const page = await ctx.newPage();
      await openAccount(page, theme);
      const dialog = await openDialog(page);
      expect(await page.locator("dialog").evaluate((d) => d.matches(":modal"))).toBe(true);
      for (const word of ["characters", "photos", "face data", "image", "history"]) await expect(dialog).toContainText(word);
      await expect(dialog).toContainText("This cannot be undone.");
      await expect(page.getByLabel("Type your email to confirm")).toBeVisible();
      await expect(page.getByLabel("Password")).toBeVisible();
      await ctx.close();
    });

    test("focus moves into the dialog on open, Tab stays inside, Escape closes, focus returns to the opener; no request", async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, users[theme]!.state, theme);
      const page = await ctx.newPage();
      const deletes = countDeletes(page);
      await openAccount(page, theme);
      await page.getByTestId("account-delete-open").focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("dialog[open]")).toBeVisible();
      expect(await page.evaluate(() => !!document.activeElement?.closest("dialog"))).toBe(true);
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Tab");
        const inside = await page.evaluate(() => !!document.activeElement?.closest("dialog") || document.activeElement === document.body);
        expect(inside, `Tab #${i + 1} stays in the dialog`).toBe(true);
      }
      await page.keyboard.press("Escape");
      await expect(page.locator("dialog[open]")).toHaveCount(0);
      await expect(page.getByTestId("account-delete-open")).toBeFocused();
      expect(deletes.n).toBe(0);
      await ctx.close();
    });

    test("Cancel closes and sends no request (plan §5)", async ({ browser, baseURL }) => {
      const ctx = await themedContext(browser, baseURL!, users[theme]!.state, theme);
      const page = await ctx.newPage();
      const deletes = countDeletes(page);
      await openAccount(page, theme);
      await openDialog(page);
      await page.getByTestId("account-delete-email").fill(users[theme]!.email);
      await page.getByTestId("account-delete-password").fill(PASSWORD);
      await page.getByTestId("account-delete-cancel").click();
      await expect(page.locator("dialog[open]")).toHaveCount(0);
      await page.waitForTimeout(500);
      expect(deletes.n).toBe(0);
      expect(await userExists(users[theme]!.email)).toBe(true);
      await ctx.close();
    });

    test("wrong password (real server): 403 message inline as role=alert, dialog stays open, nothing deleted", async ({ browser, baseURL }) => {
      const u = users[theme]!;
      const ctx = await themedContext(browser, baseURL!, u.state, theme);
      const page = await ctx.newPage();
      await openAccount(page, theme);
      await openDialog(page);
      await page.getByTestId("account-delete-email").fill(u.email);
      await page.getByTestId("account-delete-password").fill("definitely-wrong");
      await page.getByTestId("account-delete-submit").click();
      const err = page.getByTestId("account-delete-error");
      await expect(err).toContainText("Nothing was deleted", { timeout: 15_000 });
      await expect(err).toHaveAttribute("role", "alert");
      await expect(page.locator("dialog[open]")).toBeVisible();
      await expect(page.getByTestId("account-delete-submit")).toBeEnabled();
      const c = await colorsOf(page, '[data-testid="account-delete-error"]');
      expect(contrast(c.fg, c.bg), "error text contrast").toBeGreaterThanOrEqual(4.5);
      expect(await userExists(u.email)).toBe(true);
      await page.goto("/characters");
      await expect(page).toHaveURL(/\/characters$/);
      await ctx.close();
    });
  });
}

test.describe("submit guard (plan §2.2: disabled until the email matches and the password is not empty)", () => {
  test("empty, wrong email, prefix of email, email+suffix, no password -> disabled", async ({ browser, baseURL }) => {
    const u = users.light!;
    const ctx = await browser.newContext({ baseURL, storageState: u.state });
    const page = await ctx.newPage();
    await openAccount(page);
    await openDialog(page);
    const submit = page.getByTestId("account-delete-submit");
    const email = page.getByTestId("account-delete-email");
    const pw = page.getByTestId("account-delete-password");
    await expect(submit).toBeDisabled();
    await pw.fill(PASSWORD);
    for (const v of ["", "someone@test.clipcart.local", u.email.slice(0, -1), u.email + "x", "x" + u.email]) {
      await email.fill(v);
      await expect(submit, `email "${v}"`).toBeDisabled();
    }
    await email.fill(u.email);
    await pw.fill("");
    await expect(submit).toBeDisabled();
    await ctx.close();
  });

  test("email matches trimmed and case-insensitively (plan §2.1 step 1) -> enabled", async ({ browser, baseURL }) => {
    const u = users.light!;
    const ctx = await browser.newContext({ baseURL, storageState: u.state });
    const page = await ctx.newPage();
    await openAccount(page);
    await openDialog(page);
    await page.getByTestId("account-delete-password").fill("x");
    await page.getByTestId("account-delete-email").fill(`  ${u.email.toUpperCase()}  `);
    await expect(page.getByTestId("account-delete-submit")).toBeEnabled();
    await ctx.close();
  });

  test("trimmed + upper-case email is accepted by the server too (stubbed 403 after server-side email check is not reached)", async ({ browser, baseURL }) => {
    // Real server: the confirmation passes (so we get 403 INVALID_PASSWORD, not 422 CONFIRMATION_MISMATCH).
    const u = users.dark!;
    const ctx = await browser.newContext({ baseURL, storageState: u.state });
    const page = await ctx.newPage();
    await openAccount(page);
    await openDialog(page);
    await page.getByTestId("account-delete-email").fill(`  ${u.email.toUpperCase()} `);
    await page.getByTestId("account-delete-password").fill("wrong-password-x");
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "DELETE" && r.url().endsWith("/api/v1/account")),
      page.getByTestId("account-delete-submit").click(),
    ]);
    expect(res.status()).toBe(403);
    expect((await res.json()).code).toBe("INVALID_PASSWORD");
    await ctx.close();
  });

  test("password input is capped at 128 characters (plan §2.1: password 1..128)", async ({ browser, baseURL }) => {
    const ctx = await browser.newContext({ baseURL, storageState: users.light!.state });
    const page = await ctx.newPage();
    await openAccount(page);
    await openDialog(page);
    const pw = page.getByTestId("account-delete-password");
    await pw.fill("a".repeat(200));
    expect((await pw.inputValue()).length).toBeLessThanOrEqual(128);
    await expect(pw).toHaveAttribute("type", "password");
    await ctx.close();
  });

  test("reopening the dialog clears the typed email, password and the previous error", async ({ browser, baseURL }) => {
    const u = users.light!;
    const ctx = await browser.newContext({ baseURL, storageState: u.state });
    const page = await ctx.newPage();
    await page.route("**/api/v1/account", problem(403, "INVALID_PASSWORD", "That password is not right. Nothing was deleted."));
    await openAccount(page);
    await openDialog(page);
    await page.getByTestId("account-delete-email").fill(u.email);
    await page.getByTestId("account-delete-password").fill("nope");
    await page.getByTestId("account-delete-submit").click();
    await expect(page.getByTestId("account-delete-error")).toBeVisible();
    await page.getByTestId("account-delete-cancel").click();
    await openDialog(page);
    await expect(page.getByTestId("account-delete-email")).toHaveValue("");
    await expect(page.getByTestId("account-delete-password")).toHaveValue("");
    await expect(page.getByTestId("account-delete-error")).toHaveCount(0);
    await ctx.close();
  });
});

test.describe("error states shown inline (plan §2.1 codes, §2.2 'Errors show inline')", () => {
  const cases: [number, string, string][] = [
    [422, "CONFIRMATION_MISMATCH", "Type your account email exactly to confirm."],
    [503, "STORAGE_UNAVAILABLE", "Could not delete your files. Nothing was removed; try again."],
    [500, "ACCOUNT_DELETE_FAILED", "Your files were removed but your account was not deleted. Try again."],
    [401, "UNAUTHENTICATED", "You need to sign in."],
  ];
  for (const [status, code, detail] of cases) {
    test(`${status} ${code}: detail shown, dialog stays open, can retry`, async ({ browser, baseURL }) => {
      const u = users.dark!;
      const ctx = await themedContext(browser, baseURL!, u.state, "dark");
      const page = await ctx.newPage();
      const deletes = countDeletes(page);
      await page.route("**/api/v1/account", problem(status, code, detail));
      await openAccount(page, "dark");
      await openDialog(page);
      await page.getByTestId("account-delete-email").fill(u.email);
      await page.getByTestId("account-delete-password").fill(PASSWORD);
      await page.getByTestId("account-delete-submit").click();
      await expect(page.getByTestId("account-delete-error")).toHaveText(detail);
      await expect(page.locator("dialog[open]")).toBeVisible();
      await expect(page).toHaveURL(/\/profile$/);
      await expect(page.getByTestId("account-delete-submit")).toBeEnabled();
      await page.getByTestId("account-delete-submit").click();
      await expect.poll(() => deletes.n).toBe(2);
      await ctx.close();
    });
  }

  test("network failure: a readable message, not a crash", async ({ browser, baseURL }) => {
    const u = users.light!;
    const ctx = await browser.newContext({ baseURL, storageState: u.state });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/v1/account", (r) => r.abort("internetdisconnected"));
    await openAccount(page);
    await openDialog(page);
    await page.getByTestId("account-delete-email").fill(u.email);
    await page.getByTestId("account-delete-password").fill(PASSWORD);
    await page.getByTestId("account-delete-submit").click();
    await expect(page.getByTestId("account-delete-error")).toContainText(/reach the server|went wrong/);
    expect(errors).toEqual([]);
    await ctx.close();
  });

  test("a non-JSON 502 from a proxy shows an inline error (no uncaught exception, button usable again)", async ({ browser, baseURL }) => {
    const u = users.light!;
    const ctx = await browser.newContext({ baseURL, storageState: u.state });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/v1/account", (r) => r.fulfill({ status: 502, contentType: "text/html", body: "<html>Bad gateway</html>" }));
    await openAccount(page);
    await openDialog(page);
    await page.getByTestId("account-delete-email").fill(u.email);
    await page.getByTestId("account-delete-password").fill(PASSWORD);
    await page.getByTestId("account-delete-submit").click();
    await expect(page.getByTestId("account-delete-error")).toBeVisible();
    await expect(page.getByTestId("account-delete-submit")).toBeEnabled();
    expect(errors).toEqual([]);
    await ctx.close();
  });
});

test("while the request is in flight: submit busy, Cancel disabled, Escape ignored, double click sends one request", async ({ browser, baseURL }) => {
  const u = users.light!;
  const ctx = await browser.newContext({ baseURL, storageState: u.state });
  const page = await ctx.newPage();
  const deletes = countDeletes(page);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route("**/api/v1/account", async (route) => {
    await gate;
    await problem(403, "INVALID_PASSWORD", "That password is not right. Nothing was deleted.")(route);
  });
  await openAccount(page);
  await openDialog(page);
  await page.getByTestId("account-delete-email").fill(u.email);
  await page.getByTestId("account-delete-password").fill(PASSWORD);
  const submit = page.getByTestId("account-delete-submit");
  await submit.dblclick();
  await expect(page.getByTestId("account-delete-cancel")).toBeDisabled();
  await expect(submit).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toBeVisible();
  release();
  await expect(page.getByTestId("account-delete-error")).toBeVisible();
  expect(deletes.n).toBe(1);
  await ctx.close();
});

test("filesPending 200: the plan's partial-delete message is shown to the user (plan §2.1 step 5)", async ({ browser, baseURL }) => {
  const u = users.light!;
  const ctx = await browser.newContext({ baseURL, storageState: u.state });
  const page = await ctx.newPage();
  const msg =
    "Your account is deleted. A few image files could not be removed yet; the cleanup job removes them automatically (usually within 2 days).";
  await page.route("**/api/v1/account", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ deleted: { characters: 0, photos: 0, generations: 0, images: 0, jobs: 0, objects: 3 }, filesPending: true, message: msg }),
    }),
  );
  await openAccount(page);
  await openDialog(page);
  await page.getByTestId("account-delete-email").fill(u.email);
  await page.getByTestId("account-delete-password").fill(PASSWORD);
  await page.getByTestId("account-delete-submit").click();
  // The DELETE is mocked, so the session is still valid and "/" sends a signed-in person on to /home.
  await page.waitForURL((url) => ["/", "/home"].includes(new URL(url).pathname), { timeout: 30_000 });
  await expect(page.getByText(msg)).toBeVisible();
  await ctx.close();
});

for (const theme of THEMES) {
  test(`[${theme}] real delete by keyboard only: lands on /, signed out, protected pages redirect, user row gone, old cookie gets 401 on a write`, async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const u = await newUser(browser, baseURL!, `real-${theme}`);
    const ctx = await themedContext(browser, baseURL!, u.state, theme);
    const page = await ctx.newPage();
    await openAccount(page, theme);
    await page.getByTestId("account-delete-open").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("dialog[open]")).toBeVisible();
    await page.getByTestId("account-delete-email").focus();
    await page.keyboard.type(u.email);
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("account-delete-password")).toBeFocused();
    await page.keyboard.type(PASSWORD);
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "DELETE" && r.url().endsWith("/api/v1/account"), { timeout: 60_000 }),
      page.keyboard.press("Enter"),
    ]);
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.filesPending).toBe(false);
    await page.waitForURL((url) => new URL(url).pathname === "/", { timeout: 30_000 });
    await assertTheme(page, theme);
    await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible({ timeout: PAGE_LOAD });
    await expect(page.getByRole("link", { name: "Open studio" })).toHaveCount(0);
    for (const p of ["/characters", "/profile"]) {
      await page.goto(p);
      await page.waitForURL("**/sign-in", { timeout: PAGE_LOAD });
    }
    expect(await userExists(u.email)).toBe(false);
    // replay the old cookies on a write (plan §2.1 cookie cache: 401, not a 500)
    const old = await browser.newContext({ baseURL, storageState: u.state });
    const w = await old.request.post("/api/v1/characters", { data: { name: "Ghost", consent: { accepted: true, version: "2026-12-v1" } } });
    expect(w.status()).toBe(401);
    await old.close();
    await ctx.close();
  });
}

for (const theme of THEMES) {
  test(`[${theme}] phone width 390 px: Profile reachable from the top-bar avatar menu, dialog fits the screen, buttons visible, no horizontal scroll`, async ({ browser, baseURL }) => {
    const ctx = await themedContext(browser, baseURL!, users[theme]!.state, theme, { width: 390, height: 844 });
    const page = await ctx.newPage();
    await page.goto("/characters");
    await assertTheme(page, theme);
    await page.getByTestId("user-menu-mobile").click();
    await page.getByTestId("user-menu-profile").click();
    await page.waitForURL("**/profile");
    await expect(page.getByTestId("account-delete-open")).toBeVisible({ timeout: PAGE_LOAD });
    await openDialog(page);
    const box = await page.locator("dialog[open]").boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await page.getByTestId("account-delete-submit").scrollIntoViewIfNeeded();
    await expect(page.getByTestId("account-delete-submit")).toBeInViewport();
    await expect(page.getByTestId("account-delete-submit")).toHaveText("Delete everything");
    await expect(page.getByTestId("account-delete-cancel")).toBeInViewport();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await ctx.close();
  });
}
