/**
 * Helpers for the Google-on flow tests (adopted from the track G hostile round): a fake Google in the browser (consent = instant 302 back to the app with a code that
 * encodes the Google identity), test users e2e-gon-*@test.clipcart.local, SQL helpers and a contrast checker.
 */
import path from "node:path";
import fs from "node:fs";
import { test as base, expect, type Browser, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import postgres from "postgres";
import { FAKE_GOOGLE_CLIENT_SECRET, GOOGLE_BASE } from "../support/google-env";
import { RUN_ID } from "../support/run-id";

/** The Google-on test server of playwright.google.config.ts. */
export const H3_BASE = GOOGLE_BASE;
export const FAKE_ID = "000000000000-clipcarte2efake.apps.googleusercontent.com";
export const FAKE_SECRET = FAKE_GOOGLE_CLIENT_SECRET;
export const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_LOG = path.resolve(__dirname, "../../test-results/google-token-log.jsonl").replace(/\\/g, "/");
export const PASSWORD = "password123";

export const TEXT = {
  cancelled: "Google sign-in was cancelled.",
  notLinked: "This email already has a ClipCart password. Sign in with it below and we'll connect Google next.",
  expired: "That Google sign-in expired or was started in another tab. Please try again.",
  generic: "Google sign-in failed. Try again, or use email and password.",
  differentEmail: "That Google account uses a different email. Choose the Google account with the same email as your ClipCart account.",
  unableToLink: "Google could not be connected. Use a Google account with the same, verified email as your ClipCart account.",
  alreadyLinked: "That Google account is already connected to a different ClipCart account.",
  linkStartFailed: "We couldn't start connecting Google. Press Connect Google to try again.",
  emailNotVerified: "Google says this email is not verified yet. Verify it with Google, then try again.",
  providerNotFound: "Google sign-in is not available right now. Use email and password.",
  couldNotReach: "Could not reach Google sign-in. Try again, or use email and password.",
  tooMany: "Too many sign-in attempts in a short time. Wait a minute, then try again.",
};

export const h3Email = (tag = "") => `e2e-gon-${RUN_ID}-${tag}${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.clipcart.local`;
export const randomSub = () => `h3sub${Date.now()}${Math.floor(Math.random() * 1e9)}`;

export type Claims = { sub: string; email: string; email_verified?: boolean; name?: string; __token_status?: number };
export type GooglePlan =
  | { mode: "allow"; claims: Claims }
  | { mode: "cancel"; description?: string }
  | { mode: "page" }
  | { mode: "abort" };

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

/** Stubs every Google host in this context. `plan.current` decides what the fake consent screen does. */
export async function fakeGoogle(target: Page | BrowserContext, initial: GooglePlan) {
  const plan = { current: initial };
  const authorize: Request[] = [];
  await target.route(/^https:\/\/([a-z0-9-]+\.)*(google\.com|googleapis\.com|gstatic\.com)\//, async (route) => {
    const req = route.request();
    const url = req.url();
    if (!url.startsWith(AUTHORIZE)) return route.abort();
    authorize.push(req);
    const q = new URL(url).searchParams;
    const back = new URL(q.get("redirect_uri") ?? "");
    const p = plan.current;
    if (p.mode === "page") {
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Fake Google</title><h1>Fake Google</h1>" });
    }
    if (p.mode === "abort") return route.abort();
    if (p.mode === "cancel") {
      back.searchParams.set("error", "access_denied");
      if (p.description) back.searchParams.set("error_description", p.description);
    } else {
      back.searchParams.set("code", b64(p.claims));
      back.searchParams.set("scope", "email profile openid");
    }
    back.searchParams.set("state", q.get("state") ?? "");
    return route.fulfill({ status: 302, headers: { location: back.toString() } });
  });
  return { plan, authorize };
}

export async function setTheme(context: BrowserContext, theme: "light" | "dark", base = H3_BASE) {
  await context.addCookies([{ name: "clipcart-theme", value: theme, url: base }]);
  await context.addInitScript((t) => {
    try {
      localStorage.setItem("clipcart-theme", t);
    } catch {}
  }, theme);
}

