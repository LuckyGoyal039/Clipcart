/**
 * Google settings without a server: the both-or-neither env check, the Better Auth option objects, the
 * error-text allowlist, and a check that every Better Auth error code we map still exists in its dist.
 * Run: pnpm --filter web test:google
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { parseGoogleEnv, parseServerEnv } from "../src/server/env";
import { accountOptions, authErrorURL, googleRedirectUri, isGoogleEnabled, socialProviders } from "../src/server/google-auth";
import { BETTER_AUTH_CODES, GENERIC_OAUTH_ERROR, oauthErrorMessage } from "../src/lib/oauth-errors";

// Same fixture as e2e/modal/env.spec.ts.
const BASE: Record<string, string> = {
  DATABASE_URL: "postgresql://localhost/clipcart_fixture",
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "http://localhost:3000",
  S3_ENDPOINT: "http://127.0.0.1:9000",
  S3_REGION: "auto",
  S3_ACCESS_KEY_ID: "fixture",
  S3_SECRET_ACCESS_KEY: "fixture",
  S3_BUCKET: "fixture",
};
const ID = "123456789012-abcdefghijklmnop.apps.googleusercontent.com";
const SECRET = "GOCSPX-secret-marker-abcdef";

const parse = (extra: Record<string, string | undefined>) => parseServerEnv({ ...BASE, ...extra });
const names = (extra: Record<string, string | undefined>) => {
  const r = parse(extra);
  return r.ok ? [] : r.names.sort();
};

describe("env: Google is optional, both or neither", () => {
  test("E1/E2 absent, empty or blank values mean off", () => {
    for (const extra of [{}, { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" }, { GOOGLE_CLIENT_ID: "   ", GOOGLE_CLIENT_SECRET: " \t" }]) {
      const r = parse(extra);
      assert.ok(r.ok, JSON.stringify(extra));
      if (r.ok) {
        assert.equal(r.env.GOOGLE_CLIENT_ID, undefined);
        assert.equal(isGoogleEnabled(r.env), false);
      }
    }
  });

  test("E3 a valid pair turns Google on", () => {
    const r = parse({ GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: SECRET });
    assert.ok(r.ok);
    if (r.ok) assert.equal(isGoogleEnabled(r.env), true);
  });

  test("E4/E5 only one value names the missing one", () => {
    assert.deepEqual(names({ GOOGLE_CLIENT_ID: ID }), ["GOOGLE_CLIENT_SECRET"]);
    assert.deepEqual(names({ GOOGLE_CLIENT_SECRET: SECRET }), ["GOOGLE_CLIENT_ID"]);
    assert.deepEqual(names({ GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: "  " }), ["GOOGLE_CLIENT_SECRET"]);
  });

  test("E6 a malformed id or secret is named", () => {
    assert.deepEqual(names({ GOOGLE_CLIENT_ID: "my-client-id", GOOGLE_CLIENT_SECRET: SECRET }), ["GOOGLE_CLIENT_ID"]);
    assert.deepEqual(names({ GOOGLE_CLIENT_ID: `"${ID}"`, GOOGLE_CLIENT_SECRET: SECRET }), ["GOOGLE_CLIENT_ID"]);
    assert.deepEqual(names({ GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: "short" }), ["GOOGLE_CLIENT_SECRET"]);
    assert.deepEqual(names({ GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: "has a space inside" }), ["GOOGLE_CLIENT_SECRET"]);
  });

  test("E7 values are trimmed", () => {
    const r = parse({ GOOGLE_CLIENT_ID: `  ${ID} `, GOOGLE_CLIENT_SECRET: ` ${SECRET}\t` });
    assert.ok(r.ok);
    if (r.ok) {
      assert.equal(r.env.GOOGLE_CLIENT_ID, ID);
      assert.equal(r.env.GOOGLE_CLIENT_SECRET, SECRET);
    }
  });

  test("E8 errors never contain the secret", () => {
    for (const extra of [{ GOOGLE_CLIENT_SECRET: SECRET }, { GOOGLE_CLIENT_ID: "bad", GOOGLE_CLIENT_SECRET: SECRET }]) {
      assert.ok(!JSON.stringify(parse(extra)).includes("secret-marker"));
      assert.ok(!JSON.stringify(parseGoogleEnv(extra)).includes("secret-marker"));
    }
  });

  test("E9 parseGoogleEnv (the build-time check) agrees with the full check", () => {
    const cases: Record<string, string | undefined>[] = [
      {},
      { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" },
      { GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: SECRET },
      { GOOGLE_CLIENT_ID: ID },
      { GOOGLE_CLIENT_SECRET: SECRET },
      { GOOGLE_CLIENT_ID: "bad", GOOGLE_CLIENT_SECRET: SECRET },
    ];
    for (const c of cases) assert.deepEqual(parseGoogleEnv(c).sort(), names(c), JSON.stringify(c));
  });

  test("M1 the modal checks still fire with Google on and off", () => {
    for (const g of [{}, { GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: SECRET }]) {
      assert.deepEqual(names({ WORKER_MODE: "modal", ...g }), ["MODAL_WAKE_TOKEN", "MODAL_WAKE_URL"]);
    }
    // Both problems are reported together.
    assert.deepEqual(names({ WORKER_MODE: "modal", GOOGLE_CLIENT_ID: ID }), ["GOOGLE_CLIENT_SECRET", "MODAL_WAKE_TOKEN", "MODAL_WAKE_URL"]);
  });
});

describe("Better Auth options", () => {
  test("C1 off gives no providers; on gives Google with the account chooser and no offline access", () => {
    assert.deepEqual(socialProviders({}), {});
    assert.deepEqual(socialProviders({ GOOGLE_CLIENT_ID: ID }), {});
    const on = socialProviders({ GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: SECRET }).google;
    assert.ok(on);
    assert.equal(on.clientId, ID);
    assert.equal(on.prompt, "select_account");
    assert.equal(on.disableIdTokenSignIn, true);
    assert.equal((on as Record<string, unknown>).accessType, undefined);
  });

  test("C2 redirect and error URLs come from BETTER_AUTH_URL without double slashes", () => {
    assert.equal(googleRedirectUri("http://localhost:3000"), "http://localhost:3000/api/auth/callback/google");
    assert.equal(googleRedirectUri("https://clipcart-murex.vercel.app/"), "https://clipcart-murex.vercel.app/api/auth/callback/google");
    assert.equal(authErrorURL("https://clipcart-murex.vercel.app/"), "https://clipcart-murex.vercel.app/oauth-error");
  });

  test("C3 the linking rule: no trusted providers, same email only, encrypted tokens, safe gate left on", () => {
    const linking = accountOptions.accountLinking as Record<string, unknown>;
    assert.equal(linking.enabled, true);
    assert.equal(linking.allowDifferentEmails, false);
    assert.equal(linking.requireLocalEmailVerified, undefined);
    assert.equal(linking.trustedProviders, undefined);
    assert.equal(linking.disableImplicitLinking, true, "a new Google identity never joins an existing user on its own");
    assert.equal(accountOptions.encryptOAuthTokens, true);
  });
});

describe("error text allowlist", () => {
  test("C4 known codes get fixed text; anything else gets the generic text; nothing is echoed", () => {
    assert.match(oauthErrorMessage("account_not_linked") ?? "", /already has a ClipCart password/);
    assert.match(oauthErrorMessage("access_denied") ?? "", /cancelled/);
    assert.match(oauthErrorMessage("state_mismatch") ?? "", /expired/);
    assert.match(oauthErrorMessage("too_many_requests") ?? "", /Too many sign-in attempts/);
    for (const bad of ["<script>alert(1)</script>", "something_new", "__proto__", "constructor", "toString"]) {
      assert.equal(oauthErrorMessage(bad), GENERIC_OAUTH_ERROR, bad);
    }
    for (const none of [undefined, null, "", ["x"], 1]) assert.equal(oauthErrorMessage(none), null);
  });

  test("C5 every Better Auth code we map still exists in the installed better-auth dist", () => {
    // import.meta.resolve gives the package entry (dist/index.mjs); walk the whole dist folder.
    const dist = path.dirname(fileURLToPath(import.meta.resolve("better-auth")));
    const core = path.join(dist, "..", "..", "@better-auth", "core", "dist");
    let text = "";
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".mjs")) text += fs.readFileSync(p, "utf8");
      }
    };
    walk(dist);
    walk(core);
    assert.ok(text.length > 100_000, "found the better-auth dist");
    for (const code of BETTER_AUTH_CODES) {
      const wire = code === "account_not_linked" ? "account not linked" : code;
      assert.ok(text.includes(`"${wire}"`), `better-auth no longer emits "${wire}"`);
    }
  });
});
