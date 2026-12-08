/**
 * Account page: the delete dialog's guards (email must match, password needed), a wrong password shows the error,
 * Cancel sends nothing, and a real delete signs the user out for good. Uses its own e2e-h2-* user.
 */
import { expect, test } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { PAGE_LOAD, newUser } from "./ui-support";

let U: Awaited<ReturnType<typeof newUser>>;

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  U = await newUser(browser, baseURL!, "acctdel", ["Doomed"]);
});

test.afterAll(async () => {
  if (U) await deleteTestUsers([U.email]);
});

test("delete account from the Account page", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, storageState: U.state });
  const page = await ctx.newPage();
  const deletes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "DELETE" && r.url().endsWith("/api/v1/account")) deletes.push(r.url());
  });

  await page.goto("/account");
  await expect(page.getByTestId("account-email")).toHaveText(U.email, { timeout: PAGE_LOAD });
  await expect(page.getByRole("link", { name: "Account" }).first()).toBeVisible();

  // Cancel sends nothing
  await page.getByTestId("account-delete-open").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog")).toContainText("cannot be undone");
  await page.getByTestId("account-delete-cancel").click();
  await expect(page.getByRole("dialog")).toBeHidden();
  expect(deletes).toEqual([]);

  // Submit stays disabled until the email matches and a password is typed
  await page.getByTestId("account-delete-open").click();
  const submit = page.getByTestId("account-delete-submit");
  await expect(submit).toBeDisabled();
  await page.getByTestId("account-delete-email").fill("someone-else@test.clipcart.local");
  await page.getByTestId("account-delete-password").fill("password123");
  await expect(submit).toBeDisabled();
  await page.getByTestId("account-delete-email").fill(U.email.toUpperCase());
  await page.getByTestId("account-delete-password").fill("");
  await expect(submit).toBeDisabled();

  // A wrong password shows the error inline and deletes nothing
  await page.getByTestId("account-delete-password").fill("not-my-password");
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByTestId("account-delete-error")).toContainText("Nothing was deleted", { timeout: 15_000 });
  expect(deletes.length).toBe(1);

  // The right password deletes the account and lands on the home page, signed out
  await page.getByTestId("account-delete-password").fill("password123");
  await Promise.all([page.waitForURL((u) => new URL(u).pathname === "/", { timeout: 30_000 }), submit.click()]);
  expect(deletes.length).toBe(2);
  await page.goto("/characters");
  await page.waitForURL("**/sign-in", { timeout: PAGE_LOAD });
  await ctx.close();
});
