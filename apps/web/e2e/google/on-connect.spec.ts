/**
 * Google ON (fake keys, playwright.google.config.ts; adopted from the hostile round). /connect-google states (success / error / retry /
 * link_start_failed), the sidebar "Google sign-in" entry and mobile key icon, keyboard access, visible focus,
 * light + dark readability, and the error-code allowlist.
 * Plan refs: FINAL-PLAN.md §1.3, §3 (oauth-errors, /connect-google, buttons with theme tokens), §4 R5/R7, §5c, §8.
 */
import type { Browser, BrowserContext, Page } from "@playwright/test";
import {
  PASSWORD,
  TEXT,
  cleanupUsers,
  contrastOf,
  endSql,
  expect,
  fakeGoogle,
  googleRowsBySub,
  h3Email,
  hasVisibleFocus,
  newCtx,
  noHorizontalScroll,
  randomSub,
  setTheme,
  tabTo,
  test,
} from "./on-support";

const created: string[] = [];
test.afterAll(async () => {
  await cleanupUsers(created);
  await endSql();
});

/** A signed-in password user in a fresh context (own fake IP). */
async function signedIn(browser: Browser, opts: Parameters<Browser["newContext"]>[0] = {}, theme?: "light" | "dark") {
  const email = h3Email("cg-");
  created.push(email);
  const ctx = await newCtx(browser, opts);
  if (theme) await setTheme(ctx, theme);
  const res = await ctx.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "H3 Connect" } });
  expect(res.status()).toBe(200);
  const page = await ctx.newPage();
  return { ctx, page, email };
}

async function closeAll(ctx: BrowserContext) {
  await ctx.close();
}

