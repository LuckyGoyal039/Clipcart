/**
 * Google ON (fake keys, playwright.google.config.ts; adopted from the hostile round). An existing password account meets Google:
 * account_not_linked -> "Sign in and connect Google" -> connected, and every way that can go wrong.
 * Plan refs: FINAL-PLAN.md §1.2-§1.4, §3 auth-form / startGoogleLink, L3-L7, R5.
 */
import type { Browser } from "@playwright/test";
import { expect, test, newCtx } from "./on-support";
import {
  PASSWORD,
  TEXT,
  cleanupUsers,
  endSql,
  fakeGoogle,
  googleRows,
  googleRowsBySub,
  h3Email,
  randomSub,
  userRow,
  H3_BASE,
  type GooglePlan,
} from "./on-support";

const created: string[] = [];
test.afterAll(async () => {
  await cleanupUsers(created);
  await endSql();
});

async function passwordUser(browser: Browser, tag: string) {
  const email = h3Email(tag);
  created.push(email);
  const ctx = await newCtx(browser);
  const res = await ctx.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "H3 Pw" } });
  expect(res.status()).toBe(200);
  await ctx.close();
  return email;
}

/** Signed-out page: Google with the same email -> account_not_linked on /sign-in. */
async function hitNotLinked(page: import("@playwright/test").Page, email: string, sub: string, emailCase = (e: string) => e) {
  const g = await fakeGoogle(page, { mode: "allow", claims: { sub, email: emailCase(email), email_verified: true, name: "H3 G" } });
  await page.goto("/sign-in");
  await page.getByTestId("auth-google").click();
  await page.waitForURL(/\/sign-in\?error=account_not_linked/);
  return g;
}

async function signInToLink(page: import("@playwright/test").Page, email: string, password = PASSWORD) {
  await page.getByTestId("auth-email").fill(email);
  await page.getByTestId("auth-password").fill(password);
  await expect(page.getByTestId("auth-submit")).toHaveText("Sign in and connect Google");
  await page.getByTestId("auth-submit").click();
}

