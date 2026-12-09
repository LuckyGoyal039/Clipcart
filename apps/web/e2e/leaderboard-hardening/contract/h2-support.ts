/**
 * Hostile tester 2 seeding: every row is named `e2e-lbh2-<unique>` and deleted by EXACT id only.
 * Rows other people created (real bench runs, other testers) are never touched.
 */
import { randomBytes } from "node:crypto";
import { expect, type APIRequestContext, type APIResponse } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../../src/server/load-env";
import fixture from "../../../src/lib/leaderboard/fixture-run.json";

export const PREFIX = "e2e-lbh2-";
export const CACHE = "public, s-maxage=21600, stale-while-revalidate=86400";
export const SLUG = "e2e-lbh2-fixture";
export const LIST = "/api/v1/benchmarks/runs";

let _db: ReturnType<typeof postgres> | null = null;
export function db() {
  if (!_db) {
    loadEnvFile();
    _db = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2 });
  }
  return _db;
}
export async function closeDb() {
  if (_db) await _db.end();
  _db = null;
}

export const uniq = () => `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;

type Summary = Record<string, unknown> & typeof fixture;
export function makeSummary(name: string, edit: (s: Summary) => void = () => {}): Summary {
  const s = JSON.parse(JSON.stringify(fixture)) as Summary;
  s.name = name;
  s.samples = s.samples.map((x) => ({ ...x, thumbUrl: x.thumbUrl.replace("/bench/fixture-quick/", `/bench/${SLUG}/`) }));
  edit(s);
  return s;
}

export type SeedOpts = {
  id?: string;
  tag: string;
  mode?: string;
  status?: string;
  published?: boolean;
  gitDirty?: boolean;
  /** SQL timestamptz literal, or null for NULL. Default now(). */
  finishedAt?: string | null;
  publishedAt?: string | null;
  summary?: unknown;
  editSummary?: (s: Summary) => void;
};

const created: string[] = [];

export async function seedRun(o: SeedOpts): Promise<{ id: string; name: string }> {
  const sql = db();
  const name = `${PREFIX}${uniq()}-${o.tag}`;
  const published = o.published ?? true;
  const summary = o.summary !== undefined ? o.summary : makeSummary(name, o.editSummary);
  const finished = o.finishedAt === undefined ? sql`now()` : o.finishedAt === null ? null : sql`${o.finishedAt}::text::timestamptz`;
  const pubAt = o.publishedAt === undefined ? (published ? sql`now()` : null) : o.publishedAt === null ? null : sql`${o.publishedAt}::text::timestamptz`;
  const id = o.id ?? null;
  const [row] = await sql<{ id: string }[]>`
    insert into eval_runs (id, name, mode, status, git_commit, git_dirty, prompt_set_version, subject_set, calibration, config,
                           config_sha256, gpu_type, cost_basis, image_count, summary, published, published_at, finished_at)
    values (coalesce(${id}::uuid, gen_random_uuid()), ${name}, ${o.mode ?? "quick"}, ${o.status ?? "done"}, ${fixture.gitCommit},
            ${o.gitDirty ?? false}, 'v1', 'subjects-v1', ${sql.json({ arcface: 0.31 })}, ${sql.json({ e2e: true })},
            ${"e2e-" + name}, 'e2e', ${fixture.costBasis}, 128, ${summary === null ? null : sql.json(summary as never)},
            ${published}, ${pubAt}, ${finished})
    returning id`;
  created.push(row.id);
  return { id: row.id, name };
}

/** Deletes only rows this process created, by exact id. */
export async function deleteMine(ids: string[] = created.splice(0)): Promise<number> {
  if (ids.length === 0) return 0;
  const rows = await db()`delete from eval_runs where id in ${db()(ids)} and name like ${PREFIX + "%"} returning id`;
  return rows.length;
}

export async function setPublished(id: string, published: boolean) {
  await db()`update eval_runs set published = ${published}, published_at = ${published ? db()`now()` : null}
             where id = ${id} and name like ${PREFIX + "%"}`;
}

/** Same-prefix uuid family: ids that compare in the order of `k` (uuid order = byte order). */
export function idFamily(): (k: number) => string {
  const head = randomBytes(4).toString("hex");
  return (k: number) => `${head}-0000-4000-8000-${k.toString(16).padStart(12, "0")}`;
}

export type Item = { id: string; name: string; finishedAt: string | null } & Record<string, unknown>;

/** Walks every page from the start; returns all items and the per-page responses. */
export async function walk(request: APIRequestContext, limit: number, maxPages = 400) {
  const items: Item[] = [];
  const pages: { status: number; count: number; cursor: string | null }[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    const res: APIResponse = await request.get(`${LIST}?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    expect(res.status(), `page ${i} cursor=${cursor}`).toBe(200);
    const body = (await res.json()) as { data: Item[]; nextCursor: string | null };
    items.push(...body.data);
    pages.push({ status: res.status(), count: body.data.length, cursor: body.nextCursor });
    cursor = body.nextCursor;
    if (!cursor) return { items, pages, complete: true };
  }
  return { items, pages, complete: false };
}

export const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
export const cursorOf = (v: unknown) => b64(JSON.stringify(v));

/** RFC 9457 problem+json as http.ts/openapi `Problem` define it. */
export async function expectProblem(res: APIResponse, status: number, code: string) {
  expect(res.status()).toBe(status);
  const h = res.headers();
  expect(h["content-type"]).toContain("application/problem+json");
  expect(h["cache-control"]).toBe("no-store");
  const body = await res.json();
  expect(body).toMatchObject({ status, code });
  expect(typeof body.title).toBe("string");
  expect(body.type).toMatch(/^https:\/\/clipcart\.dev\/errors\/[a-z-]+$/);
  expect(body.requestId).toBeTruthy();
  expect(h["x-request-id"]).toBe(body.requestId);
  return body as { errors?: { path: string; message: string }[] } & Record<string, unknown>;
}
