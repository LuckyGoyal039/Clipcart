/**
 * Helpers for hostile tester 1. Users:
 *   e2e-h1x-*  -> no real worker ever takes their jobs (FakeAnalyzer / SQL play the worker)
 *   e2e-h1-*   -> real CPU analyzer runs, one job at a time: `clipcart-local-worker --types analyze_photos
 *                 --once --job-id <id> --user-email-like "e2e-h1-%@test.clipcart.local"`
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, type APIRequestContext, type APIResponse } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { postCharacter } from "../support/seed";
import { RUN_ID } from "../support/run-id";

loadEnvFile();
export const sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 4, onnotice: () => {} });

const DOMAIN = "test.clipcart.local";
let seq = 0;
export const fakeEmail = (tag: string) => `e2e-h1x-${RUN_ID}-${tag}-${Date.now()}-${seq++}@${DOMAIN}`;
export const realEmail = (tag: string) => `e2e-h1-${RUN_ID}-${tag}-${Date.now()}-${seq++}@${DOMAIN}`;

export const IMAGES = path.resolve(__dirname, "images", "contract");
export const FIXTURE_A = path.resolve(__dirname, "../../../../ai_worker/core/tests/fixtures/synthetic_face_a.webp");

export const REJECT_REASONS = ["no_face", "multiple_faces", "face_too_small", "too_blurry", "duplicate", "different_person", "unreadable", "too_small"];
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ApiPhoto = {
  id: string;
  status: string;
  role: string;
  rejectReason: string | null;
  thumbnailUrl: string | null;
  analysis: { detScore: number | null; faceSize: number | null; sharpness: number | null; pose: unknown; quality: number | null } | null;
  analysisError: string | null;
  isReference: boolean;
  width: number | null;
  height: number | null;
  createdAt: string;
};

export async function newUser(ctx: APIRequestContext, email: string) {
  // Better Auth rate-limits sign-up per IP, and the other testers share this machine: back off on 429.
  for (let i = 0; ; i++) {
    const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "H1 Tester" } });
    if (res.status() === 429 && i < 20) {
      const wait = Number(res.headers()["x-retry-after"] ?? res.headers()["retry-after"] ?? 10);
      await new Promise((r) => setTimeout(r, (Number.isFinite(wait) ? Math.max(wait, 2) : 10) * 1000 + 500));
      continue;
    }
    expect(res.status(), await res.text()).toBe(200);
    return;
  }
}

/** Past the 5-characters-per-user limit the extra ones are seeded over SQL (support/seed.ts). */
export async function newCharacter(ctx: APIRequestContext, name = `H1 ${Date.now()}-${seq++}`): Promise<string> {
  return postCharacter(ctx, name);
}

export type FileIn = { data: Buffer; type: string };

/** Step 1 + PUT (no complete). */
export async function requestAndPut(ctx: APIRequestContext, characterId: string, files: FileIn[], put = true) {
  const res = await ctx.post(`/api/v1/characters/${characterId}/photos/uploads`, {
    data: { files: files.map((f, i) => ({ fileName: `f${i}`, contentType: f.type, sizeBytes: f.data.length })) },
  });
  expect(res.status(), await res.text()).toBe(201);
  const { uploads } = (await res.json()) as { uploads: { photoId: string; uploadUrl: string; headers: Record<string, string> }[] };
  if (put) {
    await Promise.all(
      uploads.map(async (u, i) => {
        const r = await ctx.fetch(u.uploadUrl, { method: "PUT", data: files[i].data, headers: u.headers });
        expect(r.ok(), `PUT ${r.status()}`).toBeTruthy();
      }),
    );
  }
  return uploads.map((u) => u.photoId);
}

export const complete = (ctx: APIRequestContext, characterId: string, photoIds: unknown) =>
  ctx.post(`/api/v1/characters/${characterId}/photos/complete`, { data: { photoIds } });

/** Steps 1, PUT and 2. */
export async function upload(ctx: APIRequestContext, characterId: string, files: FileIn[]) {
  const ids = await requestAndPut(ctx, characterId, files);
  const done = await complete(ctx, characterId, ids);
  expect(done.status(), await done.text()).toBe(202);
  return { ids, body: (await done.json()) as { jobId: string; photos: ApiPhoto[] } };
}

export async function photos(ctx: APIRequestContext, characterId: string): Promise<ApiPhoto[]> {
  const res = await ctx.get(`/api/v1/characters/${characterId}/photos`);
  expect(res.status()).toBe(200);
  return (await res.json()).data;
}

export async function character(ctx: APIRequestContext, characterId: string) {
  const res = await ctx.get(`/api/v1/characters/${characterId}`);
  expect(res.status()).toBe(200);
  return res.json();
}

export const analyze = (ctx: APIRequestContext, characterId: string, body?: unknown) =>
  body === undefined
    ? ctx.post(`/api/v1/characters/${characterId}/photos/analyze`)
    : ctx.post(`/api/v1/characters/${characterId}/photos/analyze`, { data: body as object });

export const generate = (ctx: APIRequestContext, characterId: string, extra: object = {}) =>
  ctx.post("/api/v1/generations", {
    data: { characterId, prompt: "a portrait", settings: { steps: 1, width: 768, height: 768 }, ...extra },
  });

