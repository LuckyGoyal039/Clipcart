/**
 * Helpers for the Google-off tests: e2e-goff-* users (retry on auth rate limits), a SQL handle, cleanup.
 * Everything belongs to e2e-goff-*@test.clipcart.local and cleanupH2() deletes exactly the users it created.
 */
import { expect, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deleteTestUsers } from "../support/cleanup";
import { RUN_ID } from "../support/run-id";

/** The Google-off server of playwright.config.ts (project google-off). */
export const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
export const PASSWORD = "password123";
export const GENERIC = "Google sign-in failed. Try again, or use email and password.";
export const NOT_LINKED_TEXT = "This email already has a ClipCart password. Sign in with it below and we";

let n = 0;
export function h2Email(tag: string) {
  n += 1;
  return `e2e-goff-${RUN_ID}-${tag}-${Date.now()}-${n}-${Math.floor(Math.random() * 1e6)}@test.clipcart.local`.toLowerCase();
}

const emails = new Set<string>();
const contexts: APIRequestContext[] = [];
export function track(email: string) {
  emails.add(email.toLowerCase());
}

let sqlHandle: ReturnType<typeof postgres> | null = null;
export function db() {
  if (!sqlHandle) {
    loadEnvFile();
    sqlHandle = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2 });
  }
  return sqlHandle;
}

export async function withRetry(fn: () => Promise<APIResponse>, label: string): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    const ra = Number(res.headers()["x-retry-after"] ?? res.headers()["retry-after"] ?? 5);
    await new Promise((r) => setTimeout(r, Math.min(15, Math.max(1, ra)) * 1000 + 250));
  }
  throw new Error(`${label}: still rate limited`);
}

export async function newContext(playwright: PlaywrightWorkerArgs["playwright"]) {
  const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
  contexts.push(ctx);
  return ctx;
}

export type H2User = { email: string; ctx: APIRequestContext; userId: string };

export async function signUp(playwright: PlaywrightWorkerArgs["playwright"], tag: string): Promise<H2User> {
  const email = h2Email(tag);
  track(email);
  const ctx = await newContext(playwright);
  const res = await withRetry(() => ctx.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "Hostile Two" } }), "sign-up");
  expect(res.status(), await res.text()).toBe(200);
  const [u] = await db()<{ id: string }[]>`select id from "user" where email = ${email}`;
  return { email, ctx, userId: u.id };
}

export async function accountsOf(userId: string) {
  return db()<{ provider_id: string; account_id: string }[]>`select provider_id, account_id from account where user_id = ${userId}`;
}

export async function googleRowCountForH2() {
  const [r] = await db()<{ c: number }[]>`
    select count(*)::int as c from account a join "user" u on u.id = a.user_id
    where a.provider_id = 'google' and u.email like 'e2e-goff-%@test.clipcart.local'`;
  return r.c;
}

export const pathOf = (location: string | undefined) => {
  const u = new URL(location ?? "", BASE);
  return u.pathname + u.search;
};

export const setCookie = (res: APIResponse) =>
  res
    .headersArray()
    .filter((h) => h.name.toLowerCase() === "set-cookie")
    .map((h) => h.value)
    .join("\n");

export async function cleanupH2() {
  for (const c of contexts) await c.dispose().catch(() => {});
  contexts.length = 0;
  if (emails.size) await deleteTestUsers([...emails]);
  emails.clear();
  if (sqlHandle) {
    await sqlHandle.end();
    sqlHandle = null;
  }
}
