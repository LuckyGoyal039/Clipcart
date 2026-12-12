/**
 * Google OFF: the inert-when-off contract over HTTP (adopted from the track G hostile round).
 *
 * References:
 *  - FINAL-PLAN §4 R4 "Not inert when unset: Providers {}; server decides the button; /connect-google 404".
 *  - FINAL-PLAN §5a L10 "Google off -> sign-in/social returns 404".
 *  - FINAL-PLAN §5b "Callback with no params -> 302 ... state_not_found, never a 500. Forged state -> state_...",
 *    "Social sign-in: 404 when off", "?error=... shows the mapped text / generic text, no script",
 *    "When off, there is no auth-google on either page".
 *  - FINAL-PLAN §3 "/connect-google: notFound() when Google is off"; "oauth-errors.ts ... never reads error_description".
 *  - docs/02-system-design.md §10 (this branch): "Both empty = no Google button, Google endpoints answer 404."
 *  - src/server/env.ts doc comment: "With neither, the app has no Google button and every Google endpoint answers 404."
 *  - src/app/oauth-error/route.ts: signed-in -> /create when Google is off, signed-out -> /sign-in?error=<plain code>.
 *  - docs/api/openapi.yaml: get-session (null when signed out), sign-out 200, /api/v1/* 401 Unauthorized problem.
 */
import { expect, test } from "@playwright/test";
import { RUN_ID } from "../support/run-id";
import { addReferencePhoto } from "../support/seed";
import {
  BASE,
  GENERIC,
  NOT_LINKED_TEXT,
  PASSWORD,
  accountsOf,
  cleanupH2,
  db,
  googleRowCountForH2,
  h2Email,
  newContext,
  pathOf,
  setCookie,
  signUp,
  track,
  withRetry,
  type H2User,
} from "./off-support";

test.afterAll(cleanupH2);

// ------------------------------------------------------------------------------------------------ precondition

test("precondition: this server really has Google OFF (no button on /sign-in) and is healthy", async ({ request }) => {
  expect((await request.get("/api/health")).status()).toBe(200);
  const html = await (await request.get("/sign-in")).text();
  expect(html).not.toContain('data-testid="auth-google"');
});

// ------------------------------------------------------------------------------------------------ sign-in/social

test.describe("POST /api/auth/sign-in/social with Google off (L10, 5b, R4)", () => {
  test("provider google -> 404, no Google URL, no redirect flag", async ({ request }) => {
    const res = await withRetry(() => request.post("/api/auth/sign-in/social", {
      data: { provider: "google", callbackURL: "/create", errorCallbackURL: "/sign-in" },
    }), "sign-in/social");
    expect(res.status()).toBe(404);
    const text = await res.text();
    expect(text).not.toContain("accounts.google.com");
    expect(text).not.toContain('"redirect":true');
  });

  test("no OAuth state cookie or session cookie is set by the refused request", async ({ request }) => {
    const res = await withRetry(() => request.post("/api/auth/sign-in/social", { data: { provider: "google", callbackURL: "/create" } }), "sign-in/social");
    expect(res.status()).toBe(404);
    const cookies = setCookie(res);
    expect(cookies).not.toMatch(/state/i);
    expect(cookies).not.toContain("session_token");
  });

  test("no verification (state) row is written for a refused social sign-in", async ({ request }) => {
    const before = new Date(Date.now() - 1000);
    const res = await withRetry(() => request.post("/api/auth/sign-in/social", {
      data: { provider: "google", callbackURL: "/create?h2marker=social-state" },
    }), "sign-in/social");
    expect(res.status()).toBe(404);
    const rows = await db()`select id from verification where created_at >= ${before} and value like ${"%h2marker=social-state%"}`;
    expect(rows.length).toBe(0);
  });

  test("the id-token path is refused too (404), even with a token-shaped body", async ({ request }) => {
    const res = await withRetry(() => request.post("/api/auth/sign-in/social", {
      data: { provider: "google", idToken: { token: "eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.", accessToken: "x" } },
    }), "sign-in/social");
    expect(res.status()).toBe(404);
    expect(setCookie(res)).not.toContain("session_token");
  });

  test("case and whitespace variants of the provider never start Google", async ({ request }) => {
    for (const provider of ["Google", "GOOGLE", " google", "google "]) {
      const res = await withRetry(() => request.post("/api/auth/sign-in/social", { data: { provider, callbackURL: "/create" } }), "sign-in/social");
      expect(res.status(), provider).not.toBe(200);
      expect(res.status(), provider).toBeLessThan(500);
      expect(await res.text(), provider).not.toContain("accounts.google.com");
    }
  });

  test("an absolute evil callbackURL is still never a 200 with a Google URL", async ({ request }) => {
    const res = await withRetry(() => request.post("/api/auth/sign-in/social", {
      data: { provider: "google", callbackURL: "https://evil.example/steal", errorCallbackURL: "https://evil.example/" },
    }), "sign-in/social");
    expect([403, 404]).toContain(res.status());
    expect(await res.text()).not.toContain("accounts.google.com");
  });

  test("GET on the social endpoint is not a way in (no 200, no 500)", async ({ request }) => {
    const res = await request.get("/api/auth/sign-in/social?provider=google", { maxRedirects: 0 });
    expect(res.status()).not.toBe(200);
    expect(res.status()).toBeLessThan(500);
  });

  test("a signed-in password user also gets 404 from social sign-in", async ({ playwright }) => {
    const u = await signUp(playwright, "social-signed-in");
    const res = await withRetry(() => u.ctx.post("/api/auth/sign-in/social", { data: { provider: "google", callbackURL: "/create" } }), "sign-in/social");
    expect(res.status()).toBe(404);
    expect(await accountsOf(u.userId)).toEqual([{ provider_id: "credential", account_id: u.userId }]);
  });
});

