/** (Adopted from the hostile round.)
 * DELETE /api/v1/account: every refused request deletes nothing (FINAL-PLAN §2.1 steps 1-2, openapi
 * /api/v1/account: 401/403/422 "Nothing was deleted"). One shared victim user A (with data) and a bystander B.
 */
import { expect, test } from "@playwright/test";
import {
  BASE,
  PW,
  cleanupAll,
  db,
  delAccount,
  expectProblem,
  seedSmall,
  setCookies,
  signUp,
  snapshot,
  type Seed,
  type Snap,
  type U,
} from "../support/h2";

let A: U;
let B: U;
let seedA: Seed;
let snapA: Snap;
let snapB: Snap;

test.beforeAll(async ({ playwright }) => {
  test.setTimeout(240_000);
  A = await signUp(playwright, "ga");
  B = await signUp(playwright, "gb");
  seedA = await seedSmall(A);
  snapA = await snapshot(A, seedA);
  snapB = await snapshot(B);
  expect(snapA).toMatchObject({ user: 1, chars: 1, gens: 2, jobs: 2, objects: 3 });
});

test.afterAll(async () => {
  await A?.ctx.dispose().catch(() => {});
  await B?.ctx.dispose().catch(() => {});
  await cleanupAll();
});

async function intact() {
  expect(await snapshot(A, seedA)).toEqual(snapA);
  expect(await snapshot(B)).toEqual(snapB);
}

const ok = () => ({ confirmEmail: A.email, password: PW });

test.describe("authentication guards", () => {
  test("no cookie at all -> 401 UNAUTHENTICATED", async ({ playwright }) => {
    const anon = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
    await expectProblem(await delAccount(anon, ok()), 401, "UNAUTHENTICATED");
    await anon.dispose();
    await intact();
  });

  test("no cookie and a junk body -> still 401 (auth is checked before the body)", async ({ playwright }) => {
    const anon = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
    await expectProblem(await delAccount(anon, { nope: 1 }), 401, "UNAUTHENTICATED");
    await anon.dispose();
    await intact();
  });

  test("forged random session_token cookie -> 401", async ({ playwright }) => {
    const ctx = await playwright.request.newContext({
      baseURL: BASE,
      extraHTTPHeaders: { Origin: BASE, Cookie: "better-auth.session_token=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.Zm9yZ2VkLXNpZ25hdHVyZQ%3D%3D" },
    });
    await expectProblem(await delAccount(ctx, ok()), 401, "UNAUTHENTICATED");
    await ctx.dispose();
    await intact();
  });

  test("real session token with a tampered signature -> 401", async ({ playwright }) => {
    const st = await A.ctx.storageState();
    const tok = st.cookies.find((c) => c.name.endsWith("session_token"))!;
    expect(tok).toBeTruthy();
    const raw = decodeURIComponent(tok.value);
    const [id] = raw.split(".");
    const forged = encodeURIComponent(`${id}.${Buffer.from("x".repeat(32)).toString("base64")}`);
    const ctx = await playwright.request.newContext({
      baseURL: BASE,
      extraHTTPHeaders: { Origin: BASE, Cookie: `${tok.name}=${forged}` },
    });
    await expectProblem(await delAccount(ctx, ok()), 401, "UNAUTHENTICATED");
    await ctx.dispose();
    await intact();
  });

  test("only the signed session_data cookie (cookie cache), no session token -> 401 on the write", async ({ playwright }) => {
    // FINAL-PLAN §2.1 "Cookie cache": non-GET requests skip the cookie cache.
    const ctx0 = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
    const si = await ctx0.post("/api/auth/sign-in/email", { data: { email: A.email, password: PW } });
    expect(si.status()).toBe(200);
    await ctx0.get("/api/v1/me");
    const st = await ctx0.storageState();
    const data = st.cookies.find((c) => c.name.endsWith("session_data"));
    test.skip(!data, "server did not issue a session_data cookie");
    const ctx = await playwright.request.newContext({
      baseURL: BASE,
      extraHTTPHeaders: { Origin: BASE, Cookie: `${data!.name}=${data!.value}` },
    });
    await expectProblem(await delAccount(ctx, ok()), 401, "UNAUTHENTICATED");
    await ctx.dispose();
    // sign that extra session out again so the snapshot's session count holds
    await ctx0.post("/api/auth/sign-out", { data: {} });
    await ctx0.dispose();
    await intact();
  });

  test("B's session with A's email and A's password -> 422 CONFIRMATION_MISMATCH, nobody deleted", async () => {
    await expectProblem(await delAccount(B.ctx, ok()), 422, "CONFIRMATION_MISMATCH");
    await intact();
  });

  test("B's session with B's own email but a wrong password -> 403, B kept", async () => {
    await expectProblem(await delAccount(B.ctx, { confirmEmail: B.email, password: "not-bs-password" }), 403, "INVALID_PASSWORD");
    await intact();
  });
});

