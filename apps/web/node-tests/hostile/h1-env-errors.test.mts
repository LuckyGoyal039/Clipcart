/**
 * Hostile tester 1: both-or-neither key validation, build gate, secrets never echoed, and the ?error= allowlist.
 * Never loads the real .env.local: CLIPCART_ENV_FILE points at a path that does not exist before any import.
 * Run (from apps/web): pnpm test:google:hostile
 */
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { describe, test } from "node:test";

process.env.CLIPCART_ENV_FILE = path.join(os.tmpdir(), "clipcart-h1-does-not-exist.env");
for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]) delete process.env[k];

const { parseGoogleEnv, parseServerEnv } = await import("../../src/server/env");
const { isGoogleEnabled, socialProviders, googleRedirectUri, authErrorURL } = await import("../../src/server/google-auth");
const { oauthErrorMessage, GENERIC_OAUTH_ERROR, ACCOUNT_NOT_LINKED_MESSAGE } = await import("../../src/lib/oauth-errors");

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
const ID = "123456789012-h1abcdefghijklmnop.apps.googleusercontent.com";
const SECRET = "fake-H1-SECRET-MARKER-qwerty";

describe("K both-or-neither (plan §3 env.ts, R3, E4-E9)", () => {
  test("K1 id set + secret whitespace/tab/newline only -> names GOOGLE_CLIENT_SECRET only", () => {
    for (const s of [" ", "\t", "\n", "\r\n "]) {
      assert.deepEqual(parseGoogleEnv({ GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: s }), ["GOOGLE_CLIENT_SECRET"], JSON.stringify(s));
    }
  });

  test("K2 secret set + id blank -> names GOOGLE_CLIENT_ID only", () => {
    for (const id of [undefined, "", "   "]) {
      assert.deepEqual(parseGoogleEnv({ GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: SECRET }), ["GOOGLE_CLIENT_ID"]);
    }
  });

  test("K3 look-alike or wrapped client ids are rejected", () => {
    const bad = [
      `${ID}.evil.example`,
      `https://${ID}`,
      `${ID}/`,
      `"${ID}"`,
      `'${ID}'`,
      `123_abc.apps.googleusercontent.com`,
      `.apps.googleusercontent.com`,
      `123-abc.apps.googleusercontent.com\nGOOGLE_CLIENT_SECRET=x`,
      `123-abc.apps.googleusercontent.com x`,
      `123-abc.apps.googleusercontentXcom`,
    ];
    for (const id of bad) {
      assert.ok(parseGoogleEnv({ GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: SECRET }).includes("GOOGLE_CLIENT_ID"), JSON.stringify(id));
    }
  });

  test("K4 secrets with inner whitespace, quotes-only length, or under 10 chars are rejected", () => {
    for (const s of ["fake abc def ghi", "fake-a\tbcdefgh", "short", "123456789"]) {
      assert.deepEqual(parseGoogleEnv({ GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: s }), ["GOOGLE_CLIENT_SECRET"], JSON.stringify(s));
    }
  });

  test("K5 parseServerEnv and parseGoogleEnv never echo a value (names only)", () => {
    const cases = [
      { GOOGLE_CLIENT_ID: ID },
      { GOOGLE_CLIENT_SECRET: SECRET },
      { GOOGLE_CLIENT_ID: "bad-" + SECRET, GOOGLE_CLIENT_SECRET: SECRET },
      { GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: "has space " + SECRET },
    ];
    for (const c of cases) {
      const full = JSON.stringify(parseServerEnv({ ...BASE, ...c }));
      const g = JSON.stringify(parseGoogleEnv(c));
      for (const out of [full, g]) {
        assert.ok(!out.includes(SECRET), out);
        assert.ok(!out.includes(ID), out);
      }
    }
  });

  test("K6 a parsed env with Google keys only half valid never enables Google", () => {
    const r = parseServerEnv({ ...BASE, GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: "x" });
    assert.equal(r.ok, false);
    assert.deepEqual(socialProviders({}), {});
    assert.equal(isGoogleEnabled({ GOOGLE_CLIENT_ID: ID }), false);
    assert.equal(isGoogleEnabled({ GOOGLE_CLIENT_SECRET: SECRET }), false);
  });

  test("K7 redirect/error URLs stay on BETTER_AUTH_URL's origin even with odd bases", () => {
    for (const base of ["http://localhost:3000", "http://localhost:3000/", "https://clipcart-murex.vercel.app/", "https://clipcart-murex.vercel.app/some/path/"]) {
      const o = new URL(base).origin;
      assert.equal(googleRedirectUri(base), `${o}/api/auth/callback/google`);
      assert.equal(new URL(authErrorURL(base)).origin, o);
    }
  });
});

