/**
 * Direct-SQL seeds for UI and API tests (same style as support/cleanup.ts). Everything lives under
 * the test user (e2e-*@test.clipcart.local) and its storage prefix u/{userId}/, so deleteTestUsers
 * removes it all. Seeded generations get NO job row, so a running worker can never pick them up.
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { presignPut } from "../../src/server/storage";
import { FIXTURE } from "./flow";
import { s3Failure } from "./s3-error";

type Sql = ReturnType<typeof postgres>;

async function withSql<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
  loadEnvFile();
  const sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

let fixtureBytes: Buffer | null = null;
async function putFixture(key: string, bytes?: Buffer): Promise<number> {
  const body = bytes ?? (fixtureBytes ??= fs.readFileSync(FIXTURE));
  const url = await presignPut(key, "image/webp");
  const res = await fetch(url, { method: "PUT", body: new Uint8Array(body), headers: { "Content-Type": "image/webp" } });
  if (!res.ok) throw new Error(`seed upload failed: ${await s3Failure(res)} (key ${key})`);
  return body.length;
}

/** Overwrites one seeded object (under a test user's prefix) with other WebP bytes, e.g. a solid-colour fixture. */
export async function putSeedObject(key: string, bytes: Buffer): Promise<number> {
  if (!key.startsWith("u/")) throw new Error("seed objects live under u/<userId>/");
  return putFixture(key, bytes);
}

export async function userIdByEmail(email: string): Promise<string> {
  return withSql(async (sql) => {
    const [u] = await sql<{ id: string }[]>`select id from "user" where email = ${email}`;
    if (!u) throw new Error(`no user ${email}`);
    return u.id;
  });
}

/** An accepted reference photo (valid before and after photo analysis exists). */
export async function addReferencePhoto(userId: string, charId: string): Promise<string> {
  const id = randomUUID();
  const key = `u/${userId}/c/${charId}/photos/${id}.webp`;
  const size = await putFixture(key);
  await withSql(
    (sql) => sql`insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status, role)
                 values (${id}, ${charId}, ${key}, 'image/webp', ${size}, 'accepted', 'train')`,
  );
  return id;
}

export type SeedImage = { position: number; arcface: number | null; faceDetected?: boolean };
export type SeedGeneration = {
  faceMethod?: "instantid" | "prompt_only";
  numImages?: number;
  status?: "queued" | "running" | "succeeded" | "failed" | "canceled";
  stage?: string;
  progress?: number;
  images?: SeedImage[];
  errorCode?: string | null;
  errorMessage?: string | null;
  createdAt?: Date;
  seed?: number;
  prompt?: string;
  identityStrength?: number;
};

/** Inserts a generation (and its images, each with the fixture uploaded once) without a job. `charId` null = a
 * generation with no character (plain text-to-image, keys under u/{userId}/gen/, as the worker writes them). */
export async function seedGeneration(userId: string, charId: string | null, o: SeedGeneration = {}): Promise<{ id: string; seed: number }> {
  const id = randomUUID();
  const status = o.status ?? "succeeded";
  const seed = o.seed ?? 1000;
  const images = o.images ?? [];
  const settings = { steps: 20, guidanceScale: 5, width: 768, height: 768, identityStrength: o.identityStrength ?? 0.8, loraStrength: 0.9 };
  const prefix = charId ? `u/${userId}/c/${charId}/gen/${id}/` : `u/${userId}/gen/${id}/`;
  const imageKeys = images.map((im) => ({
    ...im,
    key: `${prefix}${im.position}.webp`,
    thumb: `${prefix}${im.position}-thumb.webp`,
  }));
  for (const im of imageKeys) {
    await putFixture(im.key);
    await putFixture(im.thumb);
  }
  const createdAt = o.createdAt ?? new Date();
  const done = status === "succeeded" || status === "failed" || status === "canceled";
  await withSql(async (sql) => {
    await sql.begin(async (tx) => {
      await tx`insert into generations
          (id, user_id, character_id, base_model, face_method, prompt, num_images, seed, settings, status, stage, progress,
           error_code, error_message, gpu_type, run_ms, cold_start_ms, cost_usd, created_at, started_at, completed_at)
        values (${id}, ${userId}, ${charId}, 'sdxl', ${o.faceMethod ?? "instantid"}, ${o.prompt ?? "seeded portrait"},
          ${o.numImages ?? 1}, ${seed}, ${tx.json(settings)}, ${status}, ${o.stage ?? (status === "succeeded" ? "done" : status === "running" ? "generating" : "queued")},
          ${o.progress ?? (status === "succeeded" ? 100 : 0)}, ${o.errorCode ?? null}, ${o.errorMessage ?? null},
          ${done ? "RTX 4050 (local)" : null}, ${done ? 60000 : null}, ${done ? 0 : null}, ${done ? "0" : null},
          ${createdAt}, ${status === "queued" ? null : createdAt}, ${done ? createdAt : null})`;
      for (const im of imageKeys) {
        await tx`insert into generation_images
            (generation_id, position, seed, storage_key, thumb_key, width, height, face_detected, arcface_score)
          values (${id}, ${im.position}, ${seed + im.position}, ${im.key}, ${im.thumb}, 768, 768,
            ${im.faceDetected ?? im.arcface !== null}, ${im.arcface})`;
      }
    });
  });
  return { id, seed };
}

/** Many succeeded generations at once (for the daily cap), with no images and no uploads. */
export async function seedUsage(userId: string, charId: string, rows: { numImages: number; status: string; createdAt?: Date }[]) {
  await withSql(async (sql) => {
    for (const r of rows) {
      const at = r.createdAt ?? new Date();
      await sql`insert into generations
          (user_id, character_id, base_model, face_method, prompt, num_images, seed, settings, status, stage, progress, created_at)
        values (${userId}, ${charId}, 'sdxl', 'instantid', 'seeded usage', ${r.numImages}, 1,
          ${sql.json({ steps: 20, guidanceScale: 5, width: 768, height: 768, identityStrength: 0.8, loraStrength: 0.9 })},
          ${r.status}, ${r.status === "succeeded" ? "done" : "queued"}, ${r.status === "succeeded" ? 100 : 0}, ${at})`;
    }
  });
}

/** Start of the current UTC day, from the DB clock (the cap uses the same expression). */
export async function utcDayStart(): Promise<Date> {
  return withSql(async (sql) => {
    const [r] = await sql<{ t: Date }[]>`select date_trunc('day', now() at time zone 'utc') at time zone 'utc' as t`;
    return r.t;
  });
}

/**
 * POST /api/v1/characters for a signed-in request context. A user may hold 5 characters (429 CHARACTER_LIMIT);
 * suites that need more for one user get the extra ones inserted straight into the database for that same user.
 */
export async function postCharacter(ctx: APIRequestContext, name: string): Promise<string> {
  const res = await ctx.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } });
  if (res.status() === 429 && ((await res.json()) as { code?: string }).code === "CHARACTER_LIMIT") {
    const me = (await (await ctx.get("/api/v1/me")).json()) as { id: string };
    return withSql(async (sql) => {
      const [row] = await sql<{ id: string }[]>`
        insert into characters (user_id, name, consent_version, consent_accepted_at)
        values (${me.id}, ${name.trim()}, '2026-12-v1', now()) returning id`;
      return row.id;
    });
  }
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}
