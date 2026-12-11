/** (Adopted from the hostile test round, tester 2.) Shared helpers for hostile tester 2: users, themes, direct-SQL state changes (no jobs, no GPU). */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { presignPut } from "../../src/server/storage";
import { FIXTURE, signUp } from "../support/flow";
import { TEST_EMAIL_DOMAIN } from "../support/cleanup";
import { addReferencePhoto, userIdByEmail } from "../support/seed";
import { RUN_ID } from "../support/run-id";
import { s3Failure } from "../support/s3-error";

export const PAGE_LOAD = 60_000;
export const MAX_SEED = Number.MAX_SAFE_INTEGER;
export type Theme = "light" | "dark";
export const THEMES: Theme[] = ["light", "dark"];

export const h2Email = (tag: string) => `e2e-h2-${RUN_ID}-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`;

type Sql = ReturnType<typeof postgres>;
export async function withSql<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
  loadEnvFile();
  const sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

let bytes: Buffer | null = null;
export async function putFixture(key: string) {
  bytes ??= fs.readFileSync(FIXTURE);
  const url = await presignPut(key, "image/webp");
  const res = await fetch(url, { method: "PUT", body: new Uint8Array(bytes), headers: { "Content-Type": "image/webp" } });
  if (!res.ok) throw new Error(`upload failed: ${await s3Failure(res)} (key ${key})`);
}

/** Signs a user up through the UI and returns a logged-in context plus ids. */
export async function newUser(browser: Browser, baseURL: string, tag: string, characters: string[], email = h2Email(tag)) {
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  await signUp(page, email);
  const userId = await userIdByEmail(email);
  const chars: string[] = [];
  for (const name of characters) {
    const res = await page.request.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } });
    expect(res.status()).toBe(201);
    const id = (await res.json()).id as string;
    await addReferencePhoto(userId, id);
    chars.push(id);
  }
  const state = await ctx.storageState();
  await ctx.close();
  return { email, userId, chars, state };
}

export async function themedContext(browser: Browser, baseURL: string, state: Awaited<ReturnType<typeof newUser>>["state"], theme: Theme): Promise<BrowserContext> {
  const ctx = await browser.newContext({ baseURL, storageState: state });
  await ctx.addCookies([{ name: "clipcart-theme", value: theme, url: baseURL }]);
  await ctx.addInitScript((v) => localStorage.setItem("clipcart-theme", v), theme);
  return ctx;
}

export async function assertTheme(page: Page, theme: Theme) {
  if (theme === "dark") await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  else await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
}

export async function openCharacter(page: Page, charId: string, theme?: Theme) {
  await page.goto(`/characters/${charId}`);
  if (theme) await assertTheme(page, theme);
  await expect(page.getByTestId("composer")).toBeVisible({ timeout: PAGE_LOAD });
}

export const card = (page: Page, id: string) => page.locator(`[data-testid="generation-card"][data-generation-id="${id}"]`);
export const css = (l: Locator, prop: string) => l.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);

/** Resolves once the element's running CSS transitions and animations have finished (computed colours are final). */
export const transitionsDone = (l: Locator) =>
  l.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => undefined));

/** One day before the current UTC day start: shown in feeds but outside today's cap. */
export const YESTERDAY = () => new Date(Date.now() - 36 * 3600_000);

/** Adds one image row (and uploads its two objects) to an existing generation. */
export async function addImage(userId: string, charId: string, genId: string, position: number, arcface: number | null, seed = 1000) {
  const key = `u/${userId}/c/${charId}/gen/${genId}/${position}.webp`;
  const thumb = `u/${userId}/c/${charId}/gen/${genId}/${position}-thumb.webp`;
  await putFixture(key);
  await putFixture(thumb);
  await withSql(
    (sql) => sql`insert into generation_images
        (generation_id, position, seed, storage_key, thumb_key, width, height, face_detected, arcface_score)
      values (${genId}, ${position}, ${seed + position}, ${key}, ${thumb}, 768, 768, ${arcface !== null}, ${arcface})`,
  );
}

export async function setGen(
  genId: string,
  p: { status?: string; stage?: string; progress?: number; errorCode?: string | null; errorMessage?: string | null },
) {
  await withSql(async (sql) => {
    const [g] = await sql<{ status: string; stage: string; progress: number; error_code: string | null; error_message: string | null }[]>`
      select status, stage, progress, error_code, error_message from generations where id = ${genId}`;
    const status = p.status ?? g.status;
    const done = ["succeeded", "failed", "canceled"].includes(status);
    await sql`update generations set status = ${status}, stage = ${p.stage ?? g.stage}, progress = ${p.progress ?? g.progress},
      error_code = ${p.errorCode === undefined ? g.error_code : p.errorCode},
      error_message = ${p.errorMessage === undefined ? g.error_message : p.errorMessage},
      started_at = coalesce(started_at, now()),
      completed_at = ${done ? sql`now()` : null}, updated_at = now()
      where id = ${genId}`;
  });
}

export async function countGenerations(userId: string): Promise<number> {
  return withSql(async (sql) => {
    const [r] = await sql<{ n: number }[]>`select count(*)::int as n from generations where user_id = ${userId}`;
    return r.n;
  });
}

export const uuid = () => randomUUID();

/** Collects uncaught page errors and console errors (ignores aborted image loads). */
export function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  return errors;
}
