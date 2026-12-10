/**
 * Seeds for the account-deletion tests: a test user (e2e-del-*@test.clipcart.local) with a bit of everything it can
 * own, real stored objects included. Every job it gets is scheduled a day ahead, so no live worker (laptop, Modal or
 * the photo analyzer) can claim it while the test runs. countPrefix/putObject talk to the real bucket, but only under
 * the test user's own u/{userId}/ prefix.
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { countPrefix as storageCount, presignPut } from "../../src/server/storage";
import { TEST_EMAIL_DOMAIN } from "./cleanup";
import { FIXTURE } from "./flow";
import { addReferencePhoto, seedGeneration, userIdByEmail } from "./seed";
import { RUN_ID } from "./run-id";
import { s3Failure } from "./s3-error";

export const PASSWORD = "password123";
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

let n = 0;
export const delEmail = (tag: string) =>
  `e2e-del-${RUN_ID}-${tag}-${Date.now()}-${++n}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`.toLowerCase();

let bytes: Buffer | null = null;
export async function putObject(key: string): Promise<void> {
  bytes ??= fs.readFileSync(FIXTURE);
  const url = await presignPut(key, "image/webp");
  const res = await fetch(url, { method: "PUT", body: new Uint8Array(bytes), headers: { "Content-Type": "image/webp" } });
  if (!res.ok) throw new Error(`upload failed: ${await s3Failure(res)} (key ${key})`);
}

export async function countPrefix(prefix: string): Promise<number> {
  loadEnvFile();
  return storageCount(prefix);
}

export type DelUser = { email: string; userId: string; ctx: APIRequestContext };

async function withRetry(fn: () => Promise<APIResponse>): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("still rate limited");
}

export async function signUpUser(playwright: PlaywrightWorkerArgs["playwright"], baseURL: string, tag: string): Promise<DelUser> {
  const email = delEmail(tag);
  const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  const res = await withRetry(() => ctx.post("/api/auth/sign-up/email", { data: { email, password: PASSWORD, name: "Delete Tester" } }));
  expect(res.status(), await res.text()).toBe(200);
  return { email, userId: await userIdByEmail(email), ctx };
}

export async function newCharacter(u: DelUser, name: string): Promise<string> {
  const res = await withRetry(() => u.ctx.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } }));
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

export type Seeded = { chars: string[]; gens: string[]; photos: string[]; jobs: string[]; usageId: number; objects: number };

/**
 * 2 characters (each: an accepted photo + a pending_upload photo, both with objects), a succeeded generation with
 * 2 images (+ thumbnails), a queued generation with a waiting generate job, an analyze_photos job, a stray object,
 * a verification row and a usage_events row.
 */
export async function seedEverything(u: DelUser): Promise<Seeded> {
  const chars = [await newCharacter(u, "Del One"), await newCharacter(u, "Del Two")];
  const photos: string[] = [];
  for (const c of chars) {
    photos.push(await addReferencePhoto(u.userId, c));
    const pid = randomUUID();
    const key = `u/${u.userId}/c/${c}/photos/${pid}.webp`;
    await putObject(key);
    await withSql((sql) => sql`insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status)
                               values (${pid}, ${c}, ${key}, 'image/webp', 100, 'pending_upload')`);
    photos.push(pid);
  }
  const done = await seedGeneration(u.userId, chars[0], {
    status: "succeeded",
    numImages: 2,
    images: [{ position: 0, arcface: 0.5 }, { position: 1, arcface: 0.6 }],
  });
  const queued = await seedGeneration(u.userId, chars[1], { status: "queued" });
  await putObject(`u/${u.userId}/misc/x.webp`);
  const { jobs, usageId } = await withSql(async (sql) => {
    const [j1] = await sql<{ id: string }[]>`insert into jobs (type, status, payload, run_after)
      values ('generate', 'waiting', ${sql.json({ generationId: queued.id })}, now() + interval '1 day') returning id`;
    const [j2] = await sql<{ id: string }[]>`insert into jobs (type, status, payload, run_after)
      values ('analyze_photos', 'waiting', ${sql.json({ characterId: chars[0] })}, now() + interval '1 day') returning id`;
    await sql`insert into verification (id, identifier, value, expires_at)
      values (${randomUUID()}, ${u.email}, ${"e2e-del-token"}, now() + interval '1 hour')`;
    const [ue] = await sql<{ id: number }[]>`insert into usage_events (user_id, kind, gpu_type, gpu_seconds, cost_usd)
      values (${u.userId}, 'generate', 'e2e-test', 0, 0) returning id`;
    return { jobs: [j1.id, j2.id], usageId: Number(ue.id) };
  });
  // 2 accepted + 2 pending photos, 2 images + 2 thumbs, 1 stray
  return { chars, gens: [done.id, queued.id], photos, jobs, usageId, objects: 9 };
}

/** Every public table with a user_id, character_id or generation_id column, so tables added later are covered too. */
export async function residue(userId: string, s: Seeded): Promise<Record<string, number>> {
  return withSql(async (sql) => {
    const cols = await sql<{ table_name: string; column_name: string }[]>`
      select table_name, column_name from information_schema.columns
       where table_schema = 'public' and column_name in ('user_id', 'character_id', 'generation_id')`;
    const out: Record<string, number> = {};
    for (const c of cols) {
      const ids = c.column_name === "user_id" ? [userId] : c.column_name === "character_id" ? s.chars : s.gens;
      const [r] = await sql<{ n: number }[]>`
        select count(*)::int as n from ${sql(c.table_name)} where ${sql(c.column_name)}::text in ${sql(ids)}`;
      out[`${c.table_name}.${c.column_name}`] = r.n;
    }
    return out;
  });
}