// ------------------------------------------------------------------------------------------------ callback

test.describe("GET /api/auth/callback/google with Google off (5b: never a 500, no session)", () => {
  test("no params -> 302 to the error route with state_not_found; no session cookie", async ({ request }) => {
    const res = await request.get("/api/auth/callback/google", { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(pathOf(res.headers().location)).toBe("/oauth-error?error=state_not_found");
    expect(setCookie(res)).not.toContain("session_token");
  });

  test("forged code+state -> a state_* code, no session cookie", async ({ request }) => {
    const res = await request.get("/api/auth/callback/google?code=abc&state=h2-forged", { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(pathOf(res.headers().location)).toMatch(/^\/oauth-error\?error=state_(mismatch|invalid|not_found)$/);
    expect(setCookie(res)).not.toContain("session_token");
  });

  test("Google's ?error=access_denied without state never 500s and never signs in", async ({ request }) => {
    const res = await request.get("/api/auth/callback/google?error=access_denied&error_description=%3Cb%3Ex%3C/b%3E", { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    const loc = res.headers().location ?? "";
    expect(new URL(loc, BASE).origin).toBe(BASE);
    expect(loc).not.toContain("error_description");
    expect(loc).not.toContain("%3Cb%3E");
    expect(setCookie(res)).not.toContain("session_token");
  });

  test("POST form_post callback is bounced to GET and never 500s", async ({ request }) => {
    const res = await request.post("/api/auth/callback/google", { form: { code: "abc", state: "h2-forged" }, maxRedirects: 0 });
    expect(res.status()).toBeLessThan(500);
    expect(setCookie(res)).not.toContain("session_token");
    const loc = res.headers().location;
    if (loc) expect(new URL(loc, BASE).origin).toBe(BASE);
  });

  test("garbage / huge state values never 500 and stay on this origin", async ({ request }) => {
    for (const state of ["x".repeat(4000), "%00%0d%0a", "../../etc/passwd", "{}", "' or 1=1 --"]) {
      const res = await request.get(`/api/auth/callback/google?code=c&state=${encodeURIComponent(state)}`, { maxRedirects: 0 });
      expect(res.status(), state.slice(0, 20)).toBe(302);
      expect(new URL(res.headers().location!, BASE).origin).toBe(BASE);
      expect(setCookie(res)).not.toContain("session_token");
    }
  });

  test("following the whole callback chain signed out ends on /sign-in (200), not an error page", async ({ request }) => {
    const res = await request.get("/api/auth/callback/google?code=abc&state=h2-forged");
    expect(res.status()).toBe(200);
    expect(new URL(res.url()).pathname).toBe("/sign-in");
    const html = await res.text();
    expect(html).toContain('data-testid="auth-submit"');
    expect(html).not.toContain('data-testid="auth-google"');
  });

  test("a signed-in user hitting the callback keeps their session and gains no Google account", async ({ playwright }) => {
    const u = await signUp(playwright, "cb-signed-in");
    const res = await u.ctx.get("/api/auth/callback/google?code=abc&state=h2-forged", { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    const s = await (await u.ctx.get("/api/auth/get-session")).json();
    expect(s?.user?.email).toBe(u.email);
    expect((await accountsOf(u.userId)).map((a) => a.provider_id)).toEqual(["credential"]);
  });

  test("H2-F1 design doc §10 / env.ts: with neither key, the Google callback only redirects to the error page", async ({ request }) => {
    // docs/02-system-design.md: "sign-in/social and link-social answer 404 and the callback only redirects to an error page."
    const res = await request.get("/api/auth/callback/google?code=abc&state=xyz", { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(pathOf(res.headers().location)).toMatch(/^\/oauth-error\?error=state_[a-z_]+$/);
    expect(setCookie(res)).not.toMatch(/session_token=[^;]+/);
  });
});

// ------------------------------------------------------------------------------------------------ link-social

test.describe("POST /api/auth/link-social with Google off", () => {
  test("signed out -> 401 (needs a session)", async ({ request }) => {
    const res = await withRetry(() => request.post("/api/auth/link-social", { data: { provider: "google", callbackURL: "/connect-google" } }), "link-social");
    expect(res.status()).toBe(401);
  });

  let u: H2User;
  test.beforeAll(async ({ playwright }) => {
    u = await signUp(playwright, "link");
  });

  test("signed in -> 404 provider not found, no Google URL", async () => {
    const res = await withRetry(() => u.ctx.post("/api/auth/link-social", {
      data: { provider: "google", callbackURL: "/connect-google", errorCallbackURL: "/connect-google", loginHint: u.email },
    }), "link-social");
    expect(res.status()).toBe(404);
    expect(await res.text()).not.toContain("accounts.google.com");
  });

  test("signed in with an idToken body -> not 200, and no google account row appears", async () => {
    const res = await withRetry(() => u.ctx.post("/api/auth/link-social", {
      data: { provider: "google", idToken: { token: "eyJhbGciOiJub25lIn0.eyJzdWIiOiI5In0.", accessToken: "a" } },
    }), "link-social");
    expect(res.status()).not.toBe(200);
    expect(res.status()).toBeLessThan(500);
    expect((await accountsOf(u.userId)).map((a) => a.provider_id)).toEqual(["credential"]);
  });

  test("list-accounts shows only the credential account", async () => {
    const res = await u.ctx.get("/api/auth/list-accounts");
    expect(res.status()).toBe(200);
    const list = (await res.json()) as { providerId: string }[];
    expect(list.map((a) => a.providerId)).toEqual(["credential"]);
  });

  test("the session survives the refused link attempts", async () => {
    const s = await (await u.ctx.get("/api/auth/get-session")).json();
    expect(s?.user?.email).toBe(u.email);
  });
});

// ------------------------------------------------------------------------------------------------ /connect-google

test.describe("/connect-google with Google off (§3 notFound(), R4)", () => {
  let u: H2User;
  test.beforeAll(async ({ playwright }) => {
    u = await signUp(playwright, "cg");
  });

  test("signed in -> 404 and no Connect Google button", async () => {
    const res = await u.ctx.get("/connect-google");
    expect(res.status()).toBe(404);
    const html = await res.text();
    expect(html).not.toContain('data-testid="connect-google"');
    expect(html).not.toContain("Connect your Google account");
  });

  test("signed in with ?error=email_does_not_match -> still 404, mapped text not rendered", async () => {
    const res = await u.ctx.get("/connect-google?error=email_does_not_match");
    expect(res.status()).toBe(404);
    const html = await res.text();
    expect(html).not.toContain('data-testid="connect-google-error"');
    expect(html).not.toContain("That Google account uses a different email");
  });

  test("signed in, ?error=link_start_failed -> 404 (no page leaks)", async () => {
    const res = await u.ctx.get("/connect-google?error=link_start_failed");
    expect(res.status()).toBe(404);
    expect(await res.text()).not.toContain('data-testid="google-linked"');
  });

  test("signed out -> never the page (redirect to /sign-in or 404)", async ({ request }) => {
    const res = await request.get("/connect-google", { maxRedirects: 0 });
    expect([307, 308, 404]).toContain(res.status());
    if (res.status() !== 404) expect(pathOf(res.headers().location)).toBe("/sign-in");
    expect(await res.text()).not.toContain('data-testid="connect-google"');
  });

  test("/connect-google 404 even when a google account row exists for the user (no linked state shown)", async () => {
    await db()`insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
               values (${"h2-" + Date.now()}, ${"h2-sub-" + Date.now()}, 'google', ${u.userId}, now(), now())`;
    const res = await u.ctx.get("/connect-google");
    expect(res.status()).toBe(404);
    expect(await res.text()).not.toContain('data-testid="google-linked"');
    await db()`delete from account where user_id = ${u.userId} and provider_id = 'google'`;
  });
});

// ------------------------------------------------------------------------------------------------ /oauth-error

test.describe("/oauth-error is safe without Google", () => {
  test("signed out + known code -> 303 /sign-in?error=<code>", async ({ request }) => {
    const res = await request.get("/oauth-error?error=access_denied", { maxRedirects: 0 });
    expect(res.status()).toBe(303);
    expect(pathOf(res.headers().location)).toBe("/sign-in?error=access_denied");
  });

  test("signed out + no code -> 303 to /sign-in on this origin (never a 500)", async ({ request }) => {
    const res = await request.get("/oauth-error", { maxRedirects: 0 });
    expect(res.status()).toBe(303);
    expect(new URL(res.headers().location!, BASE).origin).toBe(BASE);
    expect(new URL(res.headers().location!, BASE).pathname).toBe("/sign-in");
  });

  test("signed in -> 303 /create with no error param (Google off never sends people to /connect-google)", async ({ playwright }) => {
    const u = await signUp(playwright, "oe");
    for (const code of ["state_mismatch", "account_not_linked", "<script>", ""]) {
      const res = await u.ctx.get(`/oauth-error?error=${encodeURIComponent(code)}`, { maxRedirects: 0 });
      expect(res.status(), code).toBe(303);
      expect(pathOf(res.headers().location), code).toBe("/create");
    }
  });

  test("hostile codes are replaced with 'unknown', never forwarded", async ({ request }) => {
    for (const raw of ["<script>alert(1)</script>", "a".repeat(65), "x\r\nSet-Cookie: h2=1", "javascript:alert(1)", "../../x", "%00"]) {
      const res = await request.get(`/oauth-error?error=${encodeURIComponent(raw)}`, { maxRedirects: 0 });
      expect(res.status(), raw.slice(0, 20)).toBe(303);
      expect(pathOf(res.headers().location), raw.slice(0, 20)).toBe("/sign-in?error=unknown");
      expect(setCookie(res)).not.toContain("h2=1");
    }
  });

  test("extra params (callbackURL, next, redirect) cannot steer it off-origin", async ({ request }) => {
    const res = await request.get(
      "/oauth-error?error=access_denied&callbackURL=https://evil.example&next=//evil.example&redirect=https://evil.example",
      { maxRedirects: 0 },
    );
    expect(res.status()).toBe(303);
    expect(pathOf(res.headers().location)).toBe("/sign-in?error=access_denied");
  });

  test("spoofed Host / X-Forwarded-Host does not change the redirect origin", async ({ request }) => {
    const variants: Record<string, string>[] = [{ "X-Forwarded-Host": "evil.example" }, { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https" }];
    for (const headers of variants) {
      const res = await request.get("/oauth-error?error=access_denied", { maxRedirects: 0, headers });
      expect(res.status()).toBe(303);
      expect(new URL(res.headers().location!, BASE).host).toBe(new URL(BASE).host);
    }
  });

  test("POST /oauth-error is 405, not a redirect", async ({ request }) => {
    const res = await request.post("/oauth-error?error=access_denied", { maxRedirects: 0 });
    expect(res.status()).toBe(405);
  });
});

// ------------------------------------------------------------------------------------------------ pages, HTML

test.describe("pages with Google off: no button, mapped text only, no link-after-sign-in", () => {
  test("no Google button, logo or label on /sign-in and /sign-up (5b)", async ({ request }) => {
    for (const p of ["/sign-in", "/sign-up"]) {
      const html = await (await request.get(p)).text();
      expect(html, p).not.toContain('data-testid="auth-google"');
      expect(html, p).not.toContain('data-testid="google-logo"');
      expect(html, p).not.toContain("Continue with Google");
    }
  });

  test("/sign-in?error=account_not_linked shows the mapped text but NOT the link-after-sign-in flow", async ({ request }) => {
    const html = await (await request.get("/sign-in?error=account_not_linked")).text();
    expect(html).toContain(NOT_LINKED_TEXT);
    expect(html).not.toContain('data-testid="link-after-sign-in"');
    expect(html).not.toContain("Sign in and connect Google");
    expect(html).not.toContain('data-testid="auth-google"');
  });

  test("/sign-up?error=<script> shows generic text, no injected markup", async ({ request }) => {
    const html = await (await request.get("/sign-up?error=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E")).text();
    expect(html).toContain(`data-testid="auth-error">${GENERIC}</p>`);
    expect(html).not.toContain("<img src=x onerror");
  });

  test("error_description is never rendered (allowlist only)", async ({ request }) => {
    const html = await (await request.get("/sign-in?error=access_denied&error_description=H2-EVIL-DESCRIPTION")).text();
    expect(html).toContain("Google sign-in was cancelled.");
    const visible = html.replace(/<script[\s\S]*?<\/script>/g, "");
    expect(visible).not.toContain("H2-EVIL-DESCRIPTION");
  });

  test("array-valued ?error is ignored: 200, no alert", async ({ request }) => {
    const res = await request.get("/sign-in?error=a&error=b");
    expect(res.status()).toBe(200);
    expect(await res.text()).not.toContain('data-testid="auth-error"');
  });

  test("signed-in pages have no sidebar/mobile link to /connect-google", async ({ playwright }) => {
    const u = await signUp(playwright, "shell");
    for (const p of ["/create", "/gallery", "/profile"]) {
      const res = await u.ctx.get(p);
      expect(res.status(), p).toBe(200);
      const html = await res.text();
      expect(html, p).not.toContain('data-testid="profile-connect-google"');
      expect(html, p).not.toContain('href="/connect-google"');
      expect(html, p).not.toContain('aria-label="Google sign-in"');
    }
  });
});

// ------------------------------------------------------------------------------------------------ email+password unaffected

test.describe("email + password flows are unaffected with Google off", () => {
  test("sign-up -> session, emailVerified false, only a credential account, no google rows anywhere for h2", async ({ playwright }) => {
    const u = await signUp(playwright, "flow");
    const s = await (await u.ctx.get("/api/auth/get-session")).json();
    expect(s.user.email).toBe(u.email);
    expect(s.user.emailVerified).toBe(false);
    expect((await accountsOf(u.userId)).map((a) => a.provider_id)).toEqual(["credential"]);
    expect(await googleRowCountForH2()).toBe(0);
  });

  test("sign-in with the right password works; the wrong one is 401", async ({ playwright }) => {
    const u = await signUp(playwright, "signin");
    const ctx = await newContext(playwright);
    const bad = await withRetry(() => ctx.post("/api/auth/sign-in/email", { data: { email: u.email, password: "wrongpass99" } }), "bad");
    expect(bad.status()).toBe(401);
    const ok = await withRetry(() => ctx.post("/api/auth/sign-in/email", { data: { email: u.email, password: PASSWORD } }), "ok");
    expect(ok.status()).toBe(200);
    expect(setCookie(ok)).toContain("session_token");
    expect((await (await ctx.get("/api/auth/get-session")).json()).user.email).toBe(u.email);
  });

  test("mixed-case email signs in to the same account", async ({ playwright }) => {
    const u = await signUp(playwright, "case");
    const ctx = await newContext(playwright);
    const ok = await withRetry(() => ctx.post("/api/auth/sign-in/email", { data: { email: u.email.toUpperCase(), password: PASSWORD } }), "ok");
    expect(ok.status()).toBe(200);
    expect((await ok.json()).user.id).toBe(u.userId);
  });

  test("sign-out ends the session: get-session null, /api/v1/me 401", async ({ playwright }) => {
    const u = await signUp(playwright, "signout");
    expect((await u.ctx.get("/api/v1/me")).status()).toBe(200);
    const out = await u.ctx.post("/api/auth/sign-out");
    expect(out.status()).toBe(200);
    expect(await (await u.ctx.get("/api/auth/get-session")).json()).toBeNull();
    const me = await u.ctx.get("/api/v1/me");
    expect(me.status()).toBe(401);
    expect(me.headers()["content-type"]).toContain("application/problem+json");
  });

  test("duplicate sign-up is refused with USER_ALREADY_EXISTS* and the original password still works", async ({ playwright }) => {
    const u = await signUp(playwright, "dup");
    const ctx = await newContext(playwright);
    const res = await withRetry(() => ctx.post("/api/auth/sign-up/email", { data: { email: u.email, password: "otherpass99", name: "x" } }), "dup");
    expect(res.status()).toBe(422);
    expect(String((await res.json()).code)).toMatch(/^USER_ALREADY_EXISTS/);
    const ok = await withRetry(() => ctx.post("/api/auth/sign-in/email", { data: { email: u.email, password: PASSWORD } }), "ok");
    expect(ok.status()).toBe(200);
  });

  test("a password user who has never used Google cannot be 'taken over' via callback/google (no new user row)", async ({ playwright, request }) => {
    const u = await signUp(playwright, "takeover");
    await request.get(`/api/auth/callback/google?code=x&state=y&email=${encodeURIComponent(u.email)}`, { maxRedirects: 0 });
    const users = await db()`select id from "user" where email = ${u.email}`;
    expect(users.length).toBe(1);
    expect((await accountsOf(u.userId)).map((a) => a.provider_id)).toEqual(["credential"]);
  });
});

// ------------------------------------------------------------------------------------------------ generation guards

test.describe("generation guards are unaffected with Google off", () => {
  test("POST /api/v1/generations signed out -> 401 UNAUTHENTICATED problem", async ({ request }) => {
    const res = await request.post("/api/v1/generations", { data: { characterId: crypto.randomUUID(), prompt: "x" } });
    expect(res.status()).toBe(401);
    expect(res.headers()["content-type"]).toContain("application/problem+json");
    expect((await res.json()).code).toBe("UNAUTHENTICATED");
  });

  test("a signed-in password user with 3 active generations gets 429 USER_QUEUE_LIMIT (no job created)", async ({ playwright }) => {
    const u = await signUp(playwright, "guard");
    const c = await withRetry(
      () => u.ctx.post("/api/v1/characters", { data: { name: "H2 guard", consent: { accepted: true, version: "2026-12-v1" } } }),
      "character",
    );
    expect(c.status(), await c.text()).toBe(201);
    const charId = (await c.json()).id as string;
    await addReferencePhoto(u.userId, charId);
    for (let i = 0; i < 3; i++) {
      await db()`insert into generations
          (user_id, character_id, base_model, face_method, prompt, num_images, seed, settings, status, stage, progress)
        values (${u.userId}, ${charId}, 'sdxl', 'instantid', 'h2 seeded', 1, 1,
          ${db().json({ steps: 20, guidanceScale: 5, width: 768, height: 768, identityStrength: 0.8, loraStrength: 0.9 })},
          'queued', 'queued', 0)`;
    }
    const res = await u.ctx.post("/api/v1/generations", {
      data: { characterId: charId, prompt: "a portrait in a park", settings: { steps: 1, width: 768, height: 768 } },
    });
    expect(res.status(), await res.text()).toBe(429);
    expect((await res.json()).code).toBe("USER_QUEUE_LIMIT");
  });

  test("GET /api/v1/me works for a password user (Google off changes nothing)", async ({ playwright }) => {
    const u = await signUp(playwright, "me");
    const res = await u.ctx.get("/api/v1/me");
    expect(res.status()).toBe(200);
    expect(JSON.stringify(await res.json())).toContain(u.email);
  });
});

test("cleanup sanity: an untracked h2 email helper is lower-case and in the test domain", () => {
  const e = h2Email("X");
  expect(e).toMatch(new RegExp(`^e2e-goff-${RUN_ID}-x-\\d+-\\d+-\\d+@test\\.clipcart\\.local$`));
  track(e); // harmless: deleting a non-existent user is a no-op
});
