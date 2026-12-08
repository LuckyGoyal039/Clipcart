/**
 * Google OFF, security (adopted from the track G hostile round).
 * Open redirects through /oauth-error, the callback and the sign-in page; CSRF on link endpoints;
 * ?error= rendering; Google endpoints inert when keys are unset (plan R4, R7, §3 pages, 5b).
 */
import http from "node:http";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { BASE } from "./off-support";
const GENERIC = "Google sign-in failed. Try again, or use email and password.";
const created: string[] = [];

const loc = (res: { headers(): Record<string, string> }) => new URL(res.headers().location ?? "", BASE);

/** Raw HTTP so Host / X-Forwarded-* can be forged (fetch forbids Host). */
function rawGet(path: string, headers: Record<string, string>): Promise<{ status: number; location: string; setCookie: string[] }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: new URL(BASE).hostname, port: Number(new URL(BASE).port || 80), path, method: "GET", headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, location: String(res.headers.location ?? ""), setCookie: (res.headers["set-cookie"] as string[]) ?? [] });
    });
    req.on("error", reject);
    req.end();
  });
}

async function signedInContext(playwright: { request: { newContext(o: object): Promise<APIRequestContext> } }) {
  const email = testEmail("goff-sec-");
  created.push(email);
  const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
  // Better Auth rate-limits sign-up (a few per 10 s per IP): wait and retry on 429 (test infra, not product).
  let res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password-h1-123", name: "H1" } });
  for (let i = 0; i < 6 && res.status() === 429; i++) {
    await new Promise((r) => setTimeout(r, 3_000));
    res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password-h1-123", name: "H1" } });
  }
  expect(res.status()).toBe(200);
  return { ctx, email };
}

test.afterAll(async () => {
  if (!created.length) return;
  const n = await deleteTestUsers(created);
  console.log(`[h1] cleanup: ${n}/${created.length} test users deleted`);
});

test.describe("P1 /oauth-error never redirects off-site (R7, auth-google.spec '/oauth-error drops anything that is not a plain code')", () => {
  const hostile = [
    "//evil.example",
    "https://evil.example/x",
    "javascript:alert(1)",
    "%2F%2Fevil.example",
    "\\\\evil.example",
    "/\\evil.example",
    "a\r\nLocation: https://evil.example",
    "x".repeat(65),
    "<script>alert(1)</script>",
  ];
  for (const value of hostile) {
    test(`P1 error=${JSON.stringify(value).slice(0, 40)} -> same-origin /sign-in?error=unknown`, async ({ request }) => {
      const res = await request.get(`/oauth-error?error=${encodeURIComponent(value)}`, { maxRedirects: 0 });
      expect(res.status()).toBe(303);
      const u = loc(res);
      expect(u.origin).toBe(BASE);
      expect(u.pathname + u.search).toBe("/sign-in?error=unknown");
      expect(res.headers()["set-cookie"] ?? "").toBe("");
    });
  }

  test("P1 redirect-ish extra params (callbackURL, next, redirectTo, returnTo) are dropped", async ({ request }) => {
    const res = await request.get(
      "/oauth-error?error=state_mismatch&callbackURL=https%3A%2F%2Fevil.example&next=%2F%2Fevil.example&redirectTo=https%3A%2F%2Fevil.example&returnTo=%2F%2Fevil.example",
      { maxRedirects: 0 },
    );
    expect(res.status()).toBe(303);
    const u = loc(res);
    expect(u.origin).toBe(BASE);
    expect(u.pathname + u.search).toBe("/sign-in?error=state_mismatch");
  });

  test("P1 forged Host / X-Forwarded-Host never moves the redirect to another host", async () => {
    const variants: Record<string, string>[] = [
      { Host: "evil.example" },
      { "X-Forwarded-Host": "evil.example" },
      { Host: "evil.example", "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https" },
    ];
    for (const headers of variants) {
      const r = await rawGet("/oauth-error?error=state_mismatch", headers);
      expect(r.status).toBe(303);
      expect(new URL(r.location, BASE).host, JSON.stringify(headers)).toBe(new URL(BASE).host);
    }
  });

  test("P1 duplicate error params: the forwarded value is still sanitised", async ({ request }) => {
    const res = await request.get("/oauth-error?error=%2F%2Fevil.example&error=state_mismatch", { maxRedirects: 0 });
    const u = loc(res);
    expect(u.origin).toBe(BASE);
    expect(["unknown", "state_mismatch"]).toContain(u.searchParams.get("error"));
  });

  test("P1 signed-in with Google off: /oauth-error goes to on-site /create even with hostile input", async ({ playwright }) => {
    const { ctx } = await signedInContext(playwright);
    try {
      const res = await ctx.get("/oauth-error?error=%2F%2Fevil.example&callbackURL=https://evil.example", { maxRedirects: 0 });
      expect(res.status()).toBe(303);
      const u = loc(res);
      expect(u.origin).toBe(BASE);
      expect(u.pathname + u.search).toBe("/create");
    } finally {
      await ctx.dispose();
    }
  });
});