/** Cancel a generation we created so no GPU worker ever spends time on test data. */
export async function cancelGeneration(ctx: APIRequestContext, res: APIResponse) {
  if (res.status() !== 202) return;
  const id = (await res.json()).id;
  const c = await ctx.post(`/api/v1/generations/${id}/cancel`);
  expect([200, 409]).toContain(c.status());
}

export type JobRow = {
  id: string;
  status: string;
  payload: { characterId: string; reason: string; photoIds?: string[] };
  result: Record<string, unknown> | null;
  locked_by: string | null;
  last_error: string | null;
  created_at: Date;
};

export const jobsFor = (characterId: string) =>
  sql<JobRow[]>`select id, status, payload, result, locked_by, last_error, created_at from jobs
                 where type = 'analyze_photos' and payload->>'characterId' = ${characterId} order by created_at`;

/** RFC 9457 + ClipCart fields (openapi components.schemas.Problem). */
export async function expectProblem(res: APIResponse, status: number, code: string) {
  const text = await res.text();
  expect(res.status(), text).toBe(status);
  expect(res.headers()["content-type"]).toContain("application/problem+json");
  const body = JSON.parse(text);
  expect(body).toMatchObject({ status, code });
  expect(typeof body.type).toBe("string");
  expect(typeof body.title).toBe("string");
  expect(body.requestId).toBe(res.headers()["x-request-id"]);
  if (body.errors !== undefined) {
    expect(Array.isArray(body.errors)).toBe(true);
    for (const e of body.errors) {
      expect(typeof e.path).toBe("string");
      expect(typeof e.message).toBe("string");
    }
  }
  return body as { errors?: { path: string; message: string }[]; detail?: string; requestId: string };
}

/** Every object key at every depth is camelCase (openapi: "JSON bodies use camelCase"). */
export function snakeKeys(v: unknown, at = "$"): string[] {
  const out: string[] = [];
  if (Array.isArray(v)) v.forEach((x, i) => out.push(...snakeKeys(x, `${at}[${i}]`)));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (k.includes("_") || /^[A-Z]/.test(k)) out.push(`${at}.${k}`);
      out.push(...snakeKeys(x, `${at}.${k}`));
    }
  }
  return out;
}

/** Plays the worker's verdict for a character over SQL (status/role/quality), job done. */
export async function seedVerdicts(
  characterId: string,
  verdicts: Record<string, { status: "accepted" | "rejected"; role?: string; quality?: number | null; reason?: string; thumbKey?: string; error?: string }>,
) {
  await sql.begin(async (tx) => {
    for (const [id, v] of Object.entries(verdicts)) {
      const acc = v.status === "accepted";
      const analysis = {
        v: "e2e",
        detScore: acc ? 0.85 : null,
        faceShortSide: acc ? 200 : null,
        sharpness: acc ? 120 : null,
        qualityReject: acc ? null : (v.reason ?? "no_face"),
        consistency: acc ? 1 : null,
        ...(v.thumbKey ? { thumbKey: v.thumbKey } : {}),
      };
      await tx`update character_photos set status = ${v.status}, reject_reason = ${acc ? null : (v.reason ?? "no_face")},
               role = ${acc ? (v.role ?? "train") : "unassigned"}, quality = ${acc ? (v.quality === undefined ? 0.5 : v.quality) : null},
               analysis = ${tx.json(analysis)}, analyzed_at = now()
               where id = ${id} and character_id = ${characterId}`;
    }
    await tx`update jobs set status = 'done', locked_by = 'h1-seed', finished_at = now(), result = ${tx.json({ seeded: true })}
             where type = 'analyze_photos' and status in ('waiting', 'running') and payload->>'characterId' = ${characterId}`;
  });
}

/** One real CPU analyzer run for exactly this job (only e2e-h1-* users' jobs). */
export function runWorker(jobId: string) {
  const localGpu = path.resolve(__dirname, "../../../../ai_worker/local_gpu");
  const env = {
    ...process.env,
    UV_PROJECT_ENVIRONMENT: path.join(process.env.LOCALAPPDATA!, "clipcart", "venv-gpu-a"),
    UV_LINK_MODE: "copy",
  };
  const r = spawnSync(
    "uv",
    [
      "run", "--frozen", "--no-sync", "clipcart-local-worker",
      "--types", "analyze_photos", "--once", "--no-wait-tables",
      "--job-id", jobId,
      "--user-email-like", "e2e-h1-%@test.clipcart.local",
    ],
    { cwd: localGpu, env, encoding: "utf8", timeout: 300_000 },
  );
  const tail = (r.stderr + r.stdout).split(/\r?\n/).filter((l) => !/postgres(ql)?:\/\//i.test(l)).slice(-15).join("\n");
  return { code: r.status, tail };
}

export async function arcfaceRef(characterId: string): Promise<number[] | null> {
  const [row] = await sql<{ v: string | null }[]>`select arcface_ref::text as v from characters where id = ${characterId}`;
  if (!row?.v) return null;
  return row.v.slice(1, -1).split(",").map(Number);
}

export const norm = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));

export const unitVecLiteral = () => {
  const v = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0));
  return `[${v.join(",")}]`;
};
