/**
 * Google OFF: the inert-when-off contract in a real browser (adopted from the track G hostile round).
 *
 * References:
 *  - FINAL-PLAN §4 R4 (not inert when unset -> server decides the button, /connect-google 404),
 *    §5b "When off, there is no auth-google on either page", §8 contract testids (auth-google, connect-google,
 *    connect-google-error, google-linked; label "Continue with Google").
 *  - FINAL-PLAN §3 auth-form: the post-password linkSocial runs only for account_not_linked when Google is on
 *    (auth-form.tsx: linkAfterSignIn = googleEnabled && ...); USER_ALREADY_EXISTS hint only when Google is on.
 *  - profile page: the "Google sign-in" link (profile-connect-google) only when googleEnabled; the app shell never links /connect-google.
 *  - src/app/oauth-error/route.ts: signed in + Google off -> /create; signed out -> /sign-in?error=code.
 */
import { expect, test, type Page } from "@playwright/test";
import { BASE, cleanupH2, h2Email, NOT_LINKED_TEXT, PASSWORD, signUp, track } from "./off-support";

test.afterAll(cleanupH2);

/** Records every request that would leave for Google or start a social/link flow. */
function watchGoogle(page: Page) {
  const hits: string[] = [];
  page.on("request", (r) => {
    const u = r.url();
    if (/google(apis)?\.com|\/api\/auth\/(sign-in\/social|link-social|callback\/google)/.test(u)) hits.push(`${r.method()} ${u}`);
  });
  return hits;
}

async function uiSignUp(page: Page, tag: string) {
  const email = h2Email(tag);
  track(email);
  await page.goto("/sign-up");
  await page.getByTestId("auth-name").fill("Hostile Two UI");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(PASSWORD);
  await page.getByTestId("auth-submit").click();
  await page.waitForURL("**/home", { timeout: 30_000 });
  return email;
}

async function uiSignIn(page: Page, email: string, url = "/sign-in") {
  await page.goto(url);
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(PASSWORD);
  await page.getByTestId("auth-submit").click();
}

test("sign-in page: no Google button, no logo, no 'or' divider, no Google request", async ({ page }) => {
  const hits = watchGoogle(page);
  await page.goto("/sign-in");
  await expect(page.getByTestId("auth-submit")).toBeVisible();
  await expect(page.getByTestId("auth-google")).toHaveCount(0);
  await expect(page.getByTestId("google-logo")).toHaveCount(0);
  await expect(page.getByText("Continue with Google")).toHaveCount(0);
  await expect(page.getByText(/^or$/i)).toHaveCount(0);
  expect(hits).toEqual([]);
});

test("sign-up page: no Google button in light and dark theme", async ({ page }) => {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/sign-up");
    await expect(page.getByTestId("auth-submit")).toBeVisible();
    await expect(page.getByTestId("auth-google"), scheme).toHaveCount(0);
    await expect(page.getByRole("button", { name: /google/i }), scheme).toHaveCount(0);
  }
});

test("UI sign-up lands on /home; neither the sidebar nor the Profile page has a Google sign-in link", async ({ page }) => {
  const hits = watchGoogle(page);
  await uiSignUp(page, "ui-up");
  await expect(page.getByTestId("user-name")).toBeVisible();
  await expect(page.locator('a[href="/connect-google"]')).toHaveCount(0);
  await page.goto("/profile");
  await expect(page.getByTestId("account-email")).toBeVisible();
  await expect(page.getByTestId("profile-connect-google")).toHaveCount(0);
  await expect(page.locator('a[href="/connect-google"]')).toHaveCount(0);
  await expect(page.getByText("Google sign-in", { exact: true })).toHaveCount(0);
  expect(hits).toEqual([]);
});

test("mobile header (390px) has no 'Google sign-in' link", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, baseURL: BASE });
  const page = await ctx.newPage();
  await uiSignUp(page, "ui-mobile");
  await expect(page.getByTestId("user-menu-mobile")).toBeVisible();
  await expect(page.getByRole("link", { name: "Google sign-in" })).toHaveCount(0);
  await expect(page.locator('a[href="/connect-google"]')).toHaveCount(0);
  await ctx.close();
});

test("sign out from the sidebar, then sign back in with email+password", async ({ page }) => {
  const email = await uiSignUp(page, "ui-out");
  // app-shell.tsx sends people to "/" after signOut() (the avatar menu's "Sign out").
  await page.getByTestId("user-menu").click();
  await page.getByTestId("user-menu-sign-out").click();
  await page.waitForURL((u) => u.pathname === "/", { timeout: 30_000 });
  await expect(page.getByText("Continue with Google")).toHaveCount(0);
  // Signed out for real: the app area bounces to /sign-in.
  await page.goto("/create");
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByTestId("auth-google")).toHaveCount(0);
  await uiSignIn(page, email);
  await page.waitForURL("**/home", { timeout: 30_000 });
  await expect(page.locator('a[href="/connect-google"]')).toHaveCount(0);
});

