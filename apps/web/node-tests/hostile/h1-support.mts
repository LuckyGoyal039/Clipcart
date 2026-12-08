/**
 * Hostile tester 1: a copy-and-extend of node-tests/support/google-harness.mts.
 * Same shipped option objects (google-auth.ts), memory DB, fake token endpoint; plus a browser whose
 * Origin/Referer/Sec-Fetch headers and cookies an attacker can control, and a log capture.
 */
import assert from "node:assert/strict";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { accountOptions, authErrorURL, socialProviders, userOptions } from "../../src/server/google-auth";

export const BASE = "http://localhost:3000";
export const FAKE = {
  GOOGLE_CLIENT_ID: "000000000000-clipcarthostile1.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "fake-hostile1-SECRET-MARKER-zz9",
};
export const AUTH_SECRET = "hostile1-better-auth-secret-0123456789abcdef";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const PLAIN_ACCESS = "plain-access-TOKEN-MARKER-h1";

export type Profile = { sub: string; email?: string; email_verified?: boolean | string; name?: string };
type Row = Record<string, unknown>;
export type Store = { user: Row[]; session: Row[]; account: Row[]; verification: Row[] };

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
export const unsignedIdToken = (p: Profile, aud = FAKE.GOOGLE_CLIENT_ID) =>
  `${b64({ alg: "RS256", kid: "fake", typ: "JWT" })}.${b64({
    iss: "https://accounts.google.com",
    aud,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    name: "Test Person",
    ...p,
  })}.not-signed`;

export class FakeGoogle {
  calls = 0;
  bodies: URLSearchParams[] = [];
  profile: Profile | null = null;
  private original = globalThis.fetch;

  install() {
    this.original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (url !== TOKEN_URL || method !== "POST") throw new Error(`unexpected network call: ${method} ${url}`);
      this.calls++;
      const body = new URLSearchParams(String(init?.body ?? ""));
      this.bodies.push(body);
      assert.ok(this.profile, "test set a Google profile");
      return new Response(
        JSON.stringify({
          access_token: PLAIN_ACCESS,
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

export type Logged = string[];

export function makeAuth(opts: { google?: boolean; log?: Logged } = {}) {
  const store: Store = { user: [], session: [], account: [], verification: [] };
  const log = opts.log;
  const auth = betterAuth({
    secret: AUTH_SECRET,
    baseURL: BASE,
    database: memoryAdapter(store),
    emailAndPassword: { enabled: true },
    socialProviders: socialProviders(opts.google === false ? {} : FAKE),
    account: accountOptions,
    user: userOptions,
    onAPIError: { errorURL: authErrorURL(BASE) },
    telemetry: { enabled: false },
    logger: log
      ? {
          level: "debug",
          log: (level: string, message: string, ...args: unknown[]) => {
            log.push(`${level} ${message} ${args.map((a) => safeString(a)).join(" ")}`);
          },
        }
      : { disabled: true },
  });
  return { auth, store };
}

function safeString(a: unknown): string {
  if (a instanceof Error) return `${a.name}: ${a.message} ${a.stack ?? ""} ${safeString((a as { cause?: unknown }).cause ?? "")}`;
  try {
    return typeof a === "string" ? a : JSON.stringify(a);
  } catch {
    return String(a);
  }
}

export type Auth = ReturnType<typeof makeAuth>["auth"];

export type Headers2 = Record<string, string | null>;

/** One browser. `headers` overrides (null removes) the default Origin. */
export class Browser {
  jar = new Map<string, string>();
  locations: string[] = [];
  setCookies: string[] = [];
  constructor(private auth: Auth) {}

  cookieHeader() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private keep(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      this.setCookies.push(line);
      const [pair, ...attrs] = line.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "";
      if (expired) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  async request(method: "GET" | "POST", path: string, body?: unknown, extra: Headers2 = {}, contentType = "application/json"): Promise<Response> {
    const headers = new Headers({ origin: BASE });
    const cookie = this.cookieHeader();
    if (cookie) headers.set("cookie", cookie);
    if (body !== undefined) headers.set("content-type", contentType);
    for (const [k, v] of Object.entries(extra)) {
      if (v === null) headers.delete(k);
      else headers.set(k, v);
    }
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const res = await this.auth.handler(new Request(`${BASE}${path}`, { method, headers, body: payload }));
    this.keep(res);
    const loc = res.headers.get("location");
    if (loc) this.locations.push(loc);
    return res;
  }

  async json(method: "GET" | "POST", path: string, body?: unknown, extra: Headers2 = {}) {
    const res = await this.request(method, path, body, extra);
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON bodies of many shapes, read loosely by the tests
    return { status: res.status, body: parsed as any, text };
  }

  signUp(email: string, password = "password-123") {
    return this.json("POST", "/api/auth/sign-up/email", { email, password, name: "Test" });
  }

  signIn(email: string, password = "password-123") {
    return this.json("POST", "/api/auth/sign-in/email", { email, password });
  }

  signOut() {
    return this.json("POST", "/api/auth/sign-out", {});
  }

  async session(): Promise<{ user: { id: string; email: string; emailVerified: boolean }; session: { token: string } } | null> {
    return (await this.json("GET", "/api/auth/get-session")).body;
  }

  async startSocial(body: Record<string, unknown> = {}): Promise<URL> {
    const r = await this.json("POST", "/api/auth/sign-in/social", {
      provider: "google",
      callbackURL: "/create",
      errorCallbackURL: "/sign-in",
      ...body,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return new URL(r.body.url);
  }

  async startLink(body: Record<string, unknown> = {}): Promise<URL> {
    const r = await this.json("POST", "/api/auth/link-social", {
      provider: "google",
      callbackURL: "/connect-google",
      errorCallbackURL: "/connect-google",
      ...body,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return new URL(r.body.url);
  }

  /** Callback; returns {status, location (absolute), path}. Never asserts. */
  async callback(query: Record<string, string>, method: "GET" | "POST" = "GET") {
    const qs = new URLSearchParams(query).toString();
    const res =
      method === "GET"
        ? await this.request("GET", `/api/auth/callback/google?${qs}`)
        : await this.request("POST", `/api/auth/callback/google`, qs, {}, "application/x-www-form-urlencoded");
    const location = res.headers.get("location") ?? "";
    const u = location ? new URL(location, BASE) : null;
    return { status: res.status, location, origin: u?.origin ?? "", path: u ? u.pathname + u.search : "", setCookie: res.headers.getSetCookie() };
  }

  /** Same as the shipped harness: asserts a same-origin 302 and returns path+query. */
  async finish(query: Record<string, string>): Promise<string> {
    const r = await this.callback(query);
    assert.equal(r.status, 302, `callback status ${r.status}`);
    assert.equal(r.origin, BASE, `callback never redirects off-site: ${r.location}`);
    return r.path;
  }

  sessionCookie(): string | undefined {
    for (const [k, v] of this.jar) if (k.endsWith("session_token")) return v;
    return undefined;
  }
}

export const stateOf = (authorizeUrl: URL) => authorizeUrl.searchParams.get("state") ?? "";
export const googleRows = (store: Store) => store.account.filter((a) => a.providerId === "google");
export const userByEmail = (store: Store, email: string) => store.user.find((u) => u.email === email.toLowerCase());
