/**
 * Google ON (fake keys, playwright.google.config.ts; adopted from the hostile round). Continue with Google on sign-in/up, new and returning
 * Google users, cancel at Google, token failures, stale state, and every error being visibly explained.
 * Plan refs: FINAL-PLAN.md §1 (linking rule), §3 (buttons, oauth-errors), §4 R5/R7, §5c.
 */
import { expect, test, newCtx } from "./on-support";
import {
  TEXT,
  cleanupUsers,
  endSql,
  fakeGoogle,
  googleRows,
  h3Email,
  randomSub,
  readTokenLog,
  userRow,
  FAKE_ID,
  H3_BASE,
} from "./on-support";

const created: string[] = [];
test.afterAll(async () => {
  await cleanupUsers(created);
  await endSql();
});

test.describe("new and returning Google users", () => {
  test("G1 new Google user from /sign-in lands on /create, signed in, verified, one google row with sub (plan §1.1, L1)", async ({ page }) => {
    const email = h3Email("new-");
    created.push(email);
    const sub = randomSub();
    await fakeGoogle(page, { mode: "allow", claims: { sub, email, email_verified: true, name: "H3 Google Person" } });
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/\/create$/);
    await expect(page.getByTestId("user-name")).toHaveText("H3 Google Person");
    const [u] = await userRow(email);
    expect(u, "user row created").toBeTruthy();
    expect(u.email_verified).toBe(true);
    const rows = await googleRows(u.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].account_id).toBe(sub);
    expect(rows[0].access_token).not.toBe("h3-plain-access"); // encryptOAuthTokens (R7)
  });

  test("G2 new Google user from /sign-up lands on /create (plan §1.1, §3 GoogleSignInButton callbackURL /create)", async ({ page }) => {
    const email = h3Email("newup-");
    created.push(email);
    await fakeGoogle(page, { mode: "allow", claims: { sub: randomSub(), email, email_verified: true, name: "H3 Up" } });
    await page.goto("/sign-up");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/\/create$/);
    await expect(page.getByTestId("user-name")).toHaveText("H3 Up");
  });

  test("G3 returning Google user (fresh browser) is the same user and still one google row (plan §1.1, L2)", async ({ browser }) => {
    const email = h3Email("ret-");
    created.push(email);
    const sub = randomSub();
    for (let i = 0; i < 2; i++) {
      const ctx = await newCtx(browser);
      const page = await ctx.newPage();
      await fakeGoogle(page, { mode: "allow", claims: { sub, email, email_verified: true, name: "H3 Returning" } });
      await page.goto("/sign-in");
      await page.getByTestId("auth-google").click();
      await page.waitForURL(/\/create$/);
      await ctx.close();
    }
    const users = await userRow(email);
    expect(users).toHaveLength(1);
    expect(await googleRows(users[0].id)).toHaveLength(1);
  });

  test("G4 the server's token request uses the fake client id, the test server's redirect URI and PKCE (plan §5c, R6)", async ({ page }) => {
    const email = h3Email("tok-");
    created.push(email);
    const sub = randomSub();
    await fakeGoogle(page, { mode: "allow", claims: { sub, email, email_verified: true, name: "H3 Tok" } });
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/\/create$/);
    const entry = readTokenLog().find((e) => e.sub === sub);
    expect(entry, "token endpoint was called for this sign-in").toBeTruthy();
    expect(entry!.client_id).toBe(FAKE_ID);
    expect(entry!.redirect_uri).toBe(`${H3_BASE}/api/auth/callback/google`);
    expect(entry!.grant_type).toBe("authorization_code");
    expect(entry!.has_code_verifier).toBe(true);
    expect(readTokenLog().some((e) => e.refused)).toBe(false); // nothing else tried to reach Google
  });
});

