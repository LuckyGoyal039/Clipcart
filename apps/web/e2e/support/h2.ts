/** (Adopted from the hostile round.)
 * Helpers for hostile tester 2. Every user is e2e-h2-<tag>-<unique>@test.clipcart.local and is cleaned up by exact
 * email. Every seeded job is either scheduled a day ahead (status waiting) or already "running" under a fake
 * locked_by, so the live GPU worker / analyzer can never claim it.
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { countPrefix as storageCount, deleteObject, headObject, presignPut } from "../../src/server/storage";
import { deleteTestUsers } from "./cleanup";
import { FIXTURE } from "./flow";
import { addReferencePhoto, seedGeneration } from "./seed";
import { RUN_ID } from "./run-id";
import { s3Failure } from "./s3-error";

export const PW = "password123";
export const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000"; // same default as playwright.config.ts
export const FAKE_WORKER = "e2e-h2-fakehost:4242";
type Sql = ReturnType<typeof postgres>;
type PW_ = PlaywrightWorkerArgs["playwright"];

let handle: Sql | null = null;
export function db(): Sql {
  if (!handle) {
    loadEnvFile();
    handle = postgres(process.env.DATABASE_URL!, { prepare: false, max: 4, onnotice: () => {} });
  }
  return handle;
}

/** A second, independent connection (to hold row locks while the app runs). */
export function rawSql(): Sql {
  loadEnvFile();
  return postgres(process.env.DATABASE_URL!, { prepare: false, max: 1, onnotice: () => {} });
}

const emails = new Set<string>();
const strayKeys = new Set<string>();
let n = 0;
export function h2Email(tag: string) {
  n += 1;
  const e = `e2e-h2-${RUN_ID}-${tag}-${Date.now()}-${n}-${Math.floor(Math.random() * 1e6)}@test.clipcart.local`.toLowerCase();
  emails.add(e);
  return e;
}
export const trackKey = (k: string) => strayKeys.add(k);

export async function cleanupAll() {
  const list = [...emails].filter((e) => e.startsWith("e2e-h2-") && e.endsWith("@test.clipcart.local"));
  if (list.length) await deleteTestUsers(list);
  // deleteTestUsers only retires waiting jobs; drop our fake-worker "running" jobs whose owner rows are gone, so the
  // laptop sweeper never resets them back to waiting for the live worker.
  await db()`delete from jobs where locked_by = ${FAKE_WORKER}
     and not exists (select 1 from generations g where g.id::text = jobs.payload->>'generationId')
     and not exists (select 1 from characters c where c.id::text = jobs.payload->>'characterId')`;
  loadEnvFile();
  for (const k of strayKeys) await deleteObject(k).catch(() => {});
  emails.clear();
  strayKeys.clear();
  if (handle) {
    await handle.end();
    handle = null;
  }
}

export async function retry429(fn: () => Promise<APIResponse>): Promise<APIResponse> {
  for (let i = 0; i < 80; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    const ra = Number(res.headers()["x-retry-after"] ?? res.headers()["retry-after"] ?? 4);
    await new Promise((r) => setTimeout(r, Math.min(15, Math.max(1, ra)) * 1000 + Math.random() * 1000));
  }
  throw new Error("still rate limited");
}

export type U = { email: string; userId: string; ctx: APIRequestContext; password: string };

export async function signUp(playwright: PW_, tag: string, password = PW, email = h2Email(tag)): Promise<U> {
  emails.add(email);
  const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
  const res = await retry429(() => ctx.post("/api/auth/sign-up/email", { data: { email, password, name: "H2 Tester" } }));
  expect(res.status(), await res.text()).toBe(200);
  const [u] = await db()<{ id: string }[]>`select id from "user" where email = ${email}`;
  return { email, userId: u.id, ctx, password };
}

export async function signIn(playwright: PW_, email: string, password = PW): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
  const res = await retry429(() => ctx.post("/api/auth/sign-in/email", { data: { email, password } }));
  expect(res.status(), await res.text()).toBe(200);
  return ctx;
}

export const delAccount = (ctx: APIRequestContext, data: unknown, headers?: Record<string, string>) =>
  ctx.delete("/api/v1/account", { data: data as object, headers });

export async function newCharacter(u: U, name = "H2 Char"): Promise<string> {
  const res = await retry429(() => u.ctx.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } }));
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

let bytes: Buffer | null = null;
export async function putObject(key: string): Promise<void> {
  loadEnvFile();
  bytes ??= fs.readFileSync(FIXTURE);
  const url = await presignPut(key, "image/webp");
  let last = "";
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url, { method: "PUT", body: new Uint8Array(bytes), headers: { "Content-Type": "image/webp" } });
    if (res.ok) return;
    last = await s3Failure(res);
    await new Promise((r) => setTimeout(r, 500 * (i + 1)));
  }
  throw new Error(`upload failed: ${last} (key ${key})`);
}