/** Signs up a password user in this context (cookies land in the context, so its pages are signed in). */
export async function signUpPassword(context: BrowserContext, email: string, name = "H3 Password") {
  const res = await context.request.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name } });
  expect(res.status(), await res.text()).toBe(200);
}

let _sql: postgres.Sql | null = null;
export function sql() {
  if (!_sql) _sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2 });
  return _sql;
}
export async function endSql() {
  if (_sql) await _sql.end();
  _sql = null;
}

export async function userRow(email: string) {
  const rows = await sql()<{ id: string; email_verified: boolean; name: string }[]>`
    select id, email_verified, name from "user" where lower(email) = lower(${email})`;
  return rows;
}

export async function googleRows(userId: string) {
  return sql()<{ account_id: string; access_token: string | null }[]>`
    select account_id, access_token from account where user_id = ${userId} and provider_id = 'google'`;
}

export async function googleRowsBySub(sub: string) {
  return sql()<{ user_id: string }[]>`select user_id from account where provider_id = 'google' and account_id = ${sub}`;
}

export async function cleanupUsers(emails: string[]) {
  if (!emails.length) return;
  const { deleteTestUsers } = await import("../support/cleanup");
  // deleteTestUsers matches exact emails; Google may store them lower-cased.
  await deleteTestUsers([...new Set([...emails, ...emails.map((e) => e.toLowerCase())])]);
}

export function readTokenLog(): Array<Record<string, unknown>> {
  if (!fs.existsSync(TOKEN_LOG)) return [];
  return fs
    .readFileSync(TOKEN_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** WCAG contrast of an element's text against its effective (composited) background. */
export async function contrastOf(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const layers: string[] = [];
    for (let n: Element | null = node; n; n = n.parentElement) layers.push(getComputedStyle(n).backgroundColor);
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor === "rgba(0, 0, 0, 0)" ? "#fff" : "#fff";
    ctx.fillRect(0, 0, 1, 1);
    for (const c of layers.reverse()) {
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
    }
    const [br, bg, bb] = ctx.getImageData(0, 0, 1, 1).data;
    ctx.fillStyle = getComputedStyle(node).color;
    ctx.fillRect(0, 0, 1, 1);
    const [fr, fg, fb] = ctx.getImageData(0, 0, 1, 1).data;
    const lum = (r: number, g: number, b: number) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const a = lum(fr, fg, fb);
    const b = lum(br, bg, bb);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
}

/** True when the focused element draws a visible focus indicator (outline or ring). */
export async function hasVisibleFocus(el: Locator): Promise<boolean> {
  return el.evaluate((node) => {
    if (document.activeElement !== node) return false;
    const s = getComputedStyle(node);
    const outline = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0;
    const ring = s.boxShadow && s.boxShadow !== "none";
    return !!(outline || ring);
  });
}

/** Presses Tab until `el` is focused (max n presses). */
export async function tabTo(page: Page, el: Locator, max = 30) {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press("Tab");
    if (await el.evaluate((n) => document.activeElement === n)) return true;
  }
  return false;
}

export async function noHorizontalScroll(page: Page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
}

/** A fresh fake client IP, so Better Auth's per-IP sign-in rate limit (3 per 10 s) does not couple tests. */
export const randomIp = () =>
  `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
export const ipHeaders = (base = H3_BASE) => ({ Origin: base, "x-forwarded-for": randomIp() });

/** browser.newContext with the H3 base URL and its own fake client IP. */
export function newCtx(browser: Browser, opts: Parameters<Browser["newContext"]>[0] = {}) {
  return browser.newContext({ baseURL: H3_BASE, ...opts, extraHTTPHeaders: { ...ipHeaders(), ...(opts.extraHTTPHeaders ?? {}) } });
}

/** Playwright test whose default context also gets its own fake client IP. */
export const test = base.extend({
  context: async ({ context, baseURL }, provide) => {
    await context.setExtraHTTPHeaders(ipHeaders(baseURL ?? H3_BASE));
    await provide(context);
  },
});
export { expect };
