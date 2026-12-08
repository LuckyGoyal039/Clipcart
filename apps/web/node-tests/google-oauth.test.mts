/**
 * Google sign-in and account linking through Better Auth's real callback, in memory (see support/).
 * Run: pnpm --filter web test:google
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Browser, FakeGoogle, makeAuth, stateOf, type Store } from "./support/google-harness.mjs";

const google = new FakeGoogle();
beforeEach(() => {
  google.calls = 0;
  google.profile = null;
  google.install();
});
afterEach(() => google.restore());

const googleRows = (store: Store) => store.account.filter((a) => a.providerId === "google");
const userByEmail = (store: Store, email: string) => store.user.find((u) => u.email === email.toLowerCase());

async function googleSignIn(b: Browser, profile: typeof google.profile) {
  google.profile = profile;
  const url = await b.startSocial();
  return b.finish({ code: "fake-code", state: stateOf(url) });
}

describe("Google sign-in", () => {
  test("L1 a new Google user is created verified, signed in and sent to /create; tokens are encrypted", async () => {
    const { auth, store } = makeAuth();
    const b = new Browser(auth);
    const authorize = await b.startSocial();
    assert.equal(authorize.origin + authorize.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(authorize.searchParams.get("prompt"), "select_account");
    assert.equal(authorize.searchParams.get("access_type"), null);

    google.profile = { sub: "g-new-1", email: "new@x.test", email_verified: true };
    assert.equal(await b.finish({ code: "fake-code", state: stateOf(authorize) }), "/create");
    assert.equal(google.calls, 1);
    const s = await b.session();
    assert.equal(s?.user.email, "new@x.test");
    assert.equal(s?.user.emailVerified, true);
    const rows = googleRows(store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].accountId, "g-new-1");
    assert.equal(rows[0].userId, s?.user.id);
    assert.ok(rows[0].accessToken, "access token stored");
    assert.notEqual(rows[0].accessToken, "plain-access", "access token stored encrypted");
  });

  test("L2 the same Google account again signs in the same user (still one row)", async () => {
    const { auth, store } = makeAuth();
    const profile = { sub: "g-same", email: "same@x.test", email_verified: true };
    const first = new Browser(auth);
    await googleSignIn(first, profile);
    const id = (await first.session())?.user.id;
    const second = new Browser(auth);
    assert.equal(await googleSignIn(second, profile), "/create");
    assert.equal((await second.session())?.user.id, id);
    assert.equal(googleRows(store).length, 1);
    assert.equal(store.user.length, 1);
  });

  test("L3 pre-hijack: Google never joins a password account on its own", async () => {
    const { auth, store } = makeAuth();
    const attacker = new Browser(auth);
    assert.equal((await attacker.signUp("victim@x.test")).status, 200);

    const victim = new Browser(auth);
    const loc = await googleSignIn(victim, { sub: "g-victim", email: "Victim@X.test", email_verified: true });
    assert.equal(loc, "/sign-in?error=account_not_linked");
    assert.equal(googleRows(store).length, 0, "no google row");
    assert.equal(await victim.session(), null, "no session");
    assert.equal((await new Browser(auth).signIn("victim@x.test")).status, 200, "password still works");
  });

  test("L12 a Google sign-up with an unverified email is refused and claims nothing", async () => {
    const { auth, store } = makeAuth();
    const squatter = new Browser(auth);
    const loc = await googleSignIn(squatter, { sub: "g-squat", email: "owner@x.test", email_verified: false });
    assert.match(loc, /^\/sign-in\?error=email_not_verified(&|$)/);
    assert.equal(await squatter.session(), null);
    assert.equal(store.user.length, 0, "no user row claims the email");
    assert.equal(googleRows(store).length, 0);

    const owner = new Browser(auth);
    assert.equal(await googleSignIn(owner, { sub: "g-owner", email: "owner@x.test", email_verified: true }), "/create");
    assert.equal((await owner.session())?.user.emailVerified, true, "the real owner gets the email");
    assert.equal((await new Browser(auth).signUp("pw@x.test")).status, 200, "password sign-up is not affected");
  });

  test("L10 with Google off, social sign-in is 404 and Google is never called", async () => {
    const { auth } = makeAuth({ google: false });
    const b = new Browser(auth);
    const r = await b.json("POST", "/api/auth/sign-in/social", { provider: "google", callbackURL: "/create" });
    assert.equal(r.status, 404);
    assert.equal(google.calls, 0);
  });
});

describe("Connect Google to a password account", () => {
  async function passwordUser(auth: ReturnType<typeof makeAuth>["auth"], email: string) {
    const b = new Browser(auth);
    assert.equal((await b.signUp(email)).status, 200);
    return b;
  }

  test("L4 password sign-in, then link: same user; verified only after the next Google sign-in", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "owner@x.test");
    const userId = (await b.session())?.user.id;
    google.profile = { sub: "g-owner", email: "Owner@x.test", email_verified: true };
    const authorize = await b.startLink();
    assert.equal(await b.finish({ code: "fake-code", state: stateOf(authorize) }), "/connect-google");
    const rows = googleRows(store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].userId, userId);
    assert.equal(userByEmail(store, "owner@x.test")?.emailVerified, false, "a link alone does not verify");

    const fresh = new Browser(auth);
    assert.equal(await googleSignIn(fresh, google.profile), "/create");
    const s = await fresh.session();
    assert.equal(s?.user.id, userId, "Google now signs in the same user");
    assert.equal(s?.user.emailVerified, true, "the next Google sign-in verifies the email");
    assert.equal(googleRows(store).length, 1);
    assert.equal((await new Browser(auth).signIn("owner@x.test")).status, 200, "password still works");
  });

  test("L11 after a link verifies the email, a second Google identity with that email cannot get in", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "two@x.test");
    const userId = (await b.session())?.user.id;
    google.profile = { sub: "g-first", email: "two@x.test", email_verified: true };
    const authorize = await b.startLink();
    assert.equal(await b.finish({ code: "c", state: stateOf(authorize) }), "/connect-google");
    assert.equal(await googleSignIn(new Browser(auth), google.profile), "/create");
    assert.equal(userByEmail(store, "two@x.test")?.emailVerified, true);

    const other = new Browser(auth);
    const loc = await googleSignIn(other, { sub: "g-second", email: "two@x.test", email_verified: true });
    assert.equal(loc, "/sign-in?error=account_not_linked");
    assert.equal(await other.session(), null, "no session for the second identity");
    assert.equal(googleRows(store).filter((a) => a.accountId === "g-second").length, 0, "no second google row");
    const again = new Browser(auth);
    assert.equal(await googleSignIn(again, { sub: "g-first", email: "two@x.test", email_verified: true }), "/create");
    assert.equal((await again.session())?.user.id, userId, "the linked Google identity still signs in");
  });

  test("L5 a Google account with a different email is refused", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "me@x.test");
    google.profile = { sub: "g-other", email: "other@x.test", email_verified: true };
    const authorize = await b.startLink();
    assert.equal(await b.finish({ code: "c", state: stateOf(authorize) }), "/connect-google?error=email_does_not_match");
    assert.equal(googleRows(store).length, 0);
    assert.ok(await b.session(), "the password session stays");
  });

  test("L6 an unverified Google email is refused", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "unverified@x.test");
    google.profile = { sub: "g-unv", email: "unverified@x.test", email_verified: false };
    const authorize = await b.startLink();
    assert.equal(await b.finish({ code: "c", state: stateOf(authorize) }), "/connect-google?error=unable_to_link_account");
    assert.equal(googleRows(store).length, 0);
  });

  test("L7 a Google account owned by A cannot be linked to B", async () => {
    const { auth, store } = makeAuth();
    const a = new Browser(auth);
    await googleSignIn(a, { sub: "g-shared", email: "shared@x.test", email_verified: true });
    const aId = (await a.session())?.user.id;

    const b = await passwordUser(auth, "shared2@x.test");
    google.profile = { sub: "g-shared", email: "shared2@x.test", email_verified: true };
    const authorize = await b.startLink();
    assert.equal(
      await b.finish({ code: "c", state: stateOf(authorize) }),
      "/connect-google?error=account_already_linked_to_different_user",
    );
    const rows = googleRows(store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].userId, aId, "A is unchanged");
  });

  test("L8 a missing or forged state is refused with no session", async () => {
    const { auth } = makeAuth();
    const b = new Browser(auth);
    assert.equal(await b.finish({ code: "c" }), "/oauth-error?error=state_not_found");
    google.profile = { sub: "g-x", email: "x@x.test", email_verified: true };
    const loc = await b.finish({ code: "c", state: "forged-state-value" });
    assert.match(loc, /^\/oauth-error\?error=state_(mismatch|invalid|not_found)$/);
    assert.equal(await b.session(), null);
    assert.equal(google.calls, 0);
  });

  test("L9 Cancel at Google on a link lands on /connect-google?error=access_denied; Google is not called", async () => {
    const { auth, store } = makeAuth();
    const b = await passwordUser(auth, "cancel@x.test");
    const authorize = await b.startLink();
    assert.equal(await b.finish({ error: "access_denied", state: stateOf(authorize) }), "/connect-google?error=access_denied");
    assert.equal(google.calls, 0);
    assert.equal(googleRows(store).length, 0);
  });

  test("link-social without a session is refused", async () => {
    const { auth } = makeAuth();
    const r = await new Browser(auth).json("POST", "/api/auth/link-social", { provider: "google", callbackURL: "/connect-google" });
    assert.equal(r.status, 401);
  });

  test("an absolute callback URL on another site is refused (no open redirect)", async () => {
    const { auth } = makeAuth();
    const r = await new Browser(auth).json("POST", "/api/auth/sign-in/social", {
      provider: "google",
      callbackURL: "https://evil.example/steal",
    });
    assert.equal(r.status, 403);
  });
});
