/** (Adopted from the hostile round, tester 3.) Helpers: e2e-h3i-* users (deleted by exact email), themes, colours.
 * It writes no heartbeat rows: the badge tests stub the endpoint. */
import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deleteTestUsers, TEST_EMAIL_DOMAIN } from "../support/cleanup";
import { RUN_ID } from "../support/run-id";

export const PASSWORD = "password123";
export const PAGE_LOAD = 60_000;
export type Theme = "light" | "dark";
export const THEMES: Theme[] = ["light", "dark"];

export const h3Email = (tag: string) => `e2e-h3i-${RUN_ID}-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`;
const created: string[] = [];

type Sql = ReturnType<typeof postgres>;
export async function withSql<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
  loadEnvFile();
  const sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 1, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

export type U = { email: string; state: Awaited<ReturnType<BrowserContext["storageState"]>> };

export async function newUser(browser: Browser, baseURL: string, tag: string): Promise<U> {
  const email = h3Email(tag);
  created.push(email);
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  // Sign-up is rate limited per IP (shared with other testers): retry with a pause on "Too many requests".
  for (let attempt = 1; ; attempt++) {
    await page.goto("/sign-up");
    await page.getByTestId("auth-name").fill("E2E Tester");
    await page.getByTestId("auth-email").fill(email);
    await page.getByTestId("auth-password").fill(PASSWORD);
    await page.getByTestId("auth-submit").click();
    const ok = await page
      .waitForURL("**/create", { timeout: 20_000 })
      .then(() => true)
      .catch(() => false);
    if (ok) break;
    if (attempt >= 8) throw new Error("sign-up kept failing for " + email);
    await page.waitForTimeout(15_000);
  }
  const state = await ctx.storageState();
  await ctx.close();
  return { email, state };
}

export async function cleanupUsers() {
  const mine = created.splice(0);
  if (mine.length) await deleteTestUsers(mine);
}

export async function userExists(email: string): Promise<boolean> {
  return withSql(async (sql) => (await sql`select 1 from "user" where email = ${email}`).length > 0);
}

export async function themedContext(browser: Browser, baseURL: string, state: U["state"] | undefined, theme: Theme, viewport?: { width: number; height: number }) {
  const ctx = await browser.newContext({ baseURL, storageState: state, ...(viewport ? { viewport } : {}) });
  await ctx.addCookies([{ name: "clipcart-theme", value: theme, url: baseURL }]);
  await ctx.addInitScript((v) => {
    try {
      localStorage.setItem("clipcart-theme", v);
    } catch {}
  }, theme);
  return ctx;
}

export async function assertTheme(page: Page, theme: Theme) {
  if (theme === "dark") await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  else await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
}

/** Relative luminance contrast between two computed CSS colors (rgb/rgba; alpha composited on `under`). */
export function contrast(fg: number[], bg: number[]): number {
  const lum = (c: number[]) => {
    const [r, g, b] = c.slice(0, 3).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const a = lum(fg);
  const b = lum(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Text color and effective (composited) background of an element, walking up the tree for backgrounds. */
export async function colorsOf(page: Page, selector: string): Promise<{ fg: number[]; bg: number[] }> {
  return page.locator(selector).first().evaluate((el) => {
    const parse = (s: string): number[] => {
      // rgb(), rgba(), or color(srgb r g b / a)
      const m = s.match(/rgba?\(([^)]+)\)/);
      if (m) {
        const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
        return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
      }
      const c = s.match(/color\(srgb ([^)]+)\)/);
      if (c) {
        const p = c[1].split(/[\s/]+/).filter(Boolean).map(Number);
        return [p[0] * 255, p[1] * 255, p[2] * 255, p.length > 3 ? p[3] : 1];
      }
      const o = document.createElement("canvas").getContext("2d")!;
      o.fillStyle = s;
      o.fillRect(0, 0, 1, 1);
      const d = o.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    const layers: number[][] = [];
    let n: Element | null = el;
    while (n) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
      n = n.parentElement;
    }
    // composite from the bottom up, starting on white if nothing opaque was found
    let base = [255, 255, 255];
    for (const l of layers.reverse()) base = base.map((v, i) => l[i] * l[3] + v * (1 - l[3]));
    const f = parse(getComputedStyle(el).color);
    const fg = base.map((v, i) => f[i] * f[3] + v * (1 - f[3]));
    return { fg, bg: base };
  });
}
