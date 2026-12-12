/**
 * Google ON (fake keys, playwright.google.config.ts; adopted from the hostile round). Extra attempts to break the UX: two tabs, slow starts,
 * retry after cancel, odd Google profiles, email case, and the state after linking.
 * Plan refs: FINAL-PLAN.md §1, §3, §4 R5/R7/R9, track /oauth-error routing.
 */
import {
  PASSWORD,
  TEXT,
  cleanupUsers,
  endSql,
  expect,
  fakeGoogle,
  googleRowsBySub,
  h3Email,
  newCtx,
  randomSub,
  test,
  userRow,
} from "./on-support";

const created: string[] = [];
test.afterAll(async () => {
  await cleanupUsers(created);
  await endSql();
});

test("X1 sign-in started in two tabs: finishing the older one shows 'expired ... another tab' on /sign-in (plan §3 state_* text)", async ({ context }) => {
  const t1 = await context.newPage();
  const g1 = await fakeGoogle(t1, { mode: "page" });
  await t1.goto("/sign-in");
  await t1.getByTestId("auth-google").click();
  await t1.waitForURL(/accounts\.google\.com/);
  const t2 = await context.newPage();
  await fakeGoogle(t2, { mode: "page" });
  await t2.goto("/sign-in");
  await t2.getByTestId("auth-google").click();
  await t2.waitForURL(/accounts\.google\.com/);
  const state1 = new URL(g1.authorize[0].url()).searchParams.get("state")!;
  const code = Buffer.from(JSON.stringify({ sub: randomSub(), email: h3Email("tabs-"), email_verified: true })).toString("base64url");
  await t1.goto(`/api/auth/callback/google?code=${code}&state=${encodeURIComponent(state1)}`);
  await t1.waitForURL(/\/sign-in\?error=/);
  await expect(t1.getByTestId("auth-error")).toHaveText(TEXT.expired);
});

test("X2 link started in two tabs: the older one lands on /connect-google (not a silent bounce) with 'expired' (track /oauth-error routing, R9)", async ({ context }) => {
  const email = h3Email("tabslink-");
  created.push(email);
  const res = await context.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "Tabs" } });
  expect(res.status()).toBe(200);
  const t1 = await context.newPage();
  const g1 = await fakeGoogle(t1, { mode: "page" });
  await t1.goto("/connect-google");
  await t1.getByTestId("connect-google").click();
  await t1.waitForURL(/accounts\.google\.com/);
  const t2 = await context.newPage();
  await fakeGoogle(t2, { mode: "page" });
  await t2.goto("/connect-google");
  await t2.getByTestId("connect-google").click();
  await t2.waitForURL(/accounts\.google\.com/);
  const state1 = new URL(g1.authorize[0].url()).searchParams.get("state")!;
  const sub = randomSub();
  const code = Buffer.from(JSON.stringify({ sub, email, email_verified: true })).toString("base64url");
  await t1.goto(`/api/auth/callback/google?code=${code}&state=${encodeURIComponent(state1)}`);
  await t1.waitForURL(/\/connect-google/);
  // Either the older state still works (connected) or it is refused with visible text; never silent.
  const linked = await t1.getByTestId("google-linked").count();
  if (!linked) await expect(t1.getByTestId("connect-google-error")).toHaveText(TEXT.expired);
});

test("X3 while sign-in/social is pending the button is disabled and keeps its name (plan §3 loading guard)", async ({ page }) => {
  await fakeGoogle(page, { mode: "page" });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route("**/api/auth/sign-in/social", async (r) => {
    await gate;
    await r.continue();
  });
  await page.goto("/sign-in");
  const btn = page.getByTestId("auth-google");
  await btn.click();
  await expect(btn).toBeDisabled();
  await expect(btn).toHaveAccessibleName(/Continue with Google/);
  release();
  await page.waitForURL(/accounts\.google\.com/);
});