test.describe("P2 the Google callback on the live server (5b: never a 500, never off-site, no session)", () => {
  const queries = [
    "",
    "?code=x&state=forged",
    "?error=https%3A%2F%2Fevil.example",
    "?error=access_denied&error_description=%3Cscript%3E",
    "?state=" + "a".repeat(4000) + "&code=x",
    "?code=x&state=%2F%2Fevil.example",
  ];
  for (const q of queries) {
    test(`P2 GET callback${q.slice(0, 40)} -> 302 to on-site /oauth-error with a state_* code`, async ({ request }) => {
      const res = await request.get(`/api/auth/callback/google${q}`, { maxRedirects: 0 });
      expect(res.status()).toBe(302);
      const u = loc(res);
      expect(u.origin).toBe(BASE);
      expect(u.pathname).toBe("/oauth-error");
      expect(u.searchParams.get("error") ?? "").toMatch(/^state_(not_found|mismatch|invalid)$/);
      expect(res.headers()["set-cookie"] ?? "").not.toContain("session_token=");
    });
  }

  test("P2 POST callback from an evil origin stays on-site", async ({ request }) => {
    const res = await request.post("/api/auth/callback/google", {
      headers: { Origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" },
      data: "state=abc&code=x&error=https%3A%2F%2Fevil.example",
      maxRedirects: 0,
    });
    expect(res.status()).toBeLessThan(400);
    expect(loc(res).origin).toBe(BASE);
  });

  test("P2 Better Auth's own /api/auth/error forwards to /oauth-error and never reflects markup", async ({ request }) => {
    const res = await request.get("/api/auth/error?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E", { maxRedirects: 0 });
    expect(res.status()).toBeLessThan(400);
    if (res.status() >= 300) expect(loc(res).origin).toBe(BASE);
    else expect(await res.text()).not.toContain("<script>alert(1)");
  });
});

test.describe("P3 inert when keys are unset (R4: providers {}, every Google endpoint 404, /connect-google 404)", () => {
  test("P3 sign-in/social is 404 even with a hostile callbackURL, never 500", async ({ request }) => {
    for (const callbackURL of ["/create", "https://evil.example", "//evil.example"]) {
      const res = await request.post("/api/auth/sign-in/social", { data: { provider: "google", callbackURL, errorCallbackURL: "/sign-in" } });
      expect([403, 404], callbackURL).toContain(res.status());
      expect(JSON.stringify(await res.json().catch(() => ({})))).not.toContain("accounts.google.com");
    }
  });

  test("P3 signed in: link-social is 404 (no provider) and 403 for an evil Origin (CSRF)", async ({ playwright }) => {
    const { ctx } = await signedInContext(playwright);
    try {
      const ok = await ctx.post("/api/auth/link-social", { data: { provider: "google", callbackURL: "/connect-google" } });
      expect(ok.status()).toBe(404);
      const evil = await ctx.post("/api/auth/link-social", { headers: { Origin: "https://evil.example" }, data: { provider: "google", callbackURL: "/connect-google" } });
      expect(evil.status()).toBe(403);
      const noOrigin = await ctx.post("/api/auth/link-social", { headers: { Origin: "null" }, data: { provider: "google", callbackURL: "/connect-google" } });
      expect(noOrigin.status()).toBe(403);
    } finally {
      await ctx.dispose();
    }
  });

  test("P3 signed in: /connect-google is 404 and does not reflect ?error", async ({ playwright }) => {
    const { ctx } = await signedInContext(playwright);
    try {
      const res = await ctx.get("/connect-google?error=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E", { maxRedirects: 0 });
      expect(res.status()).toBe(404);
      const html = await res.text();
      expect(html).not.toContain("<img src=x onerror");
      expect(html).not.toContain('data-testid="connect-google"');
    } finally {
      await ctx.dispose();
    }
  });

  test("P3 signed out: /connect-google never renders; it redirects on-site to /sign-in (or 404s)", async ({ request }) => {
    const res = await request.get("/connect-google?callbackURL=https://evil.example", { maxRedirects: 0 });
    if (res.status() === 404) return;
    expect([302, 303, 307, 308]).toContain(res.status());
    expect(loc(res).origin).toBe(BASE);
    expect(loc(res).pathname).toBe("/sign-in");
  });

  test("P3 no Google client id/secret shapes or redirect URI are rendered in the auth pages", async ({ request }) => {
    for (const p of ["/sign-in", "/sign-up", "/sign-in?error=account_not_linked"]) {
      const html = await (await request.get(p)).text();
      expect(html).not.toContain("GOCSPX");
      expect(html).not.toContain("apps.googleusercontent.com");
      expect(html).not.toContain('data-testid="auth-google"');
    }
  });
});

test.describe("P4 ?error= on the sign-in/sign-up pages (C4, 5b, §3 'never reads error_description')", () => {
  test("P4 an XSS payload in ?error shows the generic text and never executes", async ({ page }) => {
    let dialog = false;
    page.on("dialog", (d) => {
      dialog = true;
      void d.dismiss();
    });
    await page.goto("/sign-in?error=%3Cimg%20src%3Dx%20onerror%3D%22window.__pwned%3D1%3Balert(1)%22%3E");
    await expect(page.getByTestId("auth-error")).toHaveText(GENERIC);
    expect(await page.locator("img[src='x']").count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    expect(dialog).toBe(false);
  });

  test("P4 error_description is never shown, even with a known code", async ({ page }) => {
    await page.goto("/sign-in?error=access_denied&error_description=PWNED-H1-Call-support-at-evil.example");
    await expect(page.getByTestId("auth-error")).toHaveText("Google sign-in was cancelled.");
    await expect(page.locator("body")).not.toContainText("PWNED-H1");
  });

  test("P4 prototype-key codes (__proto__, constructor) show the generic text on sign-up", async ({ page }) => {
    for (const code of ["__proto__", "constructor", "toString"]) {
      await page.goto(`/sign-up?error=${code}`);
      await expect(page.getByTestId("auth-error")).toHaveText(GENERIC);
    }
  });

  test("P4 a repeated ?error (array) shows no error at all", async ({ page }) => {
    await page.goto("/sign-in?error=account_not_linked&error=%3Cscript%3E");
    await expect(page.getByTestId("auth-submit")).toBeVisible();
    await expect(page.getByTestId("auth-error")).toHaveCount(0);
  });

  test("P4 a javascript: / absolute URL in ?error is shown as generic text, not a link", async ({ page }) => {
    await page.goto("/sign-in?error=javascript%3Aalert(1)");
    await expect(page.getByTestId("auth-error")).toHaveText(GENERIC);
    expect(await page.locator("a[href^='javascript:']").count()).toBe(0);
    await page.goto("/sign-in?error=https%3A%2F%2Fevil.example");
    await expect(page.getByTestId("auth-error")).toHaveText(GENERIC);
    expect(await page.locator("a[href*='evil.example']").count()).toBe(0);
  });

  test("P4 password sign-in from /sign-in?error=account_not_linked with hostile redirect params lands on on-site /create", async ({ page, playwright }) => {
    const { ctx, email } = await signedInContext(playwright);
    await ctx.dispose();
    await page.goto("/sign-in?error=account_not_linked&callbackURL=https%3A%2F%2Fevil.example&redirectTo=%2F%2Fevil.example&next=%2F%2Fevil.example");
    await expect(page.getByTestId("auth-error")).toContainText("This email already has a ClipCart password");
    // Google is off: no link-after-sign-in hint and the plain button text.
    await expect(page.getByTestId("link-after-sign-in")).toHaveCount(0);
    await page.getByTestId("auth-email").fill(email);
    await page.getByTestId("auth-password").fill("password-h1-123");
    await page.getByTestId("auth-submit").click();
    await page.waitForURL((u) => u.pathname === "/create", { timeout: 20_000 });
    expect(new URL(page.url()).origin).toBe(BASE);
  });
});
