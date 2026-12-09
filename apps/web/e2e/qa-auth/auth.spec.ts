/** (Adopted from hostile QA round 1.) Sign-up, sign-in, sessions and Better Auth's own routes. */
import { expect, test } from "@playwright/test";
import { BASE, EVIL, PW, cleanupAll, db, expectProblem, newContext, qa1Email, setCookies, signUp, track } from "./qa1";

test.afterAll(async () => {
  await cleanupAll();
});

const userRows = async (email: string) =>
  (await db()<{ n: number }[]>`select count(*)::int as n from "user" where lower(email) = ${email.toLowerCase()}`)[0].n;

test("sign-up refuses an oversized name and control characters (no user row)", async ({ playwright }) => {
  const ctx = await newContext(playwright);
  for (const name of ["N".repeat(200_000), "N".repeat(101), "bell\u0007name", "new\nline"]) {
    const email = qa1Email("badname");
    const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: PW, name } });
    expect(res.status(), `${name.slice(0, 12)}: ${(await res.text()).slice(0, 200)}`).toBe(400);
    expect((await res.json()).code).toBe("INVALID_PROFILE");
    expect(await userRows(email)).toBe(0);
  }
  // 100 characters is fine.
  const ok = await ctx.post("/api/auth/sign-up/email", { data: { email: qa1Email("okname"), password: PW, name: "N".repeat(100) } });
  expect(ok.status(), await ok.text()).toBe(200);
  await ctx.dispose();
});

test("sign-up ignores injected fields: emailVerified stays false, the id is the server's, no javascript: image", async ({ playwright }) => {
  const ctx = await newContext(playwright);
  const email = qa1Email("inject");
  const bad = await ctx.post("/api/auth/sign-up/email", {
    data: { email, password: PW, name: "x", image: "javascript:alert(1)" },
  });
  expect(bad.status(), await bad.text()).toBe(400);
  expect(await userRows(email)).toBe(0);
  const res = await ctx.post("/api/auth/sign-up/email", {
    data: { email, password: PW, name: "x", emailVerified: true, id: "attacker-chosen-id", role: "admin" },
  });
  expect(res.status(), await res.text()).toBe(200);
  const [row] = await db()<{ id: string; email_verified: boolean }[]>`select id, email_verified from "user" where email = ${email}`;
  expect(row.email_verified).toBe(false);
  expect(row.id).not.toBe("attacker-chosen-id");
  await ctx.dispose();
});

test("the same email in another letter case or with spaces is one account", async ({ playwright }) => {
  const u = await signUp(playwright, "dupe");
  const ctx = await newContext(playwright);
  for (const email of [u.email.toUpperCase(), ` ${u.email} `]) {
    const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "another-pass-1", name: "Dupe" } });
    expect(res.status(), email).toBeGreaterThanOrEqual(400);
    expect(res.status(), email).toBeLessThan(500);
  }
  expect(await userRows(u.email)).toBe(1);
  // The original password still works and the attempted one does not.
  const bad = await ctx.post("/api/auth/sign-in/email", { data: { email: u.email, password: "another-pass-1" } });
  expect(bad.status()).toBe(401);
  await ctx.dispose();
});

test("sign-in: wrong password and unknown email get the same answer", async ({ playwright }) => {
  const u = await signUp(playwright, "enum");
  const ctx = await newContext(playwright);
  const wrong = await ctx.post("/api/auth/sign-in/email", { data: { email: u.email, password: "wrong-password" } });
  const unknown = await ctx.post("/api/auth/sign-in/email", { data: { email: qa1Email("nobody"), password: "wrong-password" } });
  expect(wrong.status()).toBe(401);
  expect(unknown.status()).toBe(401);
  expect(await wrong.json()).toEqual(await unknown.json());
  expect(setCookies(wrong).filter((c) => /session_token=[^;]/.test(c))).toEqual([]);
  await ctx.dispose();
});

test("session cookies: HttpOnly, SameSite=Lax, Path=/, Secure on https only", async ({ playwright }) => {
  const ctx = await newContext(playwright);
  const email = qa1Email("cookie");
  const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: PW, name: "Cookie" } });
  expect(res.status()).toBe(200);
  const cookies = setCookies(res).filter((c) => /^(__Secure-)?better-auth\.session_(token|data)=/.test(c));
  expect(cookies.length).toBeGreaterThanOrEqual(1);
  for (const c of cookies) {
    expect(c).toMatch(/;\s*HttpOnly/i);
    expect(c).toMatch(/;\s*SameSite=Lax/i);
    expect(c).toMatch(/;\s*Path=\//i);
    if (BASE.startsWith("https:")) expect(c).toMatch(/;\s*Secure/i);
  }
  await ctx.dispose();
});

