/**
 * Google sign-in over HTTP against the running app. Works in both modes: the mode comes from
 * GOOGLE_CLIENT_ID in the test process env (loaded from the same env file as the server). Never calls Google:
 * authorize URLs are only parsed, never followed.
 */
import { expect, test, type APIRequestContext } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";

const GOOGLE_ON = !!process.env.GOOGLE_CLIENT_ID?.trim();
const GENERIC = "Google sign-in failed. Try again, or use email and password.";

const path = (location: string | undefined, base: string) => {
  const u = new URL(location ?? "", base);
  return u.pathname + u.search;
};

test.describe("Google callback errors never 500", () => {
  test("a callback with no state goes to /oauth-error, which forwards a signed-out person to /sign-in", async ({ request, baseURL }) => {
    const res = await request.get("/api/auth/callback/google", { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(path(res.headers().location, baseURL!)).toBe("/oauth-error?error=state_not_found");

    const fwd = await request.get("/oauth-error?error=state_not_found", { maxRedirects: 0 });
    expect(fwd.status()).toBe(303);
    expect(path(fwd.headers().location, baseURL!)).toBe("/sign-in?error=state_not_found");
  });

  test("a forged state is refused with a state_* code", async ({ request, baseURL }) => {
    const res = await request.get("/api/auth/callback/google?code=x&state=forged-state-value", { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(path(res.headers().location, baseURL!)).toMatch(/^\/oauth-error\?error=state_(mismatch|invalid|not_found)$/);
    expect(res.headers()["set-cookie"] ?? "").not.toContain("session_token=");
  });

  test("/oauth-error drops anything that is not a plain code", async ({ request, baseURL }) => {
    const res = await request.get("/oauth-error?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E", { maxRedirects: 0 });
    expect(res.status()).toBe(303);
    expect(path(res.headers().location, baseURL!)).toBe("/sign-in?error=unknown");
  });
});

test("social sign-in: 404 when Google is off; a Google authorize URL (not followed) when on", async ({ request }) => {
  const res = await request.post("/api/auth/sign-in/social", {
    data: { provider: "google", callbackURL: "/create", errorCallbackURL: "/sign-in" },
  });
  if (!GOOGLE_ON) {
    expect(res.status()).toBe(404);
    return;
  }
  expect(res.status()).toBe(200);
  const url = new URL((await res.json()).url);
  expect(url.host).toBe("accounts.google.com");
  expect(url.searchParams.get("state")).toBeTruthy();
});

test("link-social needs a signed-in session", async ({ request }) => {
  const res = await request.post("/api/auth/link-social", { data: { provider: "google", callbackURL: "/connect-google" } });
  expect(res.status()).toBe(401);
});

test.describe("error text on the sign-in page", () => {
  test("account_not_linked shows the fixed explanation", async ({ request }) => {
    const html = await (await request.get("/sign-in?error=account_not_linked")).text();
    expect(html).toContain("This email already has a ClipCart password. Sign in with it below and we");
    expect(html).toContain("connect Google next.");
  });

  test("an unknown or hostile code shows the generic text and adds no markup", async ({ request }) => {
    const html = await (await request.get("/sign-in?error=%3Cscript%3Ealert(%22pwned%22)%3C%2Fscript%3E")).text();
    expect(html).toContain(`data-testid="auth-error">${GENERIC}</p>`);
    // The raw query only appears JSON-escaped inside Next's router payload, never as a tag.
    expect(html).not.toContain("<script>alert");
  });
});

test("the Google button is on both pages only when Google is on", async ({ request }) => {
  for (const page of ["/sign-in", "/sign-up"]) {
    const html = await (await request.get(page)).text();
    expect(html.includes('data-testid="auth-google"'), page).toBe(GOOGLE_ON);
  }
});

test.describe("signed in", () => {
  const email = testEmail("google-api-");
  let ctx: APIRequestContext;

  test.beforeAll(async ({ playwright, baseURL }) => {
    ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
    const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Google API" } });
    expect(res.status()).toBe(200);
  });

  test.afterAll(async () => {
    await ctx?.dispose();
    await deleteTestUsers([email]);
  });

  test("/connect-google is a 404 when Google is off, and the sidebar link is hidden", async () => {
    test.skip(GOOGLE_ON, "Google is on in this env");
    expect((await ctx.get("/connect-google")).status()).toBe(404);
    const html = await (await ctx.get("/profile")).text();
    expect(html).not.toContain('data-testid="profile-connect-google"');
  });

  test("/oauth-error sends a signed-in person to /connect-google (on) or /create (off), never /sign-in", async ({ baseURL }) => {
    const res = await ctx.get("/oauth-error?error=state_mismatch", { maxRedirects: 0 });
    expect(res.status()).toBe(303);
    expect(path(res.headers().location, baseURL!)).toBe(GOOGLE_ON ? "/connect-google?error=state_mismatch" : "/create");
  });
});
