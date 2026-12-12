/**
 * Google ON (fake keys, playwright.google.config.ts): a user who signed up with Google (no password) deletes the
 * account from /profile (was /account). Fresh sign-in: just type the email. Old sign-in: "Sign in with Google again" (the fake
 * Google, no real Google call), back on /profile with the dialog open, then delete. The server refusing a session
 * that went stale while the page was open, a cancel at Google, and password users seeing the password field as
 * before. Users: e2e-gdel-*@test.clipcart.local, deleted by exact email afterwards.
 */
import type { BrowserContext, Page } from "@playwright/test";
import { FRESH_SIGN_IN_MINUTES } from "../../src/lib/account-delete";
import { ageSessions, gdelEmail, userRows } from "../support/gdel";
import { RUN_ID } from "../support/run-id";
import { cleanupUsers, endSql, expect, fakeGoogle, randomSub, signUpPassword, test, userRow, type Claims } from "./on-support";

const created: string[] = [];
test.afterAll(async () => {
  await cleanupUsers(created);
  await endSql();
});

/** Signs up with (fake) Google in this page; returns the claims and the new user's id. */
async function googleSignUp(page: Page, tag: string): Promise<{ claims: Claims; userId: string }> {
  const email = gdelEmail(tag);
  created.push(email);
  const claims: Claims = { sub: randomSub(), email, email_verified: true, name: "Gdel Google" };
  await fakeGoogle(page, { mode: "allow", claims });
  await page.goto("/sign-in");
  await page.getByTestId("auth-google").click();
  await page.waitForURL(/\/home$/);
  const [u] = await userRow(email);
  expect(u, "user row created").toBeTruthy();
  return { claims, userId: u.id };
}

/** Ages every session of the user and drops the signed session cache cookie, so the next page reads the row. */
async function makeStale(context: BrowserContext, userId: string) {
  await ageSessions(userId, FRESH_SIGN_IN_MINUTES + 5);
  await context.clearCookies({ name: /session_data/ });
}

async function openDialog(page: Page) {
  await page.goto("/profile");
  await page.getByTestId("account-delete-open").click();
  const dialog = page.getByRole("dialog", { name: "Delete your account?" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("a new Google user deletes right away with just the typed email (no password field)", async ({ page }) => {
  const { claims, userId } = await googleSignUp(page, "ui-fresh");
  const dialog = await openDialog(page);
  await expect(page.getByTestId("account-delete-password")).toHaveCount(0);
  await expect(page.getByTestId("account-delete-fresh-note")).toContainText("no password is needed");
  const submit = page.getByTestId("account-delete-submit");
  await page.getByTestId("account-delete-email").fill("someone-else@test.clipcart.local");
  await expect(submit).toBeDisabled();
  await page.getByTestId("account-delete-email").fill(claims.email.toUpperCase());
  await expect(submit).toBeEnabled();
  await Promise.all([page.waitForURL((u) => new URL(u).pathname === "/", { timeout: 30_000 }), submit.click()]);
  await expect(dialog).toHaveCount(0);
  expect(await userRows(userId)).toEqual({ user: 0, account: 0, session: 0 });
  await page.goto("/characters");
  await page.waitForURL("**/sign-in");
});

test("an old sign-in must sign in with Google again, comes back with the dialog open, then deletes", async ({ page, context }) => {
  const { claims, userId } = await googleSignUp(page, "ui-stale");
  await makeStale(context, userId);
  const dialog = await openDialog(page);
  await expect(page.getByTestId("account-delete-reauth-note")).toContainText("sign in with Google again first");
  await expect(page.getByTestId("account-delete-email")).toHaveCount(0);
  await expect(page.getByTestId("account-delete-submit")).toHaveCount(0);
  const deletes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "DELETE" && r.url().endsWith("/api/v1/account")) deletes.push(r.url());
  });

  // The fake Google answers with the same Google identity: the same user, a new (fresh) session.
  await page.getByTestId("account-delete-reauth").click();
  await page.waitForURL(/\/profile(\?.*)?$/);
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/profile$/); // ?deleting=1 is removed, so a reload does not reopen it
  await expect(page.getByTestId("account-delete-fresh-note")).toBeVisible();
  expect(deletes).toEqual([]);
  const users = await userRow(claims.email);
  expect(users.map((u) => u.id)).toEqual([userId]);

  await page.getByTestId("account-delete-email").fill(claims.email);
  await Promise.all([page.waitForURL((u) => new URL(u).pathname === "/", { timeout: 30_000 }), page.getByTestId("account-delete-submit").click()]);
  expect(deletes).toHaveLength(1);
  expect(await userRows(userId)).toEqual({ user: 0, account: 0, session: 0 });
});

test("a session that goes stale while the page is open: the server refuses and the dialog asks to sign in again", async ({ page }) => {
  const { claims, userId } = await googleSignUp(page, "ui-late");
  await openDialog(page);
  await expect(page.getByTestId("account-delete-fresh-note")).toBeVisible();
  await ageSessions(userId, FRESH_SIGN_IN_MINUTES + 1);
  await page.getByTestId("account-delete-email").fill(claims.email);
  await page.getByTestId("account-delete-submit").click();
  await expect(page.getByTestId("account-delete-error")).toContainText("sign in with Google again first");
  await expect(page.getByTestId("account-delete-error")).toContainText("Nothing was deleted");
  await expect(page.getByTestId("account-delete-reauth")).toBeEnabled();
  await expect(page.getByTestId("account-delete-submit")).toHaveCount(0);
  expect((await userRows(userId)).user).toBe(1);
});

test("cancel at Google during 'sign in again': back on /profile, the dialog says so, nothing is deleted", async ({ page, context }) => {
  const { userId } = await googleSignUp(page, "ui-cancel");
  await makeStale(context, userId);
  const google = await fakeGoogle(page, { mode: "cancel" });
  await openDialog(page);
  await page.getByTestId("account-delete-reauth").click();
  await page.waitForURL(/\/profile(\?.*)?$/);
  await expect(page.getByRole("dialog", { name: "Delete your account?" })).toBeVisible();
  await expect(page.getByTestId("account-delete-error")).toHaveText("Google sign-in was cancelled.");
  await expect(page.getByTestId("account-delete-reauth")).toBeEnabled();
  expect(google.authorize).toHaveLength(1);
  // The request to Google pre-selects the account's own email.
  expect(new URL(google.authorize[0].url()).searchParams.get("login_hint")).toMatch(new RegExp(`^e2e-gdel-${RUN_ID}-ui-cancel-`));
  expect((await userRows(userId)).user).toBe(1);
});

test("a password user on a Google-on server still confirms with the password", async ({ page, context }) => {
  const email = gdelEmail("ui-pw");
  created.push(email);
  await signUpPassword(context, email, "Gdel Password");
  await openDialog(page);
  await expect(page.getByTestId("account-delete-password")).toBeVisible();
  await expect(page.getByTestId("account-delete-fresh-note")).toHaveCount(0);
  await expect(page.getByTestId("account-delete-reauth")).toHaveCount(0);
  await page.getByTestId("account-delete-email").fill(email);
  await expect(page.getByTestId("account-delete-submit")).toBeDisabled();
});
