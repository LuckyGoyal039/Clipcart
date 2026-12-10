/**
 * Helpers for the "Google-only user deletes the account" tests: test users e2e-gdel-*@test.clipcart.local, a way
 * to turn a fresh sign-up into a Google-only account (a google account row, no password row, as "Continue with
 * Google" makes it) and to age a user's sessions. Cleanup is by exact email (deleteTestUsers).
 */
import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type APIResponse } from "@playwright/test";
import { TEST_EMAIL_DOMAIN } from "./cleanup";
import { withSql } from "./account-seed";
import { RUN_ID } from "./run-id";

export const GDEL_PASSWORD = "password123";

let n = 0;
export const gdelEmail = (tag: string) =>
  `e2e-gdel-${RUN_ID}-${tag}-${Date.now()}-${++n}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`.toLowerCase();

/** A fresh fake client IP per context, so Better Auth's per-IP sign-up limit does not couple tests. */
export const randomIp = () =>
  `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;

export async function withRetry(fn: () => Promise<APIResponse>): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("still rate limited");
}

/** Signs up a password user in `ctx` (its cookies are the new, fresh session). Returns the user id. */
export async function signUpIn(ctx: APIRequestContext, email: string, name = "Gdel Tester"): Promise<string> {
  const res = await withRetry(() => ctx.post("/api/auth/sign-up/email", { data: { email, password: GDEL_PASSWORD, name } }));
  expect(res.status(), await res.text()).toBe(200);
  return withSql(async (sql) => {
    const [u] = await sql<{ id: string }[]>`select id from "user" where email = ${email}`;
    if (!u) throw new Error(`no user ${email}`);
    return u.id;
  });
}

/** Adds a Google account row (a fake sub) to the user. */
export async function addGoogleRow(userId: string, sub = `e2e-gdel-sub-${randomUUID()}`): Promise<string> {
  await withSql(
    (sql) => sql`
      insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
      values (${`e2e-gdel-${randomUUID()}`}, ${sub}, 'google', ${userId}, now(), now())`,
  );
  return sub;
}

/** Makes the user Google-only: removes the password row and adds a Google row (what "Continue with Google" creates). */
export async function makeGoogleOnly(userId: string): Promise<void> {
  await withSql((sql) => sql`delete from account where user_id = ${userId} and provider_id = 'credential'`);
  await addGoogleRow(userId);
}

/** Moves every session of the user `minutes` into the past (as if the sign-in happened then). */
export async function ageSessions(userId: string, minutes: number): Promise<void> {
  await withSql((sql) => sql`update session set created_at = now() - make_interval(mins => ${minutes}) where user_id = ${userId}`);
}

export async function sessionCreatedAt(userId: string): Promise<Date[]> {
  return withSql(async (sql) => (await sql<{ created_at: Date }[]>`select created_at from session where user_id = ${userId}`).map((r) => r.created_at));
}

/** Rows that still point at the user: user, account and session. */
export async function userRows(userId: string): Promise<{ user: number; account: number; session: number }> {
  return withSql(async (sql) => {
    const [u] = await sql<{ n: number }[]>`select count(*)::int as n from "user" where id = ${userId}`;
    const [a] = await sql<{ n: number }[]>`select count(*)::int as n from account where user_id = ${userId}`;
    const [s] = await sql<{ n: number }[]>`select count(*)::int as n from session where user_id = ${userId}`;
    return { user: u.n, account: a.n, session: s.n };
  });
}
