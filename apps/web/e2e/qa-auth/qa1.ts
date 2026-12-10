/** (Adopted from hostile QA round 1: auth, security and the account.)
 * Helpers. Every user is e2e-qa1-<tag>-<unique>@test.clipcart.local and is removed by exact email (never LIKE).
 * Seeded generations have no job row, so no worker can ever pick them up.
 */
import { expect, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deletePrefix, headObject } from "../../src/server/storage";
import { addReferencePhoto, seedGeneration } from "../support/seed";
import { RUN_ID } from "../support/run-id";

export const PW = "password123";
export const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
export const EVIL = "https://evil.example";
export const CONSENT = { accepted: true, version: "2026-12-v1" };
type PW_ = PlaywrightWorkerArgs["playwright"];
type Sql = ReturnType<typeof postgres>;

let handle: Sql | null = null;
export function db(): Sql {
  if (!handle) {
    loadEnvFile();
    handle = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2, onnotice: () => {} });
  }
  return handle;
}

const emails = new Set<string>();
let n = 0;
export function qa1Email(tag: string): string {
  n += 1;
  const e = `e2e-qa1-${RUN_ID}-${tag}-${Date.now()}-${n}-${Math.floor(Math.random() * 1e6)}@test.clipcart.local`.toLowerCase();
  emails.add(e);
  return e;
}
/** Track an address created some other way (it is removed with the rest). */
export const track = (email: string) => emails.add(email.toLowerCase());

/** Removes every tracked user by exact email, with their jobs and files, and checks none is left. */
export async function cleanupAll(): Promise<void> {
  const list = [...emails].filter((e) => e.startsWith("e2e-qa1-") && e.endsWith("@test.clipcart.local"));
  if (list.length) {
    const sql = db();
    const users = await sql<{ id: string }[]>`select id from "user" where email in ${sql(list)}`;
    const ids = users.map((u) => u.id);
    if (ids.length) {
      await sql`delete from jobs where payload->>'generationId' in (select id::text from generations where user_id in ${sql(ids)})
                   or payload->>'characterId' in (select id::text from characters where user_id in ${sql(ids)})`;
      loadEnvFile();
      for (const id of ids) await deletePrefix(`u/${id}/`);
      await sql`delete from "user" where id in ${sql(ids)}`;
    }
    const [left] = await sql<{ n: number }[]>`select count(*)::int as n from "user" where email in ${sql(list)}`;
    expect(left.n, "qa1 test users left behind").toBe(0);
  }
  emails.clear();
  if (handle) {
    await handle.end();
    handle = null;
  }
}

export type U = { email: string; userId: string; ctx: APIRequestContext };

export async function newContext(playwright: PW_, headers: Record<string, string> = { Origin: BASE }) {
  return playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: headers });
}

export async function signUp(playwright: PW_, tag: string, email = qa1Email(tag)): Promise<U> {
  track(email);
  const ctx = await newContext(playwright);
  const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: PW, name: "QA1 Tester" } });
  expect(res.status(), await res.text()).toBe(200);
  const [u] = await db()<{ id: string }[]>`select id from "user" where email = ${email}`;
  return { email, userId: u.id, ctx };
}

export async function newCharacter(u: U, name = `QA1 ${Date.now()}-${Math.random()}`): Promise<string> {
  const res = await u.ctx.post("/api/v1/characters", { data: { name, consent: CONSENT } });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

export type Owned = { charId: string; photoId: string; doneGen: string; queuedGen: string; keys: string[] };

/** One character with an accepted photo, a succeeded generation with one image and a queued one (no job). */
export async function seedOwned(u: U): Promise<Owned> {
  const charId = await newCharacter(u, "QA1 Owned");
  const photoId = await addReferencePhoto(u.userId, charId);
  const done = await seedGeneration(u.userId, charId, { status: "succeeded", numImages: 1, images: [{ position: 0, arcface: 0.6 }] });
  const queued = await seedGeneration(u.userId, charId, { status: "queued" });
  const keys = [
    `u/${u.userId}/c/${charId}/photos/${photoId}.webp`,
    `u/${u.userId}/c/${charId}/gen/${done.id}/0.webp`,
    `u/${u.userId}/c/${charId}/gen/${done.id}/0-thumb.webp`,
  ];
  return { charId, photoId, doneGen: done.id, queuedGen: queued.id, keys };
}

export async function exists(key: string): Promise<boolean> {
  loadEnvFile();
  return (await headObject(key)) !== null;
}

export async function expectProblem(res: APIResponse, status: number, code: string) {
  const text = await res.text();
  expect(res.status(), text).toBe(status);
  expect(res.headers()["content-type"]).toContain("application/problem+json");
  const body = JSON.parse(text);
  expect(body).toMatchObject({ status, code });
  expect(body.requestId).toEqual(expect.any(String));
  return body;
}

export const setCookies = (res: APIResponse) =>
  res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);

/** Error bodies never carry stack traces, file paths, SQL or driver text. */
export function expectNoInternals(text: string) {
  for (const bad of [/\bat\s+\S+\s+\(/, /node_modules/, /[A-Za-z]:\\/, /\/src\//, /\bselect\b.*\bfrom\b/i, /postgres/i, /drizzle/i, /stack/i]) {
    expect(text, `leaks ${bad}`).not.toMatch(bad);
  }
}