test("?error=account_not_linked with Google off: plain 'Sign in', no linkSocial after the password, lands on /home", async ({ page, playwright }) => {
  const u = await signUp(playwright, "ui-nl");
  const hits = watchGoogle(page);
  await page.goto("/sign-in?error=account_not_linked");
  await expect(page.getByTestId("auth-error")).toContainText(NOT_LINKED_TEXT);
  await expect(page.getByTestId("link-after-sign-in")).toHaveCount(0);
  await expect(page.getByTestId("auth-submit")).toHaveText("Sign in");
  await page.getByTestId("auth-email").fill(u.email);
  await page.getByTestId("auth-password").fill(PASSWORD);
  await page.getByTestId("auth-submit").click();
  await page.waitForURL("**/home", { timeout: 30_000 });
  expect(hits).toEqual([]);
});

test("signed in, typing /connect-google shows the 404 page, not the connect card", async ({ page }) => {
  await uiSignUp(page, "ui-cg");
  const res = await page.goto("/connect-google");
  expect(res?.status()).toBe(404);
  await expect(page.getByTestId("connect-google")).toHaveCount(0);
  await expect(page.getByText("Connect your Google account")).toHaveCount(0);
});

test("duplicate UI sign-up shows the error without the 'Continue with Google' hint", async ({ page, playwright }) => {
  const u = await signUp(playwright, "ui-dup");
  await page.goto("/sign-up");
  await page.getByTestId("auth-name").fill("Dup");
  await page.getByTestId("auth-email").fill(u.email);
  await page.getByTestId("auth-password").fill(PASSWORD);
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("auth-error")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("auth-error")).not.toContainText("Continue with Google");
  await expect(page).toHaveURL(/\/sign-up/);
});

test("wrong password shows an error and stays on /sign-in (no Google fallback offered)", async ({ page, playwright }) => {
  const u = await signUp(playwright, "ui-bad");
  await page.goto("/sign-in");
  await page.getByTestId("auth-email").fill(u.email);
  await page.getByTestId("auth-password").fill("wrongpass99");
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("auth-error")).toBeVisible({ timeout: 20_000 });
  await expect(page).toHaveURL(/\/sign-in/);
  await expect(page.getByTestId("auth-google")).toHaveCount(0);
});

test("signed out, /oauth-error?error=access_denied lands on a working /sign-in without a Google button", async ({ page }) => {
  await page.goto("/oauth-error?error=access_denied");
  await expect(page).toHaveURL(/\/sign-in\?error=access_denied$/);
  await expect(page.getByTestId("auth-error")).toHaveText("Google sign-in was cancelled.");
  await expect(page.getByTestId("auth-google")).toHaveCount(0);
  await expect(page.getByTestId("auth-submit")).toBeEnabled();
});

test("signed in, /oauth-error lands on /create (never /connect-google)", async ({ page }) => {
  await uiSignUp(page, "ui-oe");
  await page.goto("/oauth-error?error=state_mismatch");
  await expect(page).toHaveURL(/\/create$/);
  await expect(page.getByTestId("user-name")).toBeVisible();
});

test("hostile ?error on /sign-in in the browser: generic text, no dialog, no injected element", async ({ page }) => {
  let dialog = false;
  page.on("dialog", async (d) => {
    dialog = true;
    await d.dismiss();
  });
  await page.goto("/sign-in?error=%3Cimg%20id%3Dh2x%20src%3Dx%20onerror%3Dalert(1)%3E");
  await expect(page.getByTestId("auth-error")).toHaveText("Google sign-in failed. Try again, or use email and password.");
  await expect(page.locator("#h2x")).toHaveCount(0);
  expect(dialog).toBe(false);
});

test("the callback chain in a browser (forged state) ends on a usable /sign-in, signed out", async ({ page }) => {
  await page.goto("/api/auth/callback/google?code=abc&state=h2-forged");
  await expect(page).toHaveURL(/\/sign-in\?error=state_(mismatch|invalid|not_found)$/);
  await expect(page.getByTestId("auth-error")).toHaveText("That Google sign-in expired or was started in another tab. Please try again.");
  await expect(page.getByTestId("auth-google")).toHaveCount(0);
});
