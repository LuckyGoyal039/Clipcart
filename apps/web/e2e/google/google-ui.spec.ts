/**
 * Google sign-in UI with FAKE Google keys (playwright.google.config.ts). Every request to a Google host is
 * answered by a stub page or aborted, so nothing reaches Google; we check the request the app builds.
 * Test users are e2e-*@test.clipcart.local and are deleted in afterAll.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type Page, type Request } from "@playwright/test";
import postgres from "postgres";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FAKE_GOOGLE_CLIENT_ID, GOOGLE_BASE } from "../support/google-env";
import { loadEnvFile } from "../../src/server/load-env";

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const PASSWORD = "password123";

/** Stubs Google in this page; returns the list of authorize requests the browser made. */
async function stubGoogle(page: Page): Promise<Request[]> {
  const seen: Request[] = [];
  await page.route(/^https:\/\/([a-z0-9-]+\.)*(google\.com|googleapis\.com|gstatic\.com)\//, async (route) => {
    const url = route.request().url();
    if (url.startsWith(AUTHORIZE)) {
      seen.push(route.request());
      await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Fake Google</title><h1>Fake Google</h1>" });
    } else {
      await route.abort();
    }
  });
  return seen;
}

function expectAuthorize(req: Request, extra: Record<string, string> = {}) {
  const u = new URL(req.url());
  expect(u.origin + u.pathname).toBe(AUTHORIZE);
  const q = u.searchParams;
  expect(q.get("client_id")).toBe(FAKE_GOOGLE_CLIENT_ID);
  expect(q.get("redirect_uri")).toBe(`${GOOGLE_BASE}/api/auth/callback/google`);
  expect(q.get("response_type")).toBe("code");
  expect((q.get("scope") ?? "").split(" ").sort()).toEqual(["email", "openid", "profile"]);
  expect(q.get("code_challenge_method")).toBe("S256");
  expect(q.get("code_challenge")).toBeTruthy();
  expect(q.get("state")).toBeTruthy();
  expect(q.get("prompt")).toBe("select_account");
  expect(q.get("access_type")).toBeNull();
  for (const [k, v] of Object.entries(extra)) expect(q.get(k), k).toBe(v);
}

test.describe("Continue with Google", () => {
  for (const path of ["/sign-in", "/sign-up"]) {
    test(`${path}: the button reads well in light and dark`, async ({ page }) => {
      await stubGoogle(page);
      await page.goto(path);
      const button = page.getByTestId("auth-google");
      for (const theme of ["light", "dark"] as const) {
        const isDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
        if (isDark !== (theme === "dark")) await page.getByTestId("theme-toggle").click();
        await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);
        await expect(button).toBeVisible();
        await expect(button).toHaveAccessibleName("Continue with Google");
        await expect(button.getByTestId("google-logo")).toBeVisible();
        const { color, background } = await button.evaluate((el) => {
          const s = getComputedStyle(el);
          return { color: s.color, background: s.backgroundColor };
        });
        expect(color, theme).not.toBe(background);
      }
    });
  }

  test("a double click sends exactly one authorize request, with the right parameters", async ({ page }) => {
    const authorize = await stubGoogle(page);
    let starts = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/api/auth/sign-in/social")) starts++;
    });
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").dblclick();
    await page.waitForURL(/accounts\.google\.com/);
    await expect(page.getByRole("heading", { name: "Fake Google" })).toBeVisible();
    expect(starts).toBe(1);
    expect(authorize).toHaveLength(1);
    expectAuthorize(authorize[0]);
  });

  test("an absolute callback URL on another site is refused (no open redirect)", async ({ request }) => {
    const res = await request.post("/api/auth/sign-in/social", { data: { provider: "google", callbackURL: "https://evil.example/steal" } });
    expect(res.status()).toBe(403);
  });

  test("a 429 from our own server says too many attempts, not that Google is unreachable", async ({ page }) => {
    await stubGoogle(page);
    await page.route("**/api/auth/sign-in/social", (route) =>
      route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ message: "Too many requests. Please try again later." }) }),
    );
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await expect(page.getByTestId("auth-error")).toContainText("Too many sign-in attempts");
    await expect(page.getByTestId("auth-error")).not.toContainText("Could not reach Google");
    await expect(page.getByTestId("auth-google")).toBeEnabled();
  });

  test("an error from Google is shown as fixed text", async ({ page }) => {
    await page.goto("/sign-in?error=access_denied");
    await expect(page.getByTestId("auth-error")).toHaveText("Google sign-in was cancelled.");
  });
});

