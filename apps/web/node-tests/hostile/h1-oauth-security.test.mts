/**
 * Adopted from the track G hostile round (security): Google sign-in / linking attacks against the shipped Better Auth options,
 * run in memory with a fake Google token endpoint. Each test cites FINAL-PLAN.md.
 * Run (from apps/web): pnpm test:google:hostile
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  AUTH_SECRET,
  BASE,
  Browser,
  FAKE,
  FakeGoogle,
  PLAIN_ACCESS,
  googleRows,
  makeAuth,
  stateOf,
  unsignedIdToken,
  userByEmail,
  type Auth,
  type Logged,
  type Profile,
} from "./h1-support.mjs";

const google = new FakeGoogle();
beforeEach(() => {
  google.calls = 0;
  google.bodies = [];
  google.profile = null;
  google.install();
});
afterEach(() => google.restore());

async function googleSignIn(b: Browser, profile: Profile) {
  google.profile = profile;
  const url = await b.startSocial();
  return b.callback({ code: "fake-code", state: stateOf(url) });
}

async function passwordUser(auth: Auth, email: string) {
  const b = new Browser(auth);
  const r = await b.signUp(email);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return b;
}

const hasSessionCookie = (setCookie: string[]) => setCookie.some((c) => /session_token=[^;]+/.test(c) && !/max-age=0/i.test(c));

// ---------------------------------------------------------------------------------------------------------
describe("H1 pre-hijack and takeover (plan §1 linking rule, R1, L3)", () => {
  test("H1.1 attacker pre-registers victim email with a password; victim's verified Google never enters it", async () => {
    const { auth, store } = makeAuth();
    const attacker = await passwordUser(auth, "victim@gmail.test");
    const attackerId = (await attacker.session())?.user.id;
    const victim = new Browser(auth);
    const r = await googleSignIn(victim, { sub: "g-victim-1", email: "victim@gmail.test", email_verified: true });
    assert.equal(r.path, "/sign-in?error=account_not_linked");
    assert.equal(googleRows(store).length, 0);
    assert.equal(await victim.session(), null);
    assert.equal(hasSessionCookie(r.setCookie), false, "no session cookie on the refusal");
    assert.equal(userByEmail(store, "victim@gmail.test")?.emailVerified, false, "attacker row stays unverified");
    assert.equal((await attacker.session())?.user.id, attackerId);
  });

  test("H1.2 email_verified missing from Google's token is treated as unverified (no implicit link)", async () => {
    const { auth, store } = makeAuth();
    await passwordUser(auth, "noflag@x.test");
    const r = await googleSignIn(new Browser(auth), { sub: "g-noflag", email: "noflag@x.test" });
    assert.equal(r.path, "/sign-in?error=account_not_linked");
    assert.equal(googleRows(store).length, 0);
  });

  test("H1.3 a new Google user whose Google email is NOT verified is not stored as verified", async () => {
    const { auth, store } = makeAuth();
    const b = new Browser(auth);
    const r = await googleSignIn(b, { sub: "g-unv-new", email: "squat@x.test", email_verified: false });
    // Plan §1.1 says "created as verified" because Google verified it; with email_verified:false that proof is absent.
    const u = userByEmail(store, "squat@x.test");
    if (u) assert.equal(u.emailVerified, false, "unverified Google email must not become a verified ClipCart email");
    assert.equal(r.origin, BASE);
  });

  test("H1.4 an unverified Google sign-up cannot squat an email; the real owner's verified Google gets it", async () => {
    const { auth, store } = makeAuth();
    const squatter = new Browser(auth);
    const refused = await googleSignIn(squatter, { sub: "g-squatter", email: "owner2@x.test", email_verified: false });
    assert.match(refused.path, /^\/sign-in\?error=email_not_verified(&|$)/);
    assert.equal(await squatter.session(), null);
    assert.equal(userByEmail(store, "owner2@x.test"), undefined, "no row claims the email");
    const owner = new Browser(auth);
    const r = await googleSignIn(owner, { sub: "g-real-owner", email: "owner2@x.test", email_verified: true });
    assert.equal(r.path, "/create");
    assert.equal((await owner.session())?.user.email, "owner2@x.test");
    assert.equal(googleRows(store).filter((a) => a.accountId === "g-squatter").length, 0);
  });

  test("H1.5 a live password session does not turn 'Continue with Google' into an implicit link", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "live@x.test");
    const before = (await b.session())?.user.id;
    const r = await googleSignIn(b, { sub: "g-live", email: "live@x.test", email_verified: true });
    assert.equal(r.path, "/sign-in?error=account_not_linked", "sign-in/social never links; only link-social does");
    assert.equal(googleRows(store).length, 0);
    assert.equal((await b.session())?.user.id, before, "password session survives");
  });

  test("H1.6 after a link verifies the email, a SECOND, different Google identity cannot join without the password", async () => {
    // §1: "Google joins a password account only after two proofs: the password (a live session) and Google's verified, matching email."
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "two@x.test");
    const userId = (await b.session())?.user.id;
    google.profile = { sub: "g-first", email: "two@x.test", email_verified: true };
    const authorize = await b.startLink();
    assert.equal(await b.finish({ code: "c", state: stateOf(authorize) }), "/connect-google");
    // Next Google sign-in verifies the email (L4).
    await googleSignIn(new Browser(auth), { sub: "g-first", email: "two@x.test", email_verified: true });
    assert.equal(userByEmail(store, "two@x.test")?.emailVerified, true);
    // A different Google account claiming the same verified email, no password, no live session:
    const other = new Browser(auth);
    const r = await googleSignIn(other, { sub: "g-second-identity", email: "two@x.test", email_verified: true });
    const s = await other.session();
    assert.notEqual(s?.user.id, userId, `second Google identity got into the password account (redirect ${r.path})`);
    assert.equal(googleRows(store).filter((a) => a.accountId === "g-second-identity").length, 0, "no second google row joined");
  });
});

// ---------------------------------------------------------------------------------------------------------
describe("H2 explicit linking abuse (plan §0 explicit linking, §1.4, L5-L7)", () => {
  test("H2.1 linking a Google email that belongs to ANOTHER existing password user is refused; neither gets a row", async () => {
    const { auth, store } = makeAuth();
    await passwordUser(auth, "carol@x.test");
    const mallory = await passwordUser(auth, "mallory@x.test");
    google.profile = { sub: "g-carol", email: "carol@x.test", email_verified: true };
    const authorize = await mallory.startLink();
    assert.equal(await mallory.finish({ code: "c", state: stateOf(authorize) }), "/connect-google?error=email_does_not_match");
    assert.equal(googleRows(store).length, 0);
  });

  test("H2.2 homoglyph / padded Google email is not treated as the same email", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "owner@x.test");
    for (const email of ["οwner@x.test", "owner@x.test.", "owner+1@x.test"]) {
      google.profile = { sub: `g-${email.length}`, email, email_verified: true };
      const authorize = await b.startLink();
      const loc = await b.finish({ code: "c", state: stateOf(authorize) });
      assert.match(loc, /^\/connect-google\?error=/, `${JSON.stringify(email)} -> ${loc}`);
    }
    assert.equal(googleRows(store).length, 0);
  });

  test("H2.3 a Google account owned by a Google-only user A cannot be stolen by B's link; A still signs in", async () => {
    const { auth } = makeAuth();
    const a = new Browser(auth);
    await googleSignIn(a, { sub: "g-A", email: "a@x.test", email_verified: true });
    const aId = (await a.session())?.user.id;
    const b = await passwordUser(auth, "b@x.test");
    google.profile = { sub: "g-A", email: "b@x.test", email_verified: true };
    const authorize = await b.startLink();
    assert.equal(await b.finish({ code: "c", state: stateOf(authorize) }), "/connect-google?error=account_already_linked_to_different_user");
    const again = new Browser(auth);
    const r = await googleSignIn(again, { sub: "g-A", email: "a@x.test", email_verified: true });
    assert.equal(r.path, "/create");
    assert.equal((await again.session())?.user.id, aId);
  });

  test("H2.4 re-linking the same Google account to its owner creates no duplicate row", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "relink@x.test");
    google.profile = { sub: "g-relink", email: "relink@x.test", email_verified: true };
    for (let i = 0; i < 2; i++) {
      const authorize = await b.startLink();
      assert.equal(await b.finish({ code: "c", state: stateOf(authorize) }), "/connect-google");
    }
    assert.equal(googleRows(store).length, 1);
  });

  test("H2.5 link started, then the session is signed out before Google returns: refused, no row", async () => {
    // §0: explicit linking "needs a live session".
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "gone@x.test");
    google.profile = { sub: "g-gone", email: "gone@x.test", email_verified: true };
    const authorize = await b.startLink();
    assert.equal((await b.signOut()).status, 200);
    const r = await b.callback({ code: "c", state: stateOf(authorize) });
    assert.equal(r.origin, BASE);
    assert.match(r.path, /error=/, `expected an error redirect, got ${r.path}`);
    assert.equal(googleRows(store).length, 0);
  });

  test("H2.6 an unverified Google email given as the string 'false' is refused for a link", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "strfalse@x.test");
    google.profile = { sub: "g-strfalse", email: "strfalse@x.test", email_verified: "false" };
    const authorize = await b.startLink();
    assert.equal(await b.finish({ code: "c", state: stateOf(authorize) }), "/connect-google?error=unable_to_link_account");
    assert.equal(googleRows(store).length, 0);
  });

  test("H2.7 link-social is refused for a forged session cookie (no live session)", async () => {
    const { auth } = makeAuth();
    const b = new Browser(auth);
    b.jar.set("better-auth.session_token", "forged-token.forged-signature");
    const r = await b.json("POST", "/api/auth/link-social", { provider: "google", callbackURL: "/connect-google" });
    assert.equal(r.status, 401);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe("H3 forged / replayed / cross-browser OAuth state (plan L8, R7)", () => {
  test("H3.1 login CSRF: attacker's own sign-in state replayed in the victim's browser gives no session", async () => {
    const { auth, store } = makeAuth();
    const attacker = new Browser(auth);
    const authorize = await attacker.startSocial();
    google.profile = { sub: "g-attacker", email: "attacker@x.test", email_verified: true };
    const victim = new Browser(auth);
    const r = await victim.callback({ code: "attacker-code", state: stateOf(authorize) });
    assert.equal(r.origin, BASE);
    assert.match(r.path, /error=state_/);
    assert.equal(hasSessionCookie(r.setCookie), false);
    assert.equal(await victim.session(), null);
    assert.equal(store.user.length, 0, "no user created");
    assert.equal(google.calls, 0, "code never exchanged");
  });

  test("H3.2 link CSRF: attacker's link state completed in the victim's browser never links victim Google to attacker", async () => {
    const { auth, store } = makeAuth();
    const attacker = await passwordUser(auth, "victim3@x.test".replace("victim3", "att3"));
    const authorize = await attacker.startLink();
    google.profile = { sub: "g-victim3", email: "att3@x.test", email_verified: true };
    const victim = new Browser(auth);
    const r = await victim.callback({ code: "victim-code", state: stateOf(authorize) });
    assert.equal(r.origin, BASE);
    assert.match(r.path, /error=state_/);
    assert.equal(googleRows(store).length, 0);
    assert.equal(google.calls, 0);
  });

  test("H3.3 a used state cannot be replayed (no second session, code not exchanged twice)", async () => {
    const { auth, store } = makeAuth();
    const b = new Browser(auth);
    google.profile = { sub: "g-replay", email: "replay@x.test", email_verified: true };
    const authorize = await b.startSocial();
    const first = await b.callback({ code: "c1", state: stateOf(authorize) });
    assert.equal(first.path, "/create");
    const sessions = store.session.length;
    const second = await b.callback({ code: "c1", state: stateOf(authorize) });
    assert.equal(second.origin, BASE);
    assert.match(second.path, /error=state_/);
    assert.equal(store.session.length, sessions, "no new session");
    assert.equal(google.calls, 1);
  });

  test("H3.4 state values that look like paths/URLs/injections are refused on-site, never 500", async () => {
    const { auth, store } = makeAuth();
    const b = new Browser(auth);
    for (const state of ["x".repeat(5000), "../../../etc/passwd", "https://evil.example/", "' OR 1=1 --", "%00", "state\r\nSet-Cookie: a=b"]) {
      const r = await b.callback({ code: "c", state });
      assert.equal(r.status, 302, `${state.slice(0, 20)} -> ${r.status}`);
      assert.equal(r.origin, BASE);
      assert.match(r.path, /^\/oauth-error\?error=state_(mismatch|invalid|not_found)$/);
    }
    assert.equal(store.user.length, 0);
    assert.equal(google.calls, 0);
  });

  test("H3.5 a state minted for sign-in, swapped into a different browser that holds a session, links nothing", async () => {
    const { auth, store } = makeAuth();
    const attacker = new Browser(auth);
    const authorize = await attacker.startSocial();
    const victim = await passwordUser(auth, "v5@x.test");
    google.profile = { sub: "g-v5", email: "v5@x.test", email_verified: true };
    const r = await victim.callback({ code: "c", state: stateOf(authorize) });
    assert.match(r.path, /error=state_/);
    assert.equal(googleRows(store).length, 0);
  });

  test("H3.6 POST (form_post) callback re-routes to the GET callback on our own origin only", async () => {
    const { auth } = makeAuth();
    const b = new Browser(auth);
    const r = await b.callback({ code: "c", state: "s", error: "https://evil.example" }, "POST");
    assert.equal(r.origin, BASE, r.location);
    assert.ok(r.path.startsWith("/api/auth/callback/google?"), r.path);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe("H4 open redirects via callbackURL / errorCallbackURL / newUserCallbackURL (plan R7, 5c 'Open redirect')", () => {
  const EVIL = [
    "https://evil.example/steal",
    "//evil.example/steal",
    "/\\evil.example",
    "\\\\evil.example",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(document.cookie)",
    "data:text/html,<script>alert(1)</script>",
    "http://localhost:3000.evil.example/",
    "http://localhost:3000@evil.example/",
    "/%2F%2Fevil.example",
    "/%5Cevil.example",
    "/\tevil.example",
    "http://127.0.0.1:3000/create",
    "https://localhost:3000/create",
  ];
  for (const field of ["callbackURL", "errorCallbackURL", "newUserCallbackURL"] as const) {
    test(`H4 sign-in/social refuses every hostile ${field}`, async () => {
      const { auth, store } = makeAuth();
      const b = new Browser(auth);
      const accepted: string[] = [];
      for (const url of EVIL) {
        const body: Record<string, unknown> = { provider: "google", callbackURL: "/create", errorCallbackURL: "/sign-in", [field]: url };
        const r = await b.json("POST", "/api/auth/sign-in/social", body);
        if (r.status !== 403 && r.status !== 400) accepted.push(`${url} -> ${r.status}`);
      }
      assert.deepEqual(accepted, []);
      assert.equal(store.verification.length, 0, "no state stored for refused requests");
    });
  }

  test("H4 link-social refuses hostile callbackURL and errorCallbackURL (signed in)", async () => {
    const { auth } = makeAuth();
    const b = await passwordUser(auth, "redir@x.test");
    const accepted: string[] = [];
    for (const url of EVIL) {
      for (const field of ["callbackURL", "errorCallbackURL"]) {
        const r = await b.json("POST", "/api/auth/link-social", { provider: "google", callbackURL: "/connect-google", errorCallbackURL: "/connect-google", [field]: url });
        if (r.status !== 403 && r.status !== 400) accepted.push(`${field}=${url} -> ${r.status}`);
      }
    }
    assert.deepEqual(accepted, []);
  });

  test("H4 non-string callbackURL (array/object) is refused, not coerced", async () => {
    const { auth } = makeAuth();
    const b = new Browser(auth);
    for (const v of [["https://evil.example"], { href: "https://evil.example" }]) {
      const r = await b.json("POST", "/api/auth/sign-in/social", { provider: "google", callbackURL: v });
      assert.ok([400, 403, 422].includes(r.status), `${JSON.stringify(v)} -> ${r.status}`);
    }
  });

  test("H4 Google's ?error= value cannot move the redirect off-site (valid state)", async () => {
    const { auth } = makeAuth();
    const b = new Browser(auth);
    const authorize = await b.startSocial();
    const r = await b.callback({ state: stateOf(authorize), error: "//evil.example/x", error_description: "https://evil.example" });
    assert.equal(r.status, 302);
    assert.equal(r.origin, BASE, r.location);
    assert.equal(new URL(r.location, BASE).pathname, "/sign-in");
    assert.equal(google.calls, 0);
  });

  test("H4 the success redirect for a new Google user is the relative /create, on-site", async () => {
    const { auth } = makeAuth();
    const r = await googleSignIn(new Browser(auth), { sub: "g-ok", email: "ok@x.test", email_verified: true });
    assert.equal(r.status, 302);
    assert.equal(r.origin, BASE);
    assert.equal(r.path, "/create");
  });
});

// ---------------------------------------------------------------------------------------------------------
describe("H5 CSRF on the link and sign-in endpoints (plan R7 'origin check')", () => {
  const cases: Array<[string, Record<string, string | null>]> = [
    ["evil Origin", { origin: "https://evil.example" }],
    ["no Origin and no Referer", { origin: null }],
    ["Origin: null", { origin: "null" }],
    ["evil Referer, no Origin", { origin: null, referer: "https://evil.example/page" }],
    ["look-alike Origin", { origin: "http://localhost:3000.evil.example" }],
  ];
  for (const [name, headers] of cases) {
    test(`H5 link-social with a session cookie and ${name} is 403 and stores no state`, async () => {
      const { auth, store } = makeAuth();
      const b = await passwordUser(auth, `csrf${name.length}@x.test`);
      const before = store.verification.length;
      const r = await b.json("POST", "/api/auth/link-social", { provider: "google", callbackURL: "/connect-google" }, headers);
      assert.equal(r.status, 403, `${name}: ${r.status} ${r.text}`);
      assert.equal(store.verification.length, before);
    });
  }

  test("H5 cross-site sign-in/social (no cookies) still cannot choose an off-site callbackURL", async () => {
    const { auth, store } = makeAuth();
    const r = await new Browser(auth).json(
      "POST",
      "/api/auth/sign-in/social",
      { provider: "google", callbackURL: "https://evil.example/after", errorCallbackURL: "/sign-in" },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
    );
    assert.equal(r.status, 403);
    assert.equal(store.verification.length, 0);
  });

  test("H5 sign-in/social from an evil Origin (no cookies) only ever points at Google with OUR redirect_uri", async () => {
    // Better Auth checks Origin only when cookies are sent; with none, the worst case must stay harmless.
    const { auth } = makeAuth();
    const r = await new Browser(auth).json("POST", "/api/auth/sign-in/social", { provider: "google", callbackURL: "/create" }, { origin: "https://evil.example" });
    if (r.status === 403) return;
    const u = new URL(r.body.url);
    assert.equal(u.origin, "https://accounts.google.com");
    assert.equal(u.searchParams.get("redirect_uri"), `${BASE}/api/auth/callback/google`);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe("H6 id-token path is off (plan §3 disableIdTokenSignIn: true)", () => {
  test("H6.1 a forged unsigned id_token posted to sign-in/social never creates a user or session", async () => {
    const { auth, store } = makeAuth();
    const b = new Browser(auth);
    const token = unsignedIdToken({ sub: "g-forged", email: "forged@x.test", email_verified: true });
    const r = await b.json("POST", "/api/auth/sign-in/social", { provider: "google", idToken: { token } });
    assert.notEqual(r.body?.redirect === false && r.body?.token, true, JSON.stringify(r.body));
    assert.equal(store.user.length, 0, `user created: ${r.status} ${r.text}`);
    assert.equal(await b.session(), null);
  });

  test("H6.2 a forged id_token for an existing password user's email never signs into it", async () => {
    const { auth, store } = makeAuth();
    await passwordUser(auth, "target@x.test");
    const b = new Browser(auth);
    const token = unsignedIdToken({ sub: "g-forged2", email: "target@x.test", email_verified: true });
    await b.json("POST", "/api/auth/sign-in/social", { provider: "google", idToken: { token } });
    assert.equal(await b.session(), null);
    assert.equal(googleRows(store).length, 0);
  });

  test("H6.3 link-social with a forged id_token links nothing", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "idt@x.test");
    const token = unsignedIdToken({ sub: "g-forged3", email: "idt@x.test", email_verified: true });
    const r = await b.json("POST", "/api/auth/link-social", { provider: "google", idToken: { token } });
    assert.equal(googleRows(store).length, 0, `${r.status} ${r.text}`);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe("H7 session fixation", () => {
  test("H7.1 attacker-planted session cookie is replaced; attacker's token never becomes the victim's session", async () => {
    const { auth } = makeAuth();
    const attacker = await passwordUser(auth, "fix-att@x.test");
    const attackerToken = attacker.sessionCookie()!;
    const attackerId = (await attacker.session())?.user.id;
    const victim = new Browser(auth);
    victim.jar.set("better-auth.session_token", attackerToken); // planted
    const r = await googleSignIn(victim, { sub: "g-fix-victim", email: "fix-victim@x.test", email_verified: true });
    assert.equal(r.path, "/create");
    const vs = await victim.session();
    assert.equal(vs?.user.email, "fix-victim@x.test");
    assert.notEqual(victim.sessionCookie(), attackerToken, "fresh token issued");
    const as = await attacker.session();
    assert.equal(as?.user.id, attackerId, "attacker's token still belongs to the attacker only");
  });

  test("H7.2 an attacker-chosen session token value is never adopted", async () => {
    const { auth, store } = makeAuth();
    const b = new Browser(auth);
    b.jar.set("better-auth.session_token", "attacker-chosen-value");
    await googleSignIn(b, { sub: "g-fix2", email: "fix2@x.test", email_verified: true });
    assert.ok(!store.session.some((s) => String(s.token).includes("attacker-chosen")));
    assert.ok(!(b.sessionCookie() ?? "").startsWith("attacker-chosen"));
  });

  test("H7.3 no error path of the callback sets a session cookie", async () => {
    const { auth } = makeAuth();
    await passwordUser(auth, "err@x.test");
    const b = new Browser(auth);
    const r1 = await b.callback({});
    const r2 = await b.callback({ code: "c", state: "nope" });
    const r3 = await googleSignIn(b, { sub: "g-err", email: "err@x.test", email_verified: true }); // account_not_linked
    for (const r of [r1, r2, r3]) assert.equal(hasSessionCookie(r.setCookie), false, r.path);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe("H8 secrets never logged or leaked (plan R3/E8, L1 'stored token is not plain', R7 'plain tokens')", () => {
  async function runEverything(log: Logged) {
    const { auth, store } = makeAuth({ log });
    const b = new Browser(auth);
    const authorize = await b.startSocial();
    google.profile = { sub: "g-log", email: "log@x.test", email_verified: true };
    await b.callback({ code: "c", state: stateOf(authorize) });
    await b.callback({ code: "c", state: "forged" });
    await b.callback({});
    const p = await passwordUser(auth, "logp@x.test");
    google.profile = { sub: "g-logp", email: "other@x.test", email_verified: true };
    const a2 = await p.startLink();
    await p.callback({ code: "c", state: stateOf(a2) });
    await googleSignIn(new Browser(auth), { sub: "g-logp2", email: "logp@x.test", email_verified: true });
    return { authorize, store, b };
  }

  test("H8.1 the client secret and Better Auth secret never appear in logs, URLs, Location headers or cookies", async () => {
    const log: Logged = [];
    const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
    const consoleOut: string[] = [];
    for (const k of Object.keys(orig) as Array<keyof typeof orig>) console[k] = (...a: unknown[]) => void consoleOut.push(a.map(String).join(" "));
    let out;
    try {
      out = await runEverything(log);
    } finally {
      Object.assign(console, orig);
    }
    const haystack = [...log, ...consoleOut, out.authorize.toString(), ...out.b.locations, ...out.b.setCookies].join("\n");
    assert.ok(!haystack.includes(FAKE.GOOGLE_CLIENT_SECRET), "client secret leaked");
    assert.ok(!haystack.includes(AUTH_SECRET), "auth secret leaked");
    assert.ok(!haystack.includes(PLAIN_ACCESS), "access token leaked into logs/URLs");
  });

  test("H8.2 the client secret is sent only to Google's token endpoint, in the POST body", async () => {
    const { auth } = makeAuth();
    const b = new Browser(auth);
    const authorize = await b.startSocial();
    assert.equal(authorize.searchParams.get("client_secret"), null);
    assert.ok(!authorize.toString().includes(FAKE.GOOGLE_CLIENT_SECRET));
    google.profile = { sub: "g-sec", email: "sec@x.test", email_verified: true };
    await b.callback({ code: "c", state: stateOf(authorize) });
    assert.equal(google.bodies.length, 1);
    // Google's client may authenticate via body or Basic header; either way it must be the configured secret.
    const bodySecret = google.bodies[0].get("client_secret");
    if (bodySecret !== null) assert.equal(bodySecret, FAKE.GOOGLE_CLIENT_SECRET);
    assert.ok(google.bodies[0].get("code_verifier"), "PKCE verifier sent with the code");
  });

  test("H8.3 no Google token or client secret is stored in plain text anywhere in the DB", async () => {
    const { store } = await runEverything([]);
    const dump = JSON.stringify(store);
    assert.ok(!dump.includes(PLAIN_ACCESS), "plain access token stored");
    assert.ok(!dump.includes(FAKE.GOOGLE_CLIENT_SECRET), "client secret stored");
  });

  test("H8.4 the authorize URL uses PKCE S256 and a high-entropy, per-request state", async () => {
    const { auth } = makeAuth();
    const b = new Browser(auth);
    const s = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const u = await b.startSocial();
      assert.equal(u.searchParams.get("code_challenge_method"), "S256");
      assert.ok((u.searchParams.get("code_challenge") ?? "").length >= 43);
      const st = stateOf(u);
      assert.ok(st.length >= 24, `state too short: ${st.length}`);
      s.add(st);
    }
    assert.equal(s.size, 5);
  });

  test("H8.5 the state cookie is HttpOnly and the session cookie is HttpOnly + SameSite", async () => {
    const { auth } = makeAuth();
    const b = new Browser(auth);
    const authorize = await b.startSocial();
    google.profile = { sub: "g-ck", email: "ck@x.test", email_verified: true };
    await b.callback({ code: "c", state: stateOf(authorize) });
    const sess = b.setCookies.find((c) => /session_token=[^;]+/.test(c) && !/max-age=0/i.test(c));
    assert.ok(sess, "session cookie set");
    assert.match(sess!, /httponly/i);
    assert.match(sess!, /samesite=lax|samesite=strict/i);
    const state = b.setCookies.find((c) => /(^|\.)state=/.test(c.split(";")[0]));
    if (state) assert.match(state, /httponly/i);
  });
});
