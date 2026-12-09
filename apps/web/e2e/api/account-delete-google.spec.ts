/**
 * DELETE /api/v1/account for users with no password (signed up with Google), and that password users did not
 * change. A Google-only user re-checks with a fresh sign-in (session created within FRESH_SIGN_IN_MINUTES) plus the
 * typed email; a stale session, even a valid one, cannot delete. Google itself is not needed: the accounts are
 * made Google-only in the database (as "Continue with Google" creates them) and sessions are aged there.
 * Users: e2e-gdel-*@test.clipcart.local, deleted by exact email afterwards.
 */
import { expect, test, type APIRequestContext, type PlaywrightWorkerArgs } from "@playwright/test";
import { FRESH_SIGN_IN_MINUTES } from "../../src/lib/account-delete";
import { deleteTestUsers } from "../support/cleanup";
import { expectProblem } from "../support/options-api";
import {
  GDEL_PASSWORD,
  addGoogleRow,
  ageSessions,
  gdelEmail,
  makeGoogleOnly,
  randomIp,
  sessionCreatedAt,
  signUpIn,
  userRows,
} from "../support/gdel";

const emails: string[] = [];
const contexts: APIRequestContext[] = [];
test.afterAll(async () => {
  for (const c of contexts) await c.dispose().catch(() => {});
  await deleteTestUsers(emails);
});

type U = { email: string; userId: string; ctx: APIRequestContext };

async function newUser(playwright: PlaywrightWorkerArgs["playwright"], baseURL: string, tag: string, googleOnly: boolean): Promise<U> {
  const email = gdelEmail(tag);
  emails.push(email);
  const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL, "x-forwarded-for": randomIp() } });
  contexts.push(ctx);
  const userId = await signUpIn(ctx, email);
  if (googleOnly) await makeGoogleOnly(userId);
  return { email, userId, ctx };
}

const del = (u: U, data: Record<string, unknown>) => u.ctx.delete("/api/v1/account", { data });
const intact = { user: 1, account: 1, session: 1 };
const gone = { user: 0, account: 0, session: 0 };

