/**
 * Runs Better Auth's real Google redirect flow in memory: the shipped option objects (google-auth.ts), a
 * memory database, and a fake `fetch` that answers only Google's token endpoint. No network, no Postgres.
 *
 * Google's provider never verifies the id_token in the redirect flow (it got it straight from the token
 * endpoint over TLS), it only decodes it, so an unsigned token stands in for Google's answer.
 */
import assert from "node:assert/strict";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { accountOptions, authErrorURL, socialProviders, userOptions } from "../../src/server/google-auth";

export const BASE = "http://localhost:3000";
export const FAKE_GOOGLE = {
  GOOGLE_CLIENT_ID: "000000000000-clipcartnodetest.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "GOCSPX-node-test-not-a-secret",
};
export const TOKEN_URL = "https://oauth2.googleapis.com/token";

export type GoogleProfile = { sub: string; email: string; email_verified?: boolean; name?: string };
type Row = Record<string, unknown>;
export type Store = { user: Row[]; session: Row[]; account: Row[]; verification: Row[] };

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const unsignedIdToken = (p: GoogleProfile) =>
  `${b64({ alg: "RS256", kid: "fake", typ: "JWT" })}.${b64({
    iss: "https://accounts.google.com",
    aud: FAKE_GOOGLE.GOOGLE_CLIENT_ID,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    name: "Test Person",
    ...p,
  })}.not-signed`;

/** Replaces globalThis.fetch: only the token endpoint answers; anything else throws. */
export class FakeGoogle {
  calls = 0;
  profile: GoogleProfile | null = null;
  private original = globalThis.fetch;

  install() {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (url !== TOKEN_URL || method !== "POST") throw new Error(`unexpected network call: ${method} ${url}`);
      this.calls++;
      const body = new URLSearchParams(String(init?.body ?? ""));
      assert.ok(body.get("code"), "token request carries the code");
      assert.equal(body.get("client_id"), FAKE_GOOGLE.GOOGLE_CLIENT_ID);
      assert.equal(body.get("redirect_uri"), `${BASE}/api/auth/callback/google`);
      assert.ok(this.profile, "test set a Google profile");
      return new Response(
        JSON.stringify({
          access_token: "plain-access",
          expires_in: 3599,
          token_type: "Bearer",
          scope: "openid email profile",
          id_token: unsignedIdToken(this.profile),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
  }

  restore() {
    globalThis.fetch = this.original;
  }
}

export function makeAuth(opts: { google?: boolean } = {}) {
  const store: Store = { user: [], session: [], account: [], verification: [] };
  const auth = betterAuth({
    secret: "node-test-secret-0123456789abcdef0123456789",
    baseURL: BASE,
    database: memoryAdapter(store),
    emailAndPassword: { enabled: true },
    socialProviders: socialProviders(opts.google === false ? {} : FAKE_GOOGLE),
    account: accountOptions,
    user: userOptions,
    onAPIError: { errorURL: authErrorURL(BASE) },
    telemetry: { enabled: false },
    logger: { disabled: true },
  });
  return { auth, store };
}

type Auth = ReturnType<typeof makeAuth>["auth"];

/** One browser: a cookie jar plus the Origin header Better Auth's CSRF check wants. */
export class Browser {
  jar = new Map<string, string>();
  constructor(private auth: Auth) {}

  private cookieHeader() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private keep(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "";
      if (expired) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  async request(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    const headers = new Headers({ origin: BASE, cookie: this.cookieHeader() });
    if (body !== undefined) headers.set("content-type", "application/json");
    const res = await this.auth.handler(
      new Request(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    );
    this.keep(res);
    return res;
  }

  async json(method: "GET" | "POST", path: string, body?: unknown) {
    const res = await this.request(method, path, body);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  signUp(email: string, password = "password-123") {
    return this.json("POST", "/api/auth/sign-up/email", { email, password, name: "Test" });
  }

  signIn(email: string, password = "password-123") {
    return this.json("POST", "/api/auth/sign-in/email", { email, password });
  }

  async session(): Promise<{ user: { id: string; email: string; emailVerified: boolean } } | null> {
    return (await this.json("GET", "/api/auth/get-session")).body;
  }

  /** Starts "Continue with Google"; returns Google's authorize URL. */
  async startSocial(): Promise<URL> {
    const r = await this.json("POST", "/api/auth/sign-in/social", {
      provider: "google",
      callbackURL: "/create",
      errorCallbackURL: "/sign-in",
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return new URL(r.body.url);
  }

  /** Starts "Connect Google" from a signed-in session; returns Google's authorize URL. */
  async startLink(): Promise<URL> {
    const r = await this.json("POST", "/api/auth/link-social", {
      provider: "google",
      callbackURL: "/connect-google",
      errorCallbackURL: "/connect-google",
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return new URL(r.body.url);
  }

  /** Google redirects back to us; returns the Location we send the browser to (path + query). */
  async finish(query: Record<string, string>): Promise<string> {
    const res = await this.request("GET", `/api/auth/callback/google?${new URLSearchParams(query)}`);
    assert.equal(res.status, 302, `callback status ${res.status}`);
    const loc = res.headers.get("location") ?? "";
    const u = new URL(loc, BASE);
    assert.equal(u.origin, BASE, "callback never redirects off-site");
    return u.pathname + u.search;
  }
}

export const stateOf = (authorizeUrl: URL) => authorizeUrl.searchParams.get("state") ?? "";