test("X4 while link-social is pending Connect Google is disabled (plan §3 loading guard)", async ({ context, page }) => {
  const email = h3Email("pend-");
  created.push(email);
  await context.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "Pend" } });
  await fakeGoogle(page, { mode: "page" });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route("**/api/auth/link-social", async (r) => {
    await gate;
    await r.continue();
  });
  await page.goto("/connect-google");
  const btn = page.getByTestId("connect-google");
  await btn.click();
  await expect(btn).toBeDisabled();
  release();
  await page.waitForURL(/accounts\.google\.com/);
});

test("X5 after cancelling at Google, trying again from the same page signs a new user in (plan §1.1, §3)", async ({ page }) => {
  const email = h3Email("again-");
  created.push(email);
  const g = await fakeGoogle(page, { mode: "cancel" });
  await page.goto("/sign-in");
  await page.getByTestId("auth-google").click();
  await page.waitForURL(/error=access_denied/);
  await expect(page.getByTestId("auth-error")).toHaveText(TEXT.cancelled);
  g.plan.current = { mode: "allow", claims: { sub: randomSub(), email, email_verified: true, name: "Again" } };
  await page.getByTestId("auth-google").click();
  await page.waitForURL(/\/home$/);
  await expect(page.getByTestId("user-name")).toHaveText("Again");
});

test("X6 a Google name containing markup is shown as text, nothing is injected (plan R7)", async ({ page }) => {
  const email = h3Email("xssname-");
  created.push(email);
  let dialog = false;
  page.on("dialog", (d) => {
    dialog = true;
    void d.dismiss();
  });
  const name = '<img src=x onerror="alert(1)" id=h3nm>';
  await fakeGoogle(page, { mode: "allow", claims: { sub: randomSub(), email, email_verified: true, name } });
  await page.goto("/sign-in");
  await page.getByTestId("auth-google").click();
  await page.waitForURL(/\/home$/);
  await expect(page.getByTestId("user-name")).toHaveText(name);
  await expect(page.locator("#h3nm")).toHaveCount(0);
  expect(dialog).toBe(false);
});

test("X7 a Google profile without a name still lands on /home (plan §1.1 new Google user)", async ({ page }) => {
  const email = h3Email("noname-");
  created.push(email);
  await fakeGoogle(page, { mode: "allow", claims: { sub: randomSub(), email, email_verified: true } });
  await page.goto("/sign-in");
  await page.getByTestId("auth-google").click();
  await page.waitForURL(/\/home$/);
  expect(await userRow(email)).toHaveLength(1);
});

test("X8 Google with a MIXED-CASE email creates one account; a later password sign-up with the lower-case email is refused with the Google hint (plan §1, L3)", async ({ page, browser }) => {
  const email = h3Email("case-");
  created.push(email);
  const mixed = email.replace(/^e2e-gon/, "E2E-GON").replace("@test.clipcart.local", "@Test.ClipCart.Local");
  const ctx = await newCtx(browser);
  const p = await ctx.newPage();
  await fakeGoogle(p, { mode: "allow", claims: { sub: randomSub(), email: mixed, email_verified: true, name: "Case" } });
  await p.goto("/sign-in");
  await p.getByTestId("auth-google").click();
  await p.waitForURL(/\/home$/);
  await ctx.close();
  expect(await userRow(email)).toHaveLength(1);
  await page.goto("/sign-up");
  await page.getByTestId("auth-name").fill("Case Again");
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(PASSWORD);
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("auth-error")).toContainText("If you signed up with Google, use Continue with Google.");
  expect(await userRow(email)).toHaveLength(1);
});

test("X9 after linking, the sidebar entry stays and /connect-google says connected after a password sign-in (plan §1.3)", async ({ browser }) => {
  const email = h3Email("after-");
  created.push(email);
  const ctx = await newCtx(browser);
  await ctx.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "After" } });
  const page = await ctx.newPage();
  const sub = randomSub();
  await fakeGoogle(page, { mode: "allow", claims: { sub, email, email_verified: true } });
  await page.goto("/connect-google");
  await page.getByTestId("connect-google").click();
  await page.waitForURL(/\/connect-google$/);
  await expect(page.getByTestId("google-linked")).toBeVisible();
  await ctx.close();

  const pw = await newCtx(browser);
  const pp = await pw.newPage();
  await pp.goto("/sign-in");
  await pp.getByTestId("auth-email").fill(email);
  await pp.getByTestId("auth-password").fill(PASSWORD);
  await pp.getByTestId("auth-submit").click();
  await pp.waitForURL(/\/home$/);
  await pp.goto("/profile");
  await pp.getByTestId("profile-connect-google").click();
  await pp.waitForURL(/\/connect-google$/);
  await expect(pp.getByTestId("google-linked")).toBeVisible();
  expect(await googleRowsBySub(sub)).toHaveLength(1);
  await pw.close();
});

