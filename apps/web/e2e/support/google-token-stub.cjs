/* eslint-disable @typescript-eslint/no-require-imports -- preloaded with node --require, so CommonJS */
/**
 * Preloaded into the Google-on test server of playwright.google.config.ts (NODE_OPTIONS=--require) so the REAL Better Auth
 * callback runs end to end without Google. Only POST https://oauth2.googleapis.com/token is answered; every other
 * Google host throws (nothing ever reaches Google). FAKE keys only.
 *
 * The "code" the fake Google consent page sends back is base64url(JSON claims), so each test chooses the Google
 * identity (sub, email, email_verified, name). Special claim `__token_status` makes the token endpoint fail.
 * Every token call is appended (no secrets) to the file in H3_TOKEN_LOG.
 */
const fs = require("node:fs");

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const FAKE_ID = "000000000000-clipcarte2efake.apps.googleusercontent.com";
const original = globalThis.fetch;
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");

function urlOf(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input && input.url ? input.url : String(input);
}

function bodyOf(init) {
  const b = init && init.body;
  if (!b) return new URLSearchParams();
  if (b instanceof URLSearchParams) return b;
  return new URLSearchParams(String(b));
}

function log(entry) {
  const file = process.env.H3_TOKEN_LOG;
  if (!file) return;
  try {
    fs.appendFileSync(file, JSON.stringify({ at: Date.now(), ...entry }) + "\n");
  } catch {}
}

globalThis.fetch = async function stubbedFetch(input, init) {
  const url = urlOf(input);
  if (url.startsWith(TOKEN_URL)) {
    const body = bodyOf(init);
    let clientId = body.get("client_id");
    const headers = new Headers((init && init.headers) || {});
    const basic = headers.get("authorization");
    if (!clientId && basic && basic.startsWith("Basic ")) {
      clientId = decodeURIComponent(Buffer.from(basic.slice(6), "base64").toString().split(":")[0]);
    }
    const code = body.get("code") || "";
    let claims;
    try {
      claims = JSON.parse(Buffer.from(code, "base64url").toString("utf8"));
    } catch {
      claims = null;
    }
    log({
      client_id: clientId,
      redirect_uri: body.get("redirect_uri"),
      grant_type: body.get("grant_type"),
      has_code_verifier: !!body.get("code_verifier"),
      sub: claims && claims.sub,
    });
    if (clientId !== FAKE_ID) {
      return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401, headers: { "content-type": "application/json" } });
    }
    if (!claims) {
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } });
    }
    if (claims.__token_status) {
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: claims.__token_status, headers: { "content-type": "application/json" } });
    }
    const now = Math.floor(Date.now() / 1000);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- drop the control claim from the token
    const { __token_status, ...profile } = claims;
    const idToken = `${b64({ alg: "RS256", kid: "fake", typ: "JWT" })}.${b64({
      iss: "https://accounts.google.com",
      aud: FAKE_ID,
      iat: now,
      exp: now + 3600,
      ...profile,
    })}.not-signed`;
    return new Response(
      JSON.stringify({ access_token: "h3-plain-access", expires_in: 3599, token_type: "Bearer", scope: "openid email profile", id_token: idToken }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (/^https:\/\/([a-z0-9-]+\.)*(google\.com|googleapis\.com|gstatic\.com)\//.test(url)) {
    log({ refused: url.split("?")[0] });
    throw new Error(`h3 stub: refused network call to Google: ${url.split("?")[0]}`);
  }
  return original.apply(this, arguments);
};