describe("K build gate (plan §3 next.config.ts, 5d: build fails when only the id is set, naming GOOGLE_CLIENT_SECRET)", () => {
  async function runBuildConfig(extra: Record<string, string | undefined>) {
    const saved = { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET };
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      const mod = await import("../../next.config");
      const { PHASE_PRODUCTION_BUILD } = await import("next/constants");
      const config = (mod.default as unknown as (p: string) => unknown);
      try {
        config(PHASE_PRODUCTION_BUILD);
        return null;
      } catch (e) {
        return e as Error;
      }
    } finally {
      if (saved.id === undefined) delete process.env.GOOGLE_CLIENT_ID;
      else process.env.GOOGLE_CLIENT_ID = saved.id;
      if (saved.secret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
      else process.env.GOOGLE_CLIENT_SECRET = saved.secret;
    }
  }

  test("K8 only the id -> build throws naming GOOGLE_CLIENT_SECRET and not the id value", async () => {
    const err = await runBuildConfig({ GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: undefined });
    assert.ok(err, "build must fail");
    assert.match(err!.message, /GOOGLE_CLIENT_SECRET/);
    assert.ok(!err!.message.includes(ID));
  });

  test("K9 only the secret -> build throws naming GOOGLE_CLIENT_ID and never prints the secret", async () => {
    const err = await runBuildConfig({ GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: SECRET });
    assert.ok(err, "build must fail");
    assert.match(err!.message, /GOOGLE_CLIENT_ID/);
    assert.ok(!err!.message.includes(SECRET));
    assert.ok(!(err!.stack ?? "").includes(SECRET));
  });

  test("K10 neither, or both valid -> build config does not throw", async () => {
    assert.equal(await runBuildConfig({ GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined }), null);
    assert.equal(await runBuildConfig({ GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: SECRET }), null);
  });
});

describe("K error allowlist (plan §3 oauth-errors.ts, C4, R7 XSS via ?error)", () => {
  test("K11 prototype keys never resolve to a function or object; they get the generic text", () => {
    for (const k of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "__defineGetter__", "prototype"]) {
      assert.equal(oauthErrorMessage(k), GENERIC_OAUTH_ERROR, k);
    }
  });

  test("K12 non-strings return null (arrays, objects, numbers, String objects, booleans)", () => {
    for (const v of [["account_not_linked"], { toString: () => "account_not_linked" }, 1, true, new String("access_denied"), null, undefined, ""]) {
      assert.equal(oauthErrorMessage(v), null, String(v));
    }
  });

  test("K13 near-miss codes (case, padding, encoding) are not treated as known codes", () => {
    for (const k of ["ACCOUNT_NOT_LINKED", " account_not_linked", "account_not_linked ", "account%5Fnot%5Flinked", "account not linked\u0000"]) {
      assert.equal(oauthErrorMessage(k), GENERIC_OAUTH_ERROR, JSON.stringify(k));
    }
    assert.equal(oauthErrorMessage("account_not_linked"), ACCOUNT_NOT_LINKED_MESSAGE);
  });

  test("K14 output never contains the input for hostile payloads", () => {
    for (const p of ["<img src=x onerror=alert(1)>", "javascript:alert(1)", "https://evil.example", "\"><svg/onload=1>", "a".repeat(10000)]) {
      const out = oauthErrorMessage(p)!;
      assert.equal(out, GENERIC_OAUTH_ERROR);
      assert.ok(!out.includes(p));
    }
  });
});
