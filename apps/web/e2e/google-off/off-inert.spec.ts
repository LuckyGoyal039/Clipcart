/**
 * Google OFF (adopted from the track G hostile round). Inert means no Google
 * UI anywhere and no Google endpoints. Plan refs: FINAL-PLAN.md §0, §3 (/connect-google notFound), R4, §5b.
 */
import { expect, test } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { BASE, PASSWORD } from "./off-support";
const randomIp = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
const created: string[] = [];

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ Origin: BASE, "x-forwarded-for": randomIp() });
});
test.afterAll(async () => {
  if (created.length) await deleteTestUsers(created);
});

async function signUp(context: import("@playwright/test").BrowserContext) {
  const email = testEmail("goff-inert-");
  created.push(email);
  const res = await context.request.post(`${BASE}/api/auth/sign-up/email`, { data: { email, password: PASSWORD, name: "H3 Off" } });
  expect(res.status()).toBe(200);
  return email;
}

test("O1 /sign-in and /sign-up show no Google button and no 'or' divider (plan R4)", async ({ page }) => {
  for (const p of ["/sign-in", "/sign-up"]) {
    await page.goto(p);
    await expect(page.getByTestId("auth-email")).toBeVisible();
    await expect(page.getByTestId("auth-google")).toHaveCount(0);
    await expect(page.getByText("Continue with Google")).toHaveCount(0);
    await expect(page.locator("form").getByText("or", { exact: true })).toHaveCount(0);
  }
});

test("O2 /sign-in?error=account_not_linked with Google off keeps a plain 'Sign in' (no link step) (plan §3 linkAfterSignIn needs googleEnabled)", async ({ page }) => {
  await page.goto("/sign-in?error=account_not_linked");
  await expect(page.getByTestId("auth-submit")).toHaveText("Sign in");
  await expect(page.getByTestId("link-after-sign-in")).toHaveCount(0);
});

test("O3 signed in with Google off: no sidebar 'Google sign-in' entry (plan R4; track sidebar entry is Google-on only)", async ({ context, page }) => {
  await signUp(context);
  await page.goto("/create");
  await expect(page.getByTestId("user-name")).toBeVisible();
  await expect(page.getByRole("link", { name: "Google sign-in" })).toHaveCount(0);
  // Google sign-in lives on the Profile page now: not there either.
  await page.goto("/profile");
  await expect(page.getByTestId("account-email")).toBeVisible();
  await expect(page.getByTestId("profile-connect-google")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Google sign-in" })).toHaveCount(0);
});

test("O4 mobile with Google off: no key icon in the header (plan R4)", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, extraHTTPHeaders: { Origin: BASE, "x-forwarded-for": randomIp() } });
  await signUp(ctx);
  const page = await ctx.newPage();
  await page.goto("/create");
  // The phone header is there (its nav links live in the "Open menu" drawer since the redesign).
  await expect(page.getByRole("banner").getByRole("button", { name: "Open menu" })).toBeVisible();
  await expect(page.getByRole("banner").getByRole("link", { name: "Google sign-in" })).toHaveCount(0);
  await ctx.close();
});

test("O5 /connect-google is a 404 with Google off, even signed in (plan §3 'notFound() when Google is off')", async ({ context, page }) => {
  await signUp(context);
  const res = await page.goto("/connect-google");
  expect(res!.status()).toBe(404);
  await expect(page.getByTestId("connect-google")).toHaveCount(0);
});

test("O6 POST /api/auth/sign-in/social for google is 404 with Google off (plan L10, R4)", async ({ request }) => {
  const res = await request.post(`${BASE}/api/auth/sign-in/social`, { data: { provider: "google", callbackURL: "/create" } });
  expect(res.status()).toBe(404);
});

test("O7 POST /api/auth/link-social for google is refused (not a Google URL) with Google off (plan R4)", async ({ context }) => {
  await signUp(context);
  const res = await context.request.post(`${BASE}/api/auth/link-social`, { data: { provider: "google", callbackURL: "/connect-google" } });
  expect(res.status()).toBeGreaterThanOrEqual(400);
  expect(await res.text()).not.toContain("accounts.google.com");
});

test("O8 sign-up with an existing email and Google off has no Google hint (plan §3 hint only when googleEnabled)", async ({ context, page }) => {
  const email = await signUp(context);
  await context.clearCookies();
  await page.goto("/sign-up");
  await page.getByTestId("auth-name").fill("Again");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(PASSWORD);
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("auth-error")).toBeVisible();
  await expect(page.getByTestId("auth-error")).not.toContainText("Continue with Google");
});

test("O9 /oauth-error signed in with Google off goes to /create, not to a 404 /connect-google (track /oauth-error routing)", async ({ context }) => {
  await signUp(context);
  const res = await context.request.get(`${BASE}/oauth-error?error=state_mismatch`, { maxRedirects: 0 });
  expect(res.status()).toBe(303);
  expect(new URL(res.headers().location, BASE).pathname).toBe("/create");
});

test("O10 the Google callback with Google off never 500s and ends on visible text (plan §5b)", async ({ page }) => {
  const res = await page.goto("/api/auth/callback/google?code=x&state=y");
  expect(res!.status()).toBeLessThan(500);
  await page.waitForURL(/\/sign-in\?error=/);
  await expect(page.getByTestId("auth-error")).toBeVisible();
});