test("sign-out deletes the session row; a replayed cookie can no longer write", async ({ playwright }) => {
  const u = await signUp(playwright, "signout");
  const state = await u.ctx.storageState();
  const out = await u.ctx.post("/api/auth/sign-out", { data: {} });
  expect(out.status()).toBe(200);
  const [s] = await db()<{ n: number }[]>`select count(*)::int as n from session where user_id = ${u.userId}`;
  expect(s.n).toBe(0);
  const replay = await playwright.request.newContext({ baseURL: BASE, storageState: state, extraHTTPHeaders: { Origin: BASE } });
  await expectProblem(await replay.post("/api/v1/characters", { data: { name: "Ghost", consent: { accepted: true, version: "2026-12-v1" } } }), 401, "UNAUTHENTICATED");
  const upd = await replay.post("/api/auth/update-user", { data: { name: "Ghost" } });
  expect(upd.status()).toBe(401);
  const [c] = await db()<{ n: number }[]>`select count(*)::int as n from characters where user_id = ${u.userId}`;
  expect(c.n).toBe(0);
  await replay.dispose();
});

test("update-user cannot change the email, mark it verified, or store an oversized name or a non-https image", async ({ playwright }) => {
  const u = await signUp(playwright, "update");
  const email = await u.ctx.post("/api/auth/update-user", { data: { email: "victim@example.com" } });
  expect(email.status()).toBe(400);
  const verified = await u.ctx.post("/api/auth/update-user", { data: { emailVerified: true } });
  expect(verified.status()).toBeLessThan(500);
  for (const data of [{ name: "N".repeat(5000) }, { image: "javascript:alert(1)" }, { image: "http://plain.example/x.png" }, { name: "a\u0000b" }]) {
    const res = await u.ctx.post("/api/auth/update-user", { data });
    expect(res.status(), JSON.stringify(data).slice(0, 60)).toBe(400);
  }
  const ok = await u.ctx.post("/api/auth/update-user", { data: { name: "New Name", image: "https://example.com/a.png" } });
  expect(ok.status(), await ok.text()).toBe(200);
  const [row] = await db()<{ email: string; email_verified: boolean; name: string }[]>`
    select email, email_verified, name from "user" where id = ${u.userId}`;
  expect(row).toEqual({ email: u.email, email_verified: false, name: "New Name" });
  const change = await u.ctx.post("/api/auth/change-email", { data: { newEmail: qa1Email("newmail") } });
  expect(change.status()).toBe(400);
});

test("Better Auth's own delete-user route is not exposed; reset and verification mail are off and say nothing about the address", async ({ playwright }) => {
  const u = await signUp(playwright, "routes");
  expect((await u.ctx.post("/api/auth/delete-user", { data: {} })).status()).toBe(404);
  const [after] = await db()<{ n: number }[]>`select count(*)::int as n from "user" where id = ${u.userId}`;
  expect(after.n).toBe(1);
  const anon = await newContext(playwright);
  for (const path of ["/api/auth/request-password-reset", "/api/auth/send-verification-email"]) {
    const known = await anon.post(path, { data: { email: u.email, redirectTo: "/sign-in" } });
    const unknown = await anon.post(path, { data: { email: qa1Email("nobody"), redirectTo: "/sign-in" } });
    expect(known.status(), path).toBe(unknown.status());
    expect(await known.json(), path).toEqual(await unknown.json());
  }
  await anon.dispose();
});

test("Better Auth refuses foreign origins and off-site callback URLs", async ({ playwright }) => {
  const u = await signUp(playwright, "authorigin");
  const evil = await u.ctx.post("/api/auth/update-user", { data: { name: "csrf" }, headers: { Origin: EVIL } });
  expect(evil.status()).toBe(403);
  const anon = await newContext(playwright);
  const email = qa1Email("redirect");
  track(email);
  const res = await anon.post("/api/auth/sign-up/email", { data: { email, password: PW, name: "R", callbackURL: `${EVIL}/x` } });
  expect(res.status()).toBe(403);
  const signin = await anon.post("/api/auth/sign-in/email", { data: { email: u.email, password: PW, callbackURL: `${EVIL}/x` } });
  expect(signin.status()).toBe(403);
  const [row] = await db()<{ name: string }[]>`select name from "user" where id = ${u.userId}`;
  expect(row.name).toBe("QA1 Tester");
  await anon.dispose();
});

test("get-session for a signed-out client is null and sets no session", async ({ playwright }) => {
  const anon = await newContext(playwright);
  const res = await anon.get("/api/auth/get-session");
  expect(res.status()).toBe(200);
  expect(await res.json()).toBeNull();
  await anon.dispose();
});