test.describe("/connect-google states", () => {
  test("C1 direct visit shows the account email, Connect Google and Back to Create; success shows 'Google is connected' (plan §1.3)", async ({ browser }) => {
    const { ctx, page, email } = await signedIn(browser);
    const sub = randomSub();
    await fakeGoogle(page, { mode: "allow", claims: { sub, email, email_verified: true } });
    await page.goto("/connect-google");
    await expect(page).toHaveTitle(/Google sign-in/);
    await expect(page.getByRole("main").getByText(email)).toBeVisible();
    await expect(page.getByTestId("connect-google")).toHaveText("Connect Google");
    await expect(page.getByTestId("connect-google-error")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Back to Create" })).toHaveAttribute("href", "/create");
    await page.getByTestId("connect-google").click();
    await page.waitForURL(/\/connect-google$/);
    await expect(page.getByTestId("google-linked")).toContainText("Google is connected");
    await expect(page.getByTestId("connect-google")).toHaveCount(0);
    expect(await googleRowsBySub(sub)).toHaveLength(1);
    await page.getByRole("link", { name: "Back to Create" }).click();
    await page.waitForURL(/\/create$/);
    await closeAll(ctx);
  });

  test("C2 cancel at Google from /connect-google comes back with 'cancelled' and a retry button (plan §1.3, R5)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    await fakeGoogle(page, { mode: "cancel" });
    await page.goto("/connect-google");
    await page.getByTestId("connect-google").click();
    await page.waitForURL(/\/connect-google\?error=access_denied/);
    await expect(page.getByTestId("connect-google-error")).toHaveText(TEXT.cancelled);
    await expect(page.getByTestId("connect-google")).toHaveText("Try connecting Google again");
    await expect(page.getByTestId("connect-google")).toBeEnabled();
    await closeAll(ctx);
  });

  test("C3 the error is announced (role=alert) and stays visible after a reload (plan §1.3)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    await page.goto("/connect-google?error=email_does_not_match");
    await expect(page.getByRole("alert").filter({ hasText: TEXT.differentEmail })).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("connect-google-error")).toHaveText(TEXT.differentEmail);
    await closeAll(ctx);
  });

  test("C4 link_start_failed on a network drop: toast + page text + usable button (plan §3 startGoogleLink, R5)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    await page.route("**/api/auth/link-social", (r) => r.abort("connectionreset"));
    await page.goto("/connect-google");
    await page.getByTestId("connect-google").click();
    await page.waitForURL(/\/connect-google\?error=link_start_failed$/);
    await expect(page.getByText("Could not start connecting Google")).toBeVisible();
    await expect(page.getByTestId("connect-google-error")).toHaveText(TEXT.linkStartFailed);
    await expect(page.getByTestId("connect-google")).toBeEnabled();
    await closeAll(ctx);
  });

  test("C5 link_start_failed when the session expired mid-page (link-social 401) is explained, not silent (plan §3 'expired session')", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    await page.route("**/api/auth/link-social", (r) => r.fulfill({ status: 401, contentType: "application/json", body: '{"message":"Unauthorized"}' }));
    await page.goto("/connect-google");
    await page.getByTestId("connect-google").click();
    await page.waitForURL(/\/connect-google\?error=link_start_failed$/);
    await expect(page.getByTestId("connect-google-error")).toHaveText(TEXT.linkStartFailed);
    await closeAll(ctx);
  });

  test("C6 after link_start_failed, the retry button really retries and reaches Google (plan §1.3 retry)", async ({ browser }) => {
    const { ctx, page, email } = await signedIn(browser);
    const g = await fakeGoogle(page, { mode: "page" });
    let fail = true;
    await page.route("**/api/auth/link-social", (r) => (fail ? r.abort("connectionreset") : r.continue()));
    await page.goto("/connect-google");
    await page.getByTestId("connect-google").click();
    await page.waitForURL(/error=link_start_failed$/);
    fail = false;
    await page.getByTestId("connect-google").click();
    await page.waitForURL(/accounts\.google\.com/);
    expect(new URL(g.authorize[0].url()).searchParams.get("login_hint")).toBe(email);
    await closeAll(ctx);
  });

  test("C7 a double click on Connect Google sends exactly one link-social request (plan §3 loading guard)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    const g = await fakeGoogle(page, { mode: "page" });
    let n = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/api/auth/link-social")) n++;
    });
    await page.goto("/connect-google");
    await page.getByTestId("connect-google").dblclick();
    await page.waitForURL(/accounts\.google\.com/);
    expect(n).toBe(1);
    expect(g.authorize).toHaveLength(1);
    await closeAll(ctx);
  });

  test("C8 an unusable state after a link attempt (/oauth-error, signed in) lands on /connect-google with 'expired' (track /oauth-error routing)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    await page.goto("/oauth-error?error=state_mismatch");
    await page.waitForURL(/\/connect-google\?error=state_mismatch$/);
    await expect(page.getByTestId("connect-google-error")).toHaveText(TEXT.expired);
    await closeAll(ctx);
  });

  test("C9 signed out, /connect-google sends you to /sign-in (plan §1.3 signed-in users only)", async ({ page }) => {
    await page.goto("/connect-google");
    await page.waitForURL(/\/sign-in/);
  });

  test("C10 an XSS-shaped ?error shows the generic text and injects nothing (plan §3 allowlist, R7)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    let dialog = false;
    page.on("dialog", (d) => {
      dialog = true;
      void d.dismiss();
    });
    await page.goto(`/connect-google?error=${encodeURIComponent('<img src=x onerror="alert(1)" id=h3xss>')}`);
    await expect(page.getByTestId("connect-google-error")).toHaveText(TEXT.generic);
    await expect(page.locator("#h3xss")).toHaveCount(0);
    expect(dialog).toBe(false);
    await closeAll(ctx);
  });

  test("C11 ?error given twice (array) does not crash the page and shows no bogus error (plan §3 'non-strings return null')", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    const res = await page.goto("/connect-google?error=access_denied&error=email_does_not_match");
    expect(res!.status()).toBe(200);
    await expect(page.getByTestId("connect-google")).toHaveText("Connect Google");
    await expect(page.getByTestId("connect-google-error")).toHaveCount(0);
    await closeAll(ctx);
  });

  test("C12 a Google-only user sees the connected state, not a connect button (plan §1.3 linked)", async ({ browser }) => {
    const email = h3Email("gonlycg-");
    created.push(email);
    const ctx = await newCtx(browser);
    const page = await ctx.newPage();
    await fakeGoogle(page, { mode: "allow", claims: { sub: randomSub(), email, email_verified: true, name: "G Only" } });
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/\/create$/);
    await page.goto("/connect-google?error=access_denied");
    await expect(page.getByTestId("google-linked")).toBeVisible();
    await expect(page.getByTestId("connect-google-error")).toHaveCount(0);
    // It has no password, so it is never told it can sign in with one.
    await expect(page.getByTestId("google-linked-detail")).toContainText("no ClipCart password");
    await expect(page.getByRole("main")).not.toContainText("email and password");
    await closeAll(ctx);
  });
});