test.describe("Google-only user (no password)", () => {
  test("with a fresh session: deletes with just the typed email, and the old cookies stop working", async ({ playwright, baseURL }) => {
    const u = await newUser(playwright, baseURL!, "fresh", true);
    expect(await userRows(u.userId)).toEqual(intact);
    const oldState = await u.ctx.storageState();
    const res = await del(u, { confirmEmail: ` ${u.email.toUpperCase()} ` });
    expect(res.status(), await res.text()).toBe(200);
    expect((await res.json()).deleted).toEqual({ characters: 0, photos: 0, generations: 0, images: 0, jobs: 0, objects: 0 });
    const cookies = res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);
    expect(cookies.some((c) => /session_token=;/.test(c)), JSON.stringify(cookies)).toBe(true);
    expect(await userRows(u.userId)).toEqual(gone);
    const replay = await playwright.request.newContext({ baseURL, storageState: oldState, extraHTTPHeaders: { Origin: baseURL! } });
    await expectProblem(await replay.delete("/api/v1/account", { data: { confirmEmail: u.email } }), 401, "UNAUTHENTICATED");
    await replay.dispose();
  });

  test(`with a stale session (signed in ${FRESH_SIGN_IN_MINUTES + 1} min ago): 403 REAUTH_REQUIRED and nothing is deleted`, async ({
    playwright,
    baseURL,
  }) => {
    const u = await newUser(playwright, baseURL!, "stale", true);
    await ageSessions(u.userId, FRESH_SIGN_IN_MINUTES + 1);
    const body = await expectProblem(await del(u, { confirmEmail: u.email }), 403, "REAUTH_REQUIRED");
    expect(body.detail).toContain("sign in with Google again");
    expect(body.detail).toContain("Nothing was deleted");
    // The session itself is still valid (reads work): only deletion asks for a new sign-in.
    expect((await u.ctx.get("/api/v1/me")).status()).toBe(200);
    // A days-old session (a stolen cookie) is refused the same way.
    await ageSessions(u.userId, 60 * 24 * 3);
    await expectProblem(await del(u, { confirmEmail: u.email }), 403, "REAUTH_REQUIRED");
    expect(await userRows(u.userId)).toEqual(intact);
  });

  test("a stale session cannot make itself fresh, and guessing a password does not help", async ({ playwright, baseURL }) => {
    const u = await newUser(playwright, baseURL!, "nofresh", true);
    await ageSessions(u.userId, 60);
    const [before] = await sessionCreatedAt(u.userId);
    // Better Auth's update-session only takes configured extra fields; createdAt is not one.
    const upd = await u.ctx.post("/api/auth/update-session", { data: { createdAt: new Date().toISOString() } });
    expect(upd.status(), await upd.text()).not.toBe(200);
    // A session refresh (get-session) moves expiresAt only, never createdAt.
    expect((await u.ctx.get("/api/auth/get-session?disableCookieCache=true")).status()).toBe(200);
    const [after] = await sessionCreatedAt(u.userId);
    expect(after.getTime()).toBe(before.getTime());
    await expectProblem(await del(u, { confirmEmail: u.email }), 403, "REAUTH_REQUIRED");
    // A password in the request is always checked; this user has none, so any guess fails (and is slowed down).
    const t0 = Date.now();
    await expectProblem(await del(u, { confirmEmail: u.email, password: GDEL_PASSWORD }), 403, "INVALID_PASSWORD");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(await userRows(u.userId)).toEqual(intact);
  });

  test("a wrong confirmation phrase is refused even with a fresh session", async ({ playwright, baseURL }) => {
    const u = await newUser(playwright, baseURL!, "phrase", true);
    for (const confirmEmail of ["someone-else@test.clipcart.local", u.email.slice(0, -1), "delete"]) {
      await expectProblem(await del(u, { confirmEmail }), 422, "CONFIRMATION_MISMATCH");
    }
    await expectProblem(await del(u, { confirmEmail: "" }), 422, "VALIDATION_FAILED");
    await expectProblem(await del(u, {}), 422, "VALIDATION_FAILED");
    await expectProblem(await del(u, { confirmEmail: u.email, extra: 1 }), 422, "VALIDATION_FAILED");
    expect(await userRows(u.userId)).toEqual(intact);
  });

  test(`just inside the window (signed in ${FRESH_SIGN_IN_MINUTES - 1} min ago) still deletes`, async ({ playwright, baseURL }) => {
    const u = await newUser(playwright, baseURL!, "edge", true);
    await ageSessions(u.userId, FRESH_SIGN_IN_MINUTES - 1);
    const res = await del(u, { confirmEmail: u.email });
    expect(res.status(), await res.text()).toBe(200);
    expect(await userRows(u.userId)).toEqual(gone);
  });
});

test.describe("password users are unchanged", () => {
  test("a fresh session never replaces the password; a wrong one is 403", async ({ playwright, baseURL }) => {
    const u = await newUser(playwright, baseURL!, "pw", false);
    const missing = await expectProblem(await del(u, { confirmEmail: u.email }), 422, "VALIDATION_FAILED");
    expect(missing.errors).toEqual([{ path: "password", message: "Enter your password" }]);
    await expectProblem(await del(u, { confirmEmail: u.email, password: "wrong-password" }), 403, "INVALID_PASSWORD");
    await expectProblem(await del(u, { confirmEmail: "other@test.clipcart.local", password: GDEL_PASSWORD }), 422, "CONFIRMATION_MISMATCH");
    expect(await userRows(u.userId)).toEqual(intact);
  });

  test("with an old session the right password still deletes", async ({ playwright, baseURL }) => {
    const u = await newUser(playwright, baseURL!, "pwold", false);
    await ageSessions(u.userId, 60 * 24);
    await expectProblem(await del(u, { confirmEmail: u.email }), 422, "VALIDATION_FAILED");
    const res = await del(u, { confirmEmail: u.email, password: GDEL_PASSWORD });
    expect(res.status(), await res.text()).toBe(200);
    expect(await userRows(u.userId)).toEqual(gone);
  });

  test("a password user who also connected Google still needs the password", async ({ playwright, baseURL }) => {
    const u = await newUser(playwright, baseURL!, "both", false);
    await addGoogleRow(u.userId);
    await expectProblem(await del(u, { confirmEmail: u.email }), 422, "VALIDATION_FAILED");
    expect((await userRows(u.userId)).user).toBe(1);
    const res = await del(u, { confirmEmail: u.email, password: GDEL_PASSWORD });
    expect(res.status(), await res.text()).toBe(200);
    expect(await userRows(u.userId)).toEqual(gone);
  });
});
