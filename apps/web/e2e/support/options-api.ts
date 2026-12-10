/**
 * API test helpers (adopted from hostile tester 1): users (with retry on auth rate limits), a direct SQL handle, and
 * small problem+json assertions. Everything belongs to e2e-h1-*@test.clipcart.local users.
 */
import { expect, type APIRequestContext, type APIResponse, type PlaywrightWorkerArgs } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deleteTestUsers } from "./cleanup";
import { addReferencePhoto, userIdByEmail } from "./seed";
import { RUN_ID } from "./run-id";

export type User = { email: string; ctx: APIRequestContext; userId: string; charId: string };

export const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 9007199254740991
export const PROMPT = "a portrait in a park";
export const QUICK = { steps: 1, width: 768, height: 768 };

const created: User[] = [];
let n = 0;

export function h1Email(tag: string) {
  n += 1;
  // lower case: better-auth stores emails lower-cased
  return `e2e-h1-${RUN_ID}-${tag}-${Date.now()}-${n}-${Math.floor(Math.random() * 1e6)}@test.clipcart.local`.toLowerCase();
}

let sqlHandle: ReturnType<typeof postgres> | null = null;
export function db() {
  if (!sqlHandle) {
    loadEnvFile();
    sqlHandle = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2 });
  }
  return sqlHandle;
}

async function withRetry(fn: () => Promise<APIResponse>, label: string): Promise<APIResponse> {
  for (let i = 0; i < 20; i++) {
    const res = await fn();
    if (res.status() !== 429) return res;
    const ra = Number(res.headers()["x-retry-after"] ?? res.headers()["retry-after"] ?? 5);
    await new Promise((r) => setTimeout(r, Math.min(15, Math.max(1, ra)) * 1000 + 250));
  }
  throw new Error(`${label}: still rate limited`);
}

export async function newUser(
  playwright: PlaywrightWorkerArgs["playwright"],
  baseURL: string,
  tag: string,
  opts: { photo?: boolean } = {},
): Promise<User> {
  const email = h1Email(tag);
  const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  const res = await withRetry(
    () => ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Hostile One" } }),
    "sign-up",
  );
  expect(res.status(), await res.text()).toBe(200);
  const c = await withRetry(
    () => ctx.post("/api/v1/characters", { data: { name: `H1 ${tag}`, consent: { accepted: true, version: "2026-12-v1" } } }),
    "character",
  );
  expect(c.status(), await c.text()).toBe(201);
  const charId = (await c.json()).id as string;
  const userId = await userIdByEmail(email);
  if (opts.photo !== false) await addReferencePhoto(userId, charId);
  const u = { email, ctx, userId, charId };
  created.push(u);
  return u;
}

export async function cleanupUsers() {
  for (const u of created) await u.ctx.dispose().catch(() => {});
  if (created.length) await deleteTestUsers(created.map((u) => u.email));
  created.length = 0;
  if (sqlHandle) {
    await sqlHandle.end();
    sqlHandle = null;
  }
}

export function gen(u: User, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return u.ctx.post("/api/v1/generations", {
    data: { characterId: u.charId, prompt: PROMPT, settings: QUICK, ...data },
    headers,
  });
}

export async function cancel(u: User, id: string) {
  const res = await u.ctx.post(`/api/v1/generations/${id}/cancel`);
  expect([200, 409]).toContain(res.status());
  return res;
}

/** Problem Details shape from docs/api/openapi.yaml (#/components/schemas/Problem). */
export async function expectProblem(res: APIResponse, status: number, code: string) {
  expect(res.status(), await res.text()).toBe(status);
  expect(res.headers()["content-type"]).toContain("application/problem+json");
  const body = await res.json();
  expect(body.status).toBe(status);
  expect(body.code).toBe(code);
  expect(typeof body.title).toBe("string");
  expect(body.type).toBe(`https://clipcart.dev/errors/${code.toLowerCase().replace(/_/g, "-")}`);
  expect(body.requestId).toMatch(/^req_/);
  expect(body.requestId).toBe(res.headers()["x-request-id"]);
  return body;
}

export async function expect422(res: APIResponse, path: string) {
  const body = await expectProblem(res, 422, "VALIDATION_FAILED");
  expect(Array.isArray(body.errors)).toBe(true);
  expect(body.errors.map((e: { path: string }) => e.path)).toContain(path);
  return body as { errors: { path: string; message: string }[]; detail: string };
}

/** Every object key in a JSON value (recursively). */
export function allKeys(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      allKeys(x, out);
    }
  return out;
}

export async function seedRows(
  u: User,
  rows: { numImages: number; status: string; createdAt?: Date; idem?: string }[],
) {
  const sql = db();
  for (const r of rows) {
    const at = r.createdAt ?? new Date();
    await sql`insert into generations
        (user_id, character_id, base_model, face_method, prompt, num_images, seed, settings, status, stage, progress, created_at)
      values (${u.userId}, ${u.charId}, 'sdxl', 'instantid', 'h1 seeded', ${r.numImages}, 1,
        ${sql.json({ steps: 20, guidanceScale: 5, width: 768, height: 768, identityStrength: 0.8, loraStrength: 0.9 })},
        ${r.status}, ${r.status === "succeeded" ? "done" : r.status === "running" ? "generating" : "queued"},
        ${r.status === "succeeded" ? 100 : 0}, ${at})`;
  }
}

/** n succeeded rows of 4 images + a remainder row, summing to `total` images today. */
export function usage(total: number, status = "succeeded") {
  const rows: { numImages: number; status: string }[] = [];
  let left = total;
  while (left > 0) {
    const k = Math.min(4, left);
    rows.push({ numImages: k, status });
    left -= k;
  }
  return rows;
}

export async function activeImages(userId: string) {
  const [r] = await db()<{ g: number; i: number }[]>`
    select count(*)::int as g, coalesce(sum(num_images),0)::int as i
    from generations where user_id = ${userId} and status in ('queued','running')`;
  return r;
}

export async function me(u: User) {
  const res = await u.ctx.get("/api/v1/me");
  expect(res.status()).toBe(200);
  return res.json();
}

export function secondsUntilUtcMidnight(now = new Date()) {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.ceil((next - now.getTime()) / 1000);
}