test.describe("every allowlisted code has its own fixed text on /connect-google (plan §3 oauth-errors)", () => {
  const codes: Array<[string, string]> = [
    ["access_denied", TEXT.cancelled],
    ["account_not_linked", TEXT.notLinked],
    ["state_not_found", TEXT.expired],
    ["state_mismatch", TEXT.expired],
    ["state_invalid", TEXT.expired],
    ["invalid_callback_request", TEXT.expired],
    ["no_code", TEXT.expired],
    ["email_not_verified", TEXT.emailNotVerified],
    ["unable_to_link_account", TEXT.unableToLink],
    ["email_does_not_match", TEXT.differentEmail],
    ["email_doesn't_match", TEXT.differentEmail],
    ["account_already_linked_to_different_user", TEXT.alreadyLinked],
    ["oauth_provider_not_found", TEXT.providerNotFound],
    ["link_start_failed", TEXT.linkStartFailed],
    ["__proto__", TEXT.generic],
    ["constructor", TEXT.generic],
  ];
  test("C13 all codes, one page each, in one signed-in session", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    for (const [code, text] of codes) {
      await page.goto(`/connect-google?error=${encodeURIComponent(code)}`);
      await expect(page.getByTestId("connect-google-error"), code).toHaveText(text);
      await expect(page.getByTestId("connect-google"), code).toHaveText("Try connecting Google again");
    }
    await closeAll(ctx);
  });

  test("C14 the same codes on /sign-in show the same text (plan §3 'starting error is oauthErrorMessage')", async ({ page }) => {
    for (const [code, text] of codes) {
      await page.goto(`/sign-in?error=${encodeURIComponent(code)}`);
      await expect(page.getByTestId("auth-error"), code).toHaveText(text);
    }
  });
});

test.describe("sidebar entry and mobile key icon", () => {
  test("S1 desktop sidebar shows 'Google sign-in' with the key icon and opens /connect-google (track: sidebar entry)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    await page.goto("/create");
    const link = page.getByTestId("nav-connect-google");
    await expect(link).toBeVisible();
    await expect(link).toHaveText("Google sign-in");
    await expect(link.locator("svg")).toHaveCount(1);
    await expect(page.getByRole("link", { name: "Google sign-in" }).filter({ visible: true })).toHaveCount(1);
    await link.click();
    await page.waitForURL(/\/connect-google$/);
    await expect(page.getByRole("heading", { name: "Google sign-in" })).toBeVisible();
    await closeAll(ctx);
  });

  test("S2 keyboard: Tab reaches the sidebar entry with a visible focus ring and Enter opens it (track: keyboard access)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    await page.goto("/create");
    const link = page.getByTestId("nav-connect-google");
    expect(await tabTo(page, link, 40)).toBe(true);
    expect(await hasVisibleFocus(link)).toBe(true);
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/connect-google$/);
    await closeAll(ctx);
  });

  for (const theme of ["light", "dark"] as const) {
    test(`S3 mobile (390px, ${theme}): the key icon 'Google sign-in' is visible, readable and opens /connect-google; no sideways scroll (track: mobile key icon)`, async ({ browser }) => {
      const { ctx, page } = await signedIn(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, theme);
      await page.goto("/create");
      await expect(page.getByTestId("nav-connect-google")).toBeHidden();
      const key = page.getByRole("banner").getByRole("link", { name: "Google sign-in" });
      await expect(key).toBeVisible();
      const box = await key.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      expect(await contrastOf(key), "icon colour vs header").toBeGreaterThanOrEqual(3);
      expect(await noHorizontalScroll(page)).toBe(true);
      await key.tap();
      await page.waitForURL(/\/connect-google$/);
      await expect(page.getByTestId("connect-google")).toBeVisible();
      expect(await noHorizontalScroll(page)).toBe(true);
      await closeAll(ctx);
    });
  }

  test("S4 mobile: the key icon is keyboard reachable with a visible focus ring (track: keyboard access, visible focus)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser, { viewport: { width: 390, height: 844 } });
    await page.goto("/create");
    const key = page.getByRole("banner").getByRole("link", { name: "Google sign-in" });
    expect(await tabTo(page, key, 20)).toBe(true);
    expect(await hasVisibleFocus(key)).toBe(true);
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/connect-google$/);
    await closeAll(ctx);
  });
});