test.describe("confirmation email", () => {
  test("a different email -> 422 CONFIRMATION_MISMATCH", async () => {
    await expectProblem(await delAccount(A.ctx, { confirmEmail: B.email, password: PW }), 422, "CONFIRMATION_MISMATCH");
    await intact();
  });

  test("email with a space inside -> 422 CONFIRMATION_MISMATCH", async () => {
    const e = A.email.replace("@", " @");
    await expectProblem(await delAccount(A.ctx, { confirmEmail: e, password: PW }), 422, "CONFIRMATION_MISMATCH");
    await intact();
  });

  test("email with a zero-width space -> 422 CONFIRMATION_MISMATCH", async () => {
    const e = A.email.replace("@", "​@");
    await expectProblem(await delAccount(A.ctx, { confirmEmail: e, password: PW }), 422, "CONFIRMATION_MISMATCH");
    await intact();
  });

  test("a prefix of the email -> 422 CONFIRMATION_MISMATCH", async () => {
    await expectProblem(await delAccount(A.ctx, { confirmEmail: A.email.slice(0, -1), password: PW }), 422, "CONFIRMATION_MISMATCH");
    await intact();
  });

  test("wrong email AND wrong password -> 422 (email checked first), nothing deleted", async () => {
    await expectProblem(await delAccount(A.ctx, { confirmEmail: "x@y.z", password: "bad-password" }), 422, "CONFIRMATION_MISMATCH");
    await intact();
  });
});

test.describe("re-auth (password)", () => {
  test("wrong password -> 403 INVALID_PASSWORD after about 1 s", async () => {
    const t0 = Date.now();
    await expectProblem(await delAccount(A.ctx, { confirmEmail: A.email, password: "wrong-password" }), 403, "INVALID_PASSWORD");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(950);
    await intact();
  });

  test("right password plus a trailing space -> 403 (password is not trimmed)", async () => {
    await expectProblem(await delAccount(A.ctx, { confirmEmail: A.email, password: `${PW} ` }), 403, "INVALID_PASSWORD");
    await intact();
  });

  test("right password in upper case -> 403", async () => {
    await expectProblem(await delAccount(A.ctx, { confirmEmail: A.email, password: PW.toUpperCase() }), 403, "INVALID_PASSWORD");
    await intact();
  });

  test("password of exactly 128 chars (wrong) -> 403, not a validation error", async () => {
    await expectProblem(await delAccount(A.ctx, { confirmEmail: A.email, password: "p".repeat(128) }), 403, "INVALID_PASSWORD");
    await intact();
  });

  test("5 parallel wrong-password attempts -> all 403, nothing deleted", async () => {
    const rs = await Promise.all(
      Array.from({ length: 5 }, (_, i) => delAccount(A.ctx, { confirmEmail: A.email, password: `wrong-${i}-password` })),
    );
    for (const r of rs) await expectProblem(r, 403, "INVALID_PASSWORD");
    await intact();
  });
});

test.describe("body validation (zod strict: {confirmEmail, password(1..128)})", () => {
  const cases: [string, unknown][] = [
    ["missing password", { confirmEmail: "E" }],
    ["missing confirmEmail", { password: PW }],
    ["empty password", { confirmEmail: "E", password: "" }],
    ["password of 129 chars", { confirmEmail: "E", password: "p".repeat(129) }],
    ["an extra field", { confirmEmail: "E", password: PW, force: true }],
    ["confirmEmail as a number", { confirmEmail: 42, password: PW }],
    ["password as an array", { confirmEmail: "E", password: [PW] }],
    ["confirmEmail longer than 320", { confirmEmail: `${"a".repeat(321)}`, password: PW }],
    ["a JSON array body", ["E", PW]],
    ["a JSON string body", "hello"],
  ];
  for (const [name, body] of cases) {
    test(`${name} -> 422 VALIDATION_FAILED`, async () => {
      const fill = (v: unknown): unknown =>
        Array.isArray(v) ? v.map(fill) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x === "E" ? A.email : x])) : v === "E" ? A.email : v;
      await expectProblem(await delAccount(A.ctx, fill(body)), 422, "VALIDATION_FAILED");
      await intact();
    });
  }

  test("malformed JSON -> 422 VALIDATION_FAILED", async () => {
    const r = await A.ctx.fetch("/api/v1/account", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      data: `{"confirmEmail":"${A.email}","password":"${PW}"`,
    });
    await expectProblem(r, 422, "VALIDATION_FAILED");
    await intact();
  });

  test("JSON null body -> 422 VALIDATION_FAILED", async () => {
    const r = await A.ctx.fetch("/api/v1/account", { method: "DELETE", headers: { "Content-Type": "application/json" }, data: "null" });
    await expectProblem(r, 422, "VALIDATION_FAILED");
    await intact();
  });

  test("no body at all -> 422 VALIDATION_FAILED", async () => {
    const r = await A.ctx.fetch("/api/v1/account", { method: "DELETE" });
    await expectProblem(r, 422, "VALIDATION_FAILED");
    await intact();
  });

  test("huge (1 MB) password -> 422, server stays up", async () => {
    await expectProblem(await delAccount(A.ctx, { confirmEmail: A.email, password: "p".repeat(1_000_000) }), 422, "VALIDATION_FAILED");
    const me = await A.ctx.get("/api/v1/me");
    expect(me.status()).toBe(200);
    await intact();
  });
});