export async function exists(key: string): Promise<boolean> {
  loadEnvFile();
  return (await headObject(key)) !== null;
}

export async function countPrefix(prefix: string): Promise<number> {
  loadEnvFile();
  return storageCount(prefix);
}

export async function expectProblem(res: APIResponse, status: number, code: string) {
  expect(res.status(), await res.text()).toBe(status);
  expect(res.headers()["content-type"]).toContain("application/problem+json");
  const body = await res.json();
  expect(body.status).toBe(status);
  expect(body.code).toBe(code);
  expect(body.requestId).toMatch(/^req_/);
  return body;
}

export type Seed = { chars: string[]; gens: string[]; photos: string[]; jobs: string[]; objects: number };

export async function insertJob(
  type: "generate" | "analyze_photos",
  payload: Record<string, unknown>,
  o: { status?: "waiting" | "running" | "done" | "failed"; lockedBy?: string } = {},
): Promise<string> {
  const status = o.status ?? "waiting";
  const running = status === "running";
  const [j] = await db()<{ id: string }[]>`
    insert into jobs (type, status, payload, run_after, locked_by, locked_at, attempts, finished_at)
    values (${type}, ${status}, ${db().json(payload as never)}, now() + interval '1 day',
            ${running ? (o.lockedBy ?? FAKE_WORKER) : null}, ${running ? new Date() : null}, ${running ? 1 : 0},
            ${status === "done" || status === "failed" ? new Date() : null})
    returning id`;
  return j.id;
}

/**
 * One character with an accepted photo (1 object), a succeeded generation with 1 image (+thumb = 2 objects) and
 * a queued generation with a waiting generate job a day ahead, plus an analyze_photos job a day ahead.
 */
export async function seedSmall(u: U): Promise<Seed> {
  const c = await newCharacter(u);
  const p = await addReferencePhoto(u.userId, c);
  const done = await seedGeneration(u.userId, c, { status: "succeeded", numImages: 1, images: [{ position: 0, arcface: 0.5 }] });
  const queued = await seedGeneration(u.userId, c, { status: "queued" });
  const j1 = await insertJob("generate", { generationId: queued.id });
  const j2 = await insertJob("analyze_photos", { characterId: c });
  return { chars: [c], gens: [done.id, queued.id], photos: [p], jobs: [j1, j2], objects: 3 };
}

export type Snap = { user: number; sessions: number; accounts: number; chars: number; gens: number; jobs: number; objects: number };
export async function snapshot(u: U, s?: Seed): Promise<Snap> {
  const sql = db();
  const [r] = await sql<Omit<Snap, "jobs" | "objects">[]>`
    select (select count(*)::int from "user" where id = ${u.userId}) as user,
           (select count(*)::int from session where user_id = ${u.userId}) as sessions,
           (select count(*)::int from account where user_id = ${u.userId}) as accounts,
           (select count(*)::int from characters where user_id = ${u.userId}) as chars,
           (select count(*)::int from generations where user_id = ${u.userId}) as gens`;
  const jobs = s?.jobs.length
    ? (await sql<{ n: number }[]>`select count(*)::int as n from jobs where id in ${sql(s.jobs)}`)[0].n
    : 0;
  return { ...r, jobs, objects: await countPrefix(`u/${u.userId}/`) };
}

/** Rows left anywhere that point at the user, its characters or its generations (information_schema driven). */
export async function residue(userId: string, s: { chars: string[]; gens: string[] }): Promise<Record<string, number>> {
  const sql = db();
  const cols = await sql<{ table_name: string; column_name: string }[]>`
    select table_name, column_name from information_schema.columns
     where table_schema = 'public' and column_name in ('user_id', 'character_id', 'generation_id')`;
  const out: Record<string, number> = {};
  for (const c of cols) {
    const ids = c.column_name === "user_id" ? [userId] : c.column_name === "character_id" ? s.chars : s.gens;
    if (!ids.length) continue;
    const [r] = await sql<{ n: number }[]>`
      select count(*)::int as n from ${sql(c.table_name)} where ${sql(c.column_name)}::text in ${sql(ids)}`;
    out[`${c.table_name}.${c.column_name}`] = r.n;
  }
  for (const id of [userId, ...s.chars, ...s.gens]) {
    const [j] = await sql<{ n: number }[]>`select count(*)::int as n from jobs where payload::text like ${"%" + id + "%"}`;
    out[`jobs~${id}`] = j.n;
  }
  for (const t of ["user:id", "session:user_id", "account:user_id"]) {
    const [tbl, col] = t.split(":");
    const [r] = await sql<{ n: number }[]>`select count(*)::int as n from ${sql(tbl)} where ${sql(col)} = ${userId}`;
    out[t] = r.n;
  }
  return out;
}

export function expectNoResidue(left: Record<string, number>) {
  for (const [where, n] of Object.entries(left)) expect(n, where).toBe(0);
}

export const setCookies = (res: APIResponse) =>
  res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);

export const newId = () => randomUUID();