test.describe("keyboard and focus on the Google buttons", () => {
  test("K1 /sign-in: Tab reaches Continue with Google with a visible focus ring; Enter starts Google (track: keyboard access)", async ({ page }) => {
    const g = await fakeGoogle(page, { mode: "page" });
    await page.goto("/sign-in");
    const btn = page.getByTestId("auth-google");
    expect(await tabTo(page, btn)).toBe(true);
    expect(await hasVisibleFocus(btn)).toBe(true);
    await page.keyboard.press("Enter");
    await page.waitForURL(/accounts\.google\.com/);
    expect(g.authorize).toHaveLength(1);
  });

  test("K2 /sign-up: Space on Continue with Google starts Google (track: keyboard access)", async ({ page }) => {
    const g = await fakeGoogle(page, { mode: "page" });
    await page.goto("/sign-up");
    const btn = page.getByTestId("auth-google");
    expect(await tabTo(page, btn)).toBe(true);
    await page.keyboard.press("Space");
    await page.waitForURL(/accounts\.google\.com/);
    expect(g.authorize).toHaveLength(1);
  });

  test("K3 Continue with Google comes before the email field in tab order (plan §3 button above the form)", async ({ page }) => {
    await page.goto("/sign-in");
    const order: string[] = [];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      order.push(await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName ?? ""));
    }
    const gi = order.indexOf("auth-google");
    const ei = order.indexOf("auth-email");
    expect(gi, order.join(",")).toBeGreaterThanOrEqual(0);
    expect(gi).toBeLessThan(ei);
  });

  test("K4 /connect-google: Tab reaches Connect Google with a visible focus ring; Enter starts the link (track: keyboard access)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser);
    const g = await fakeGoogle(page, { mode: "page" });
    await page.goto("/connect-google");
    const btn = page.getByTestId("connect-google");
    expect(await tabTo(page, btn, 40)).toBe(true);
    expect(await hasVisibleFocus(btn)).toBe(true);
    await page.keyboard.press("Enter");
    await page.waitForURL(/accounts\.google\.com/);
    expect(g.authorize).toHaveLength(1);
    await closeAll(ctx);
  });

  test("K5 the link-after-sign-in form submits with Enter from the password field (track: keyboard access)", async ({ browser }) => {
    const email = h3Email("kbd-");
    created.push(email);
    const setup = await newCtx(browser);
    await setup.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "Kbd" } });
    await setup.close();
    const ctx = await newCtx(browser);
    const page = await ctx.newPage();
    const g = await fakeGoogle(page, { mode: "page" });
    await page.goto("/sign-in?error=account_not_linked");
    await page.getByTestId("auth-email").fill(email);
    await page.getByTestId("auth-password").fill(PASSWORD);
    await page.getByTestId("auth-password").press("Enter");
    await page.waitForURL(/accounts\.google\.com/);
    expect(new URL(g.authorize[0].url()).searchParams.get("login_hint")).toBe(email);
    await ctx.close();
  });
});

test.describe("light and dark readability (plan §3 'theme tokens, so light and dark both work')", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`T1 ${theme}: Continue with Google and the error alert are readable (contrast >= 4.5) on /sign-in and /sign-up`, async ({ browser }) => {
      const ctx = await newCtx(browser);
      await setTheme(ctx, theme);
      const page = await ctx.newPage();
      for (const p of ["/sign-in", "/sign-up"]) {
        await page.goto(`${p}?error=access_denied`);
        await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);
        expect(await contrastOf(page.getByTestId("auth-google")), `${p} button`).toBeGreaterThanOrEqual(4.5);
        expect(await contrastOf(page.getByTestId("auth-error")), `${p} alert`).toBeGreaterThanOrEqual(4.5);
      }
      await ctx.close();
    });

    test(`T2 ${theme}: /connect-google card, error, retry button and linked state are readable (contrast >= 4.5)`, async ({ browser }) => {
      const { ctx, page, email } = await signedIn(browser, {}, theme);
      await page.goto("/connect-google?error=email_does_not_match");
      await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);
      expect(await contrastOf(page.getByTestId("connect-google-error")), "alert").toBeGreaterThanOrEqual(4.5);
      expect(await contrastOf(page.getByTestId("connect-google")), "button").toBeGreaterThanOrEqual(4.5);
      expect(await contrastOf(page.getByRole("main").getByText(email)), "email").toBeGreaterThanOrEqual(4.5);
      const sub = randomSub();
      await fakeGoogle(page, { mode: "allow", claims: { sub, email, email_verified: true } });
      await page.getByTestId("connect-google").click();
      await page.waitForURL(/\/connect-google$/);
      expect(await contrastOf(page.getByText("Google is connected")), "linked title").toBeGreaterThanOrEqual(4.5);
      await ctx.close();
    });
  }

  test("T3 the theme toggle on /connect-google switches to dark and the button stays readable (plan §3)", async ({ browser }) => {
    const { ctx, page } = await signedIn(browser, {}, "light");
    await page.goto("/connect-google");
    await page.getByTestId("theme-toggle").click();
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    // Let the 150 ms colour transition finish before measuring.
    await expect.poll(() => contrastOf(page.getByTestId("connect-google")), { timeout: 5000 }).toBeGreaterThanOrEqual(4.5);
    await ctx.close();
  });

  test("T4 mobile 375px: sign-in with Google and the account_not_linked form fit without sideways scroll", async ({ browser }) => {
    const ctx = await newCtx(browser, { viewport: { width: 375, height: 740 } });
    const page = await ctx.newPage();
    for (const p of ["/sign-in", "/sign-up", "/sign-in?error=account_not_linked"]) {
      await page.goto(p);
      expect(await noHorizontalScroll(page), p).toBe(true);
    }
    await page.goto("/sign-in");
    const b = await page.getByTestId("auth-google").boundingBox();
    expect(b!.x).toBeGreaterThanOrEqual(0);
    expect(b!.x + b!.width).toBeLessThanOrEqual(375);
    await ctx.close();
  });
});

export type _Unused = Page;