test.describe("methods and CSRF", () => {
  for (const method of ["GET", "POST", "PUT", "PATCH"]) {
    test(`${method} /api/v1/account with the right body is refused (405), nothing deleted`, async () => {
      const r = await A.ctx.fetch("/api/v1/account", {
        method,
        ...(method === "GET" ? {} : { data: { confirmEmail: A.email, password: PW } }),
      });
      expect(r.status(), await r.text()).toBe(405);
      await intact();
    });
  }

  test("POST with X-HTTP-Method-Override: DELETE does not delete", async () => {
    const r = await A.ctx.fetch("/api/v1/account", {
      method: "POST",
      headers: { "X-HTTP-Method-Override": "DELETE", "X-Method-Override": "DELETE" },
      data: { confirmEmail: A.email, password: PW },
    });
    expect(r.status()).not.toBe(200);
    await intact();
  });

  test("CORS preflight from an evil origin is not granted", async ({ playwright }) => {
    const ctx = await playwright.request.newContext({ baseURL: BASE });
    const r = await ctx.fetch("/api/v1/account", {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "DELETE",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    const h = r.headers();
    expect(h["access-control-allow-origin"] ?? "").not.toBe("https://evil.example");
    expect(h["access-control-allow-origin"] ?? "").not.toBe("*");
    expect(h["access-control-allow-credentials"] ?? "").not.toBe("true");
    await ctx.dispose();
    await intact();
  });

  // QA round 1: a cookie-bearing write from another origin is refused before the body or the password is looked at.
  test("evil-origin DELETE with the victim's cookie -> 403 INVALID_ORIGIN before any check, no CORS grant", async ({ playwright }) => {
    const st = await A.ctx.storageState();
    const evil = await playwright.request.newContext({ baseURL: BASE, storageState: st, extraHTTPHeaders: { Origin: "https://evil.example" } });
    const r = await delAccount(evil, { confirmEmail: A.email });
    await expectProblem(r, 403, "INVALID_ORIGIN");
    expect(r.headers()["access-control-allow-origin"] ?? "").not.toBe("https://evil.example");
    const r2 = await delAccount(evil, { confirmEmail: A.email, password: PW });
    await expectProblem(r2, 403, "INVALID_ORIGIN");
    await evil.dispose();
    await intact();
  });

  test("session cookie is HttpOnly and SameSite=Lax (browsers never send it on a cross-site DELETE)", async ({ playwright }) => {
    const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
    const si = await ctx.post("/api/auth/sign-in/email", { data: { email: A.email, password: PW } });
    expect(si.status()).toBe(200);
    const tok = setCookies(si).find((c) => /session_token=/.test(c))!;
    expect(tok).toBeTruthy();
    expect(tok).toMatch(/HttpOnly/i);
    expect(tok).toMatch(/SameSite=Lax/i);
    await ctx.post("/api/auth/sign-out", { data: {} });
    await ctx.dispose();
    await intact();
  });

  test("error responses are problem+json with Cache-Control no-store", async () => {
    const r = await delAccount(A.ctx, { confirmEmail: B.email, password: PW });
    await expectProblem(r, 422, "CONFIRMATION_MISMATCH");
    expect(r.headers()["cache-control"]).toContain("no-store");
    await intact();
  });
});

test("an account with no credential (password) row -> 403 INVALID_PASSWORD, nothing deleted", async ({ playwright }) => {
  // FINAL-PLAN §2.1 step 2: "A wrong password, or no credential row: wait 1 s, then return 403".
  const C = await signUp(playwright, "nocred");
  const s = await seedSmall(C);
  await db()`delete from account where user_id = ${C.userId} and provider_id = 'credential'`;
  const before = await snapshot(C, s);
  const t0 = Date.now();
  await expectProblem(await delAccount(C.ctx, { confirmEmail: C.email, password: PW }), 403, "INVALID_PASSWORD");
  expect(Date.now() - t0).toBeGreaterThanOrEqual(950);
  expect(await snapshot(C, s)).toEqual(before);
  await C.ctx.dispose();
  await intact();
});