test("X10 a signed-in person who lands on a sign-in error (/oauth-error) is never bounced silently: the code reaches /connect-google (track /oauth-error routing, R9)", async ({ context, page }) => {
  const email = h3Email("bounce-");
  created.push(email);
  await context.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "Bounce" } });
  for (const [code, text] of [
    ["state_not_found", TEXT.expired],
    ["invalid_callback_request", TEXT.expired],
    ["some_new_code", TEXT.generic],
  ] as const) {
    await page.goto(`/oauth-error?error=${code}`);
    await page.waitForURL(/\/connect-google\?error=/);
    await expect(page.getByTestId("connect-google-error"), code).toHaveText(text);
  }
});

test("X11 the account_not_linked flow with Google returning the SAME email in different case connects Google (plan §1.2 'matching email', L3 uses Victim@X.test)", async ({ page, browser }) => {
  const email = h3Email("caselink-");
  created.push(email);
  const setup = await newCtx(browser);
  await setup.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "Case Link" } });
  await setup.close();
  const mixed = email.replace(/^e2e-gon/, "E2E-GON").replace("@test.clipcart.local", "@Test.ClipCart.Local");
  const sub = randomSub();
  await fakeGoogle(page, { mode: "allow", claims: { sub, email: mixed, email_verified: true, name: "Case Link" } });
  await page.goto("/sign-in");
  await page.getByTestId("auth-google").click();
  await page.waitForURL(/error=account_not_linked/);
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(PASSWORD);
  await page.getByTestId("auth-submit").click();
  await page.waitForURL(/\/connect-google/);
  await expect(page.getByTestId("connect-google-error")).toHaveCount(0);
  await expect(page.getByTestId("google-linked")).toBeVisible();
  expect(await googleRowsBySub(sub)).toHaveLength(1);
});

test("X12 the 'Sign in and connect Google' form typed with an UPPER-CASE email still links (plan §1.2)", async ({ page, browser }) => {
  const email = h3Email("upper-");
  created.push(email);
  const setup = await newCtx(browser);
  await setup.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "Upper" } });
  await setup.close();
  const sub = randomSub();
  await fakeGoogle(page, { mode: "allow", claims: { sub, email, email_verified: true } });
  await page.goto("/sign-in");
  await page.getByTestId("auth-google").click();
  await page.waitForURL(/error=account_not_linked/);
  await page.getByTestId("auth-email").fill(email.toUpperCase());
  await page.getByTestId("auth-password").fill(PASSWORD);
  await page.getByTestId("auth-submit").click();
  await page.waitForURL(/\/connect-google/);
  await expect(page.getByTestId("google-linked")).toBeVisible();
});

test("X13 hitting Better Auth's sign-in rate limit (429) is explained on the page, never silent (track: no silent failures)", async ({ context, page }) => {
  for (let i = 0; i < 4; i++) {
    await context.request.post("/api/auth/sign-in/social", { data: { provider: "google", callbackURL: "/create", disableRedirect: true } });
  }
  await fakeGoogle(page, { mode: "page" });
  let status = 0;
  page.on("response", (r) => {
    if (r.url().endsWith("/api/auth/sign-in/social")) status = r.status();
  });
  await page.goto("/sign-in");
  await page.getByTestId("auth-google").click();
  await expect(page.getByTestId("auth-error")).toHaveText(TEXT.tooMany);
  expect(status).toBe(429);
  await expect(page.getByTestId("auth-google")).toBeEnabled();
});