test.describe("cancel and failures are always explained", () => {
  test("G5 cancel at Google from /sign-in shows 'cancelled', no session, and never shows error_description (plan §3 oauth-errors, R7)", async ({ page }) => {
    await fakeGoogle(page, { mode: "cancel", description: "EVIL-DESCRIPTION-h3 click http://evil.example" });
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/\/sign-in\?error=access_denied/);
    await expect(page.getByTestId("auth-error")).toHaveText(TEXT.cancelled);
    await expect(page.getByText("EVIL-DESCRIPTION-h3")).toHaveCount(0);
    await expect(page.getByTestId("auth-google")).toBeEnabled();
    const s = await page.request.get("/api/auth/get-session");
    expect(await s.text()).toMatch(/^(null|)$/);
  });

  test("G6 cancel at Google from /sign-up comes back to /sign-in with 'cancelled' (plan §3 errorCallbackURL /sign-in)", async ({ page }) => {
    await fakeGoogle(page, { mode: "cancel" });
    await page.goto("/sign-up");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/\/sign-in\?error=access_denied/);
    await expect(page.getByTestId("auth-error")).toHaveText(TEXT.cancelled);
  });

  test("G7 a failing Google token exchange ends on /sign-in with visible text, never a 500 page (plan §3 generic text, R5)", async ({ page }) => {
    await fakeGoogle(page, { mode: "allow", claims: { sub: randomSub(), email: h3Email("tokfail-"), email_verified: true, __token_status: 400 } });
    const statuses: number[] = [];
    page.on("response", (r) => {
      if (r.url().startsWith(H3_BASE)) statuses.push(r.status());
    });
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/\/sign-in\?error=/);
    await expect(page.getByTestId("auth-error")).toBeVisible();
    await expect(page.getByTestId("auth-error")).not.toHaveText("");
    expect(statuses.filter((s) => s >= 500)).toEqual([]);
  });

  test("G8 a Google callback finished in another browser (no state cookie) shows 'expired' on /sign-in (plan §3 state_* text)", async ({ browser }) => {
    const a = await newCtx(browser);
    const pa = await a.newPage();
    const g = await fakeGoogle(pa, { mode: "page" });
    await pa.goto("/sign-in");
    await pa.getByTestId("auth-google").click();
    await pa.waitForURL(/accounts\.google\.com/);
    const state = new URL(g.authorize[0].url()).searchParams.get("state")!;
    await a.close();
    const b = await newCtx(browser);
    const pb = await b.newPage();
    const code = Buffer.from(JSON.stringify({ sub: randomSub(), email: h3Email("x-"), email_verified: true })).toString("base64url");
    await pb.goto(`/api/auth/callback/google?code=${code}&state=${encodeURIComponent(state)}`);
    await pb.waitForURL(/\/sign-in\?error=state_/);
    await expect(pb.getByTestId("auth-error")).toHaveText(TEXT.expired);
    await b.close();
  });

  test("G9 replaying a used callback URL (signed out) shows 'expired', not a blank page or 500 (plan §3 state_* text)", async ({ browser }) => {
    const email = h3Email("replay-");
    created.push(email);
    const ctx = await newCtx(browser);
    const page = await ctx.newPage();
    await fakeGoogle(page, { mode: "allow", claims: { sub: randomSub(), email, email_verified: true, name: "H3 Replay" } });
    let callback = "";
    page.on("request", (r) => {
      if (r.url().includes("/api/auth/callback/google")) callback = r.url();
    });
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/\/create$/);
    await ctx.close();
    const fresh = await newCtx(browser);
    const p2 = await fresh.newPage();
    const res = await p2.goto(callback);
    expect(res!.status()).toBeLessThan(500);
    await p2.waitForURL(/\/sign-in\?error=/);
    await expect(p2.getByTestId("auth-error")).toHaveText(TEXT.expired);
    await fresh.close();
  });

  test("G10 if /api/auth/sign-in/social fails, the button is re-enabled and the failure is written on the page (plan §3 loading guard; no silent failure)", async ({ page }) => {
    await page.route("**/api/auth/sign-in/social", (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"message":"boom"}' }));
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await expect(page.getByTestId("auth-error")).toHaveText(TEXT.couldNotReach);
    await expect(page.getByText("Google sign-in failed", { exact: true })).toBeVisible(); // toast
    await expect(page.getByTestId("auth-google")).toBeEnabled();
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  test("G11 a network drop on sign-in/social is explained the same way on /sign-up (no silent failure)", async ({ page }) => {
    await page.route("**/api/auth/sign-in/social", (r) => r.abort("connectionreset"));
    await page.goto("/sign-up");
    await page.getByTestId("auth-google").click();
    await expect(page.getByTestId("auth-error")).toHaveText(TEXT.couldNotReach);
    await expect(page.getByTestId("auth-google")).toBeEnabled();
  });

  test("G12 Google answering an unknown error code shows the generic text, never the code (plan §3 allowlist)", async ({ page }) => {
    // A real state from a started sign-in, then Google redirects back with a strange error.
    const g = await fakeGoogle(page, { mode: "page" });
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/accounts\.google\.com/);
    const state = new URL(g.authorize[0].url()).searchParams.get("state")!;
    await page.goto(`/api/auth/callback/google?error=temporarily_unavailable_h3zz&state=${encodeURIComponent(state)}`);
    await page.waitForURL(/\/sign-in\?error=/);
    await expect(page.getByTestId("auth-error")).toHaveText(TEXT.generic);
    await expect(page.getByText("h3zz")).toHaveCount(0);
  });
});