test.describe("account_not_linked", () => {
  test("L1 Google with a password account's email (mixed case) is refused: account_not_linked text, no session, no google row (plan §1.2, L3)", async ({ page, browser }) => {
    const email = await passwordUser(browser, "nl-");
    const sub = randomSub();
    await hitNotLinked(page, email, sub, (e) => e.replace(/^e2e/, "E2E").replace("test.clipcart", "Test.ClipCart"));
    await expect(page.getByTestId("auth-error")).toHaveText(TEXT.notLinked);
    await expect(page.getByTestId("link-after-sign-in")).toBeVisible();
    await expect(page.getByTestId("auth-google")).toHaveCount(0);
    expect(await googleRowsBySub(sub)).toHaveLength(0);
    await page.goto("/create");
    await page.waitForURL(/\/sign-in/);
  });

  test("L2 password then Google: lands on /connect-google 'Google is connected', row on the password user, emailVerified still false (plan §1.2-1.3, L4)", async ({ page, browser }) => {
    const email = await passwordUser(browser, "link-");
    const sub = randomSub();
    await hitNotLinked(page, email, sub);
    await signInToLink(page, email);
    await page.waitForURL(/\/connect-google$/);
    await expect(page.getByTestId("google-linked")).toBeVisible();
    await expect(page.getByTestId("google-linked")).toContainText("Google is connected");
    await expect(page.getByTestId("connect-google-error")).toHaveCount(0);
    const [u] = await userRow(email);
    const rows = await googleRows(u.id);
    expect(rows.map((r) => r.account_id)).toEqual([sub]);
    expect(u.email_verified).toBe(false);
  });

  test("L3 after linking, Google alone signs in as the SAME user and marks the email verified; the password still works (plan L4)", async ({ page, browser }) => {
    const email = await passwordUser(browser, "link2-");
    const sub = randomSub();
    await hitNotLinked(page, email, sub);
    await signInToLink(page, email);
    await page.waitForURL(/\/connect-google$/);
    const [before] = await userRow(email);

    const g = await newCtx(browser);
    const gp = await g.newPage();
    await fakeGoogle(gp, { mode: "allow", claims: { sub, email, email_verified: true, name: "H3 G" } });
    await gp.goto("/sign-in");
    await gp.getByTestId("auth-google").click();
    await gp.waitForURL(/\/create$/);
    await g.close();
    const [after] = await userRow(email);
    expect(after.id).toBe(before.id);
    expect(after.email_verified).toBe(true);

    const pw = await newCtx(browser);
    const pp = await pw.newPage();
    await pp.goto("/sign-in");
    await pp.getByTestId("auth-email").fill(email);
    await pp.getByTestId("auth-password").fill(PASSWORD);
    await expect(pp.getByTestId("auth-submit")).toHaveText("Sign in");
    await pp.getByTestId("auth-submit").click();
    await pp.waitForURL(/\/create$/);
    await pw.close();
  });

  test("L4 wrong password in the link form is explained, and the corrected password still goes on to Google (plan §1.2; no silent failure)", async ({ page, browser }) => {
    const email = await passwordUser(browser, "wrongpw-");
    const sub = randomSub();
    const g = await hitNotLinked(page, email, sub);
    const before = g.authorize.length;
    await signInToLink(page, email, "not-the-password");
    await expect(page.getByTestId("auth-error")).toBeVisible();
    await expect(page.getByTestId("auth-error")).not.toHaveText(TEXT.notLinked);
    expect(g.authorize.length).toBe(before);
    await expect(page.getByTestId("auth-submit")).toBeEnabled();
    await signInToLink(page, email);
    await page.waitForURL(/\/connect-google$/);
    await expect(page.getByTestId("google-linked")).toBeVisible();
  });

  test("L5 the post-password link sends login_hint = the typed email (plan §1.2 loginHint)", async ({ page, browser }) => {
    const email = await passwordUser(browser, "hint-");
    const g = await hitNotLinked(page, email, randomSub());
    g.plan.current = { mode: "page" };
    await signInToLink(page, email);
    await page.waitForURL(/accounts\.google\.com/);
    expect(new URL(g.authorize.at(-1)!.url()).searchParams.get("login_hint")).toBe(email);
  });

  const failures: Array<[string, (email: string) => GooglePlan, RegExp, string]> = [
    ["L6 a different Google email", () => ({ mode: "allow", claims: { sub: randomSub(), email: h3Email("other-"), email_verified: true } }), /error=email_does_not_match/, TEXT.differentEmail],
    ["L7 an unverified Google email", (e) => ({ mode: "allow", claims: { sub: randomSub(), email: e, email_verified: false } }), /error=unable_to_link_account/, TEXT.unableToLink],
    ["L8 cancel at Google", () => ({ mode: "cancel", description: "h3-desc-should-not-show" }), /error=access_denied/, TEXT.cancelled],
  ];
  for (const [name, plan, url, text] of failures) {
    test(`${name} during the post-password link ends on /connect-google with the text, a retry button, and the password session kept (plan §1.3-1.4, L5/L6, R5)`, async ({ page, browser }) => {
      const email = await passwordUser(browser, "fail-");
      const g = await hitNotLinked(page, email, randomSub());
      g.plan.current = plan(email);
      await signInToLink(page, email);
      await page.waitForURL(/\/connect-google\?error=/);
      expect(page.url()).toMatch(url);
      await expect(page.getByTestId("connect-google-error")).toHaveText(text);
      await expect(page.getByTestId("connect-google")).toHaveText("Try connecting Google again");
      await expect(page.getByTestId("user-name")).toHaveText("H3 Pw"); // still signed in with the password
      await expect(page.getByText("h3-desc-should-not-show")).toHaveCount(0);
      const [u] = await userRow(email);
      expect(await googleRows(u.id)).toHaveLength(0);
    });
  }

  test("L9 if starting the link fails after the password sign-in, a toast says so and /connect-google shows link_start_failed (plan §3 auth-form 'show a toast and router.replace')", async ({ page, browser }) => {
    const email = await passwordUser(browser, "lsf-");
    await hitNotLinked(page, email, randomSub());
    await page.route("**/api/auth/link-social", (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"message":"h3 boom"}' }));
    await signInToLink(page, email);
    await page.waitForURL(/\/connect-google\?error=link_start_failed$/);
    await expect(page.getByText("Could not start connecting Google")).toBeVisible();
    await expect(page.getByTestId("connect-google-error")).toHaveText(TEXT.linkStartFailed);
    await expect(page.getByTestId("connect-google")).toBeEnabled();
  });

  test("L10 retry from /connect-google after a wrong Google email connects the right one (plan §1.3 retry button)", async ({ page, browser }) => {
    const email = await passwordUser(browser, "retry-");
    const sub = randomSub();
    const g = await hitNotLinked(page, email, randomSub());
    g.plan.current = { mode: "allow", claims: { sub: randomSub(), email: h3Email("wrong-"), email_verified: true } };
    await signInToLink(page, email);
    await page.waitForURL(/\/connect-google\?error=email_does_not_match/);
    g.plan.current = { mode: "allow", claims: { sub, email, email_verified: true } };
    await page.getByTestId("connect-google").click();
    await page.waitForURL(/\/connect-google$/);
    await expect(page.getByTestId("google-linked")).toBeVisible();
    expect((await googleRowsBySub(sub)).length).toBe(1);
  });

  test("L11 a Google account already on another ClipCart user is refused with its text; the other user keeps it (plan L7)", async ({ page, browser }) => {
    const sub = randomSub();
    const ownerEmail = h3Email("owner-");
    created.push(ownerEmail);
    const oc = await newCtx(browser);
    const op = await oc.newPage();
    await fakeGoogle(op, { mode: "allow", claims: { sub, email: ownerEmail, email_verified: true, name: "Owner" } });
    await op.goto("/sign-in");
    await op.getByTestId("auth-google").click();
    await op.waitForURL(/\/create$/);
    await oc.close();
    const [owner] = await userRow(ownerEmail);

    const email = await passwordUser(browser, "thief-");
    await page.context().request.post("/api/auth/sign-in/email", { data: { email, password: PASSWORD }, headers: { Origin: H3_BASE } });
    await fakeGoogle(page, { mode: "allow", claims: { sub, email, email_verified: true } });
    await page.goto("/connect-google");
    await page.getByTestId("connect-google").click();
    await page.waitForURL(/\/connect-google\?error=/);
    await expect(page.getByTestId("connect-google-error")).toHaveText(TEXT.alreadyLinked);
    const rows = await googleRowsBySub(sub);
    expect(rows.map((r) => r.user_id)).toEqual([owner.id]);
  });

  test("L12 account_not_linked on /sign-up does not pretend to link: normal 'Create account' and the button stays (plan §1.2 is sign-in only)", async ({ page }) => {
    await page.goto("/sign-up?error=account_not_linked");
    await expect(page.getByTestId("auth-error")).toHaveText(TEXT.notLinked);
    await expect(page.getByTestId("auth-submit")).toHaveText("Create account");
    await expect(page.getByTestId("link-after-sign-in")).toHaveCount(0);
  });
});