test.describe("a password account and Google", () => {
  const email = testEmail("google-ui-");
  const googleOnlyEmail = testEmail("google-ui-only-");
  // Signed-in browser state, written once by beforeAll (test-results/ is git-ignored).
  const statePath = "test-results/google-ui-state.json";
  let sql: postgres.Sql;

  test.beforeAll(async ({ browser }) => {
    loadEnvFile();
    sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
    const ctx = await browser.newContext({ baseURL: GOOGLE_BASE, extraHTTPHeaders: { Origin: GOOGLE_BASE } });
    const res = await ctx.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "Google UI" } });
    expect(res.status()).toBe(200);
    await ctx.storageState({ path: statePath });
    await ctx.close();
  });

  test.afterAll(async () => {
    await sql?.end();
    await deleteTestUsers([email, googleOnlyEmail]);
  });

  test("account_not_linked: signing in with the password goes straight on to Google, with the email as a hint", async ({ page }) => {
    const authorize = await stubGoogle(page);
    await page.goto("/sign-in?error=account_not_linked");
    await expect(page.getByTestId("auth-error")).toContainText("already has a ClipCart password");
    await expect(page.getByTestId("link-after-sign-in")).toBeVisible();
    await expect(page.getByTestId("auth-google")).toHaveCount(0);
    await page.getByTestId("auth-email").fill(email);
    await page.getByTestId("auth-password").fill(PASSWORD);
    await expect(page.getByTestId("auth-submit")).toHaveText("Sign in and connect Google");
    await page.getByTestId("auth-submit").click();
    await page.waitForURL(/accounts\.google\.com/);
    expect(authorize).toHaveLength(1);
    expectAuthorize(authorize[0], { login_hint: email });
  });

  test.describe("signed in", () => {
    test.use({ storageState: statePath });

    test("the sidebar links to /connect-google, which starts linking with the account's email", async ({ page }) => {
      const authorize = await stubGoogle(page);
      await page.goto("/create");
      await expect(page.getByTestId("nav-connect-google")).not.toHaveAttribute("aria-current", "page");
      await page.getByTestId("nav-connect-google").click();
      await page.waitForURL(/\/connect-google$/);
      await expect(page.getByTestId("nav-connect-google")).toHaveAttribute("aria-current", "page");
      await expect(page.getByTestId("google-linked")).toHaveCount(0);
      await expect(page.getByRole("main").getByText(email)).toBeVisible();
      await page.getByTestId("connect-google").click();
      await page.waitForURL(/accounts\.google\.com/);
      expect(authorize).toHaveLength(1);
      expectAuthorize(authorize[0], { login_hint: email });
    });

    test("an error from a link attempt is shown with a retry button", async ({ page }) => {
      await page.goto("/connect-google?error=email_does_not_match");
      await expect(page.getByTestId("connect-google-error")).toContainText("uses a different email");
      await expect(page.getByTestId("connect-google")).toHaveText("Try connecting Google again");
    });

    test("an unusable state after a link attempt still shows the error (not a silent bounce to /create)", async ({ page }) => {
      await page.goto("/api/auth/callback/google?code=x&state=forged-state-value");
      await page.waitForURL(/\/connect-google\?error=state_/);
      await expect(page.getByTestId("connect-google-error")).toContainText("expired");
    });

    test("if starting the link fails, the page says so", async ({ page }) => {
      await stubGoogle(page);
      await page.route("**/api/auth/link-social", (route) =>
        route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "boom" }) }),
      );
      await page.goto("/connect-google");
      await page.getByTestId("connect-google").click();
      await page.waitForURL(/\/connect-google\?error=link_start_failed$/);
      await expect(page.getByTestId("connect-google-error")).toContainText("couldn't start connecting Google");
      await expect(page.getByTestId("connect-google")).toBeEnabled();
    });

    test("a 429 when starting the link says too many attempts", async ({ page }) => {
      await stubGoogle(page);
      await page.route("**/api/auth/link-social", (route) =>
        route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ message: "Too many requests. Please try again later." }) }),
      );
      await page.goto("/connect-google");
      await page.getByTestId("connect-google").click();
      await page.waitForURL(/\/connect-google\?error=too_many_requests$/);
      await expect(page.getByTestId("connect-google-error")).toContainText("Too many sign-in attempts");
      await expect(page.getByTestId("connect-google")).toBeEnabled();
    });

    test("once a Google account row exists, the page says Google is connected", async ({ page }) => {
      const [u] = await sql<{ id: string }[]>`select id from "user" where email = ${email}`;
      await sql`
        insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
        values (${`e2e-${randomUUID()}`}, ${`e2e-sub-${randomUUID()}`}, 'google', ${u.id}, now(), now())`;
      await page.goto("/connect-google?error=email_does_not_match");
      await expect(page.getByTestId("google-linked")).toBeVisible();
      await expect(page.getByTestId("connect-google-error")).toHaveCount(0);
      await expect(page.getByTestId("connect-google")).toHaveCount(0);
      await expect(page.getByTestId("google-linked-detail")).toContainText("or with your email and password");
    });
  });

  test("a Google-only account (no password) is not told to use a password", async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: GOOGLE_BASE, extraHTTPHeaders: { Origin: GOOGLE_BASE } });
    try {
      const res = await ctx.request.post("/api/auth/sign-up/email", { data: { email: googleOnlyEmail, password: PASSWORD, name: "Google only" } });
      expect(res.status()).toBe(200);
      // Make it look like an account made by "Continue with Google": a google row and no password row.
      const [u] = await sql<{ id: string }[]>`select id from "user" where email = ${googleOnlyEmail}`;
      await sql`delete from account where user_id = ${u.id} and provider_id = 'credential'`;
      await sql`
        insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
        values (${`e2e-${randomUUID()}`}, ${`e2e-sub-${randomUUID()}`}, 'google', ${u.id}, now(), now())`;
      const page = await ctx.newPage();
      await page.goto("/connect-google");
      await expect(page.getByTestId("google-linked")).toBeVisible();
      await expect(page.getByTestId("google-linked-detail")).toContainText("no ClipCart password");
      await expect(page.getByRole("main")).not.toContainText("email and password");
    } finally {
      await ctx.close();
    }
  });
});