test.describe("button behaviour", () => {
  test("G13 double click on /sign-up sends exactly one sign-in/social request and one authorize (plan §3 loading guard, §5c)", async ({ page }) => {
    const g = await fakeGoogle(page, { mode: "page" });
    let starts = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/api/auth/sign-in/social")) starts++;
    });
    await page.goto("/sign-up");
    await page.getByTestId("auth-google").dblclick();
    await page.waitForURL(/accounts\.google\.com/);
    expect(starts).toBe(1);
    expect(g.authorize).toHaveLength(1);
  });

  test("G14 coming Back from Google leaves Continue with Google usable again (plan §3 pageshow reset)", async ({ page }) => {
    const g = await fakeGoogle(page, { mode: "page" });
    await page.goto("/sign-in");
    await page.getByTestId("auth-google").click();
    await page.waitForURL(/accounts\.google\.com/);
    await page.goBack();
    await page.waitForURL(/\/sign-in$/);
    const btn = page.getByTestId("auth-google");
    await expect(btn).toBeEnabled();
    await expect(btn.getByTestId("google-logo")).toBeVisible();
    await btn.click();
    await page.waitForURL(/accounts\.google\.com/);
    expect(g.authorize).toHaveLength(2);
  });

  test("G15 sign-up with an email that already exists adds the Google hint (plan §3 auth-form USER_ALREADY_EXISTS)", async ({ page, browser }) => {
    const email = h3Email("dup-");
    created.push(email);
    const ctx = await newCtx(browser);
    await ctx.request.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Dup" } });
    await ctx.close();
    await page.goto("/sign-up");
    await page.getByTestId("auth-name").fill("Dup Again");
    await page.getByTestId("auth-email").fill(email);
    await page.getByTestId("auth-password").fill("password123");
    await page.getByTestId("auth-submit").click();
    await expect(page.getByTestId("auth-error")).toContainText("If you signed up with Google, use Continue with Google.");
  });

  test("G16 sign-up with the email of a Google-only user also points to Continue with Google (plan §3)", async ({ page, browser }) => {
    const email = h3Email("gonly-");
    created.push(email);
    const ctx = await newCtx(browser);
    const p = await ctx.newPage();
    await fakeGoogle(p, { mode: "allow", claims: { sub: randomSub(), email, email_verified: true, name: "G Only" } });
    await p.goto("/sign-in");
    await p.getByTestId("auth-google").click();
    await p.waitForURL(/\/create$/);
    await ctx.close();
    await page.goto("/sign-up");
    await page.getByTestId("auth-name").fill("Someone");
    await page.getByTestId("auth-email").fill(email);
    await page.getByTestId("auth-password").fill("password123");
    await page.getByTestId("auth-submit").click();
    await expect(page.getByTestId("auth-error")).toContainText("If you signed up with Google, use Continue with Google.");
  });

  test("G17 the 'or' divider and button sit above the email form on both pages (plan §3 'with an or divider')", async ({ page }) => {
    for (const p of ["/sign-in", "/sign-up"]) {
      await page.goto(p);
      const g = await page.getByTestId("auth-google").boundingBox();
      const e = await page.getByTestId("auth-email").boundingBox();
      expect(g!.y).toBeLessThan(e!.y);
      await expect(page.locator("form").getByText("or", { exact: true })).toBeVisible();
    }
  });
});
