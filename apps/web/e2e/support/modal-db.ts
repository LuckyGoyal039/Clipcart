/**
 * SQL helpers for the modal-mode E2E (e2e/modal). Every seeded job gets run_after = now() + 1 hour, so no
 * worker (laptop or cloud) can claim it while the test runs; test users are e2e-*@test.clipcart.local and
 * deleteTestUsers() retires their waiting jobs and deletes them (cascade) afterwards.
 */
import { randomUUID } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";

let client: postgres.Sql | null = null;

export function sql(): postgres.Sql {
  if (!client) {
    loadEnvFile();
    client = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2 });
  }
  return client;
}

export async function closeDb(): Promise<void> {
  if (client) await client.end();
  client = null;
}

export async function userIdOf(email: string): Promise<string> {
  const [u] = await sql()<{ id: string }[]>`select id from "user" where email = ${email}`;
  return u.id;
}

/** An accepted reference photo row with a fake key: POST /generations accepts the character. */
export async function seedPhoto(userId: string, characterId: string): Promise<void> {
  const key = `u/${userId}/c/${characterId}/photos/e2e-modal-${randomUUID()}.png`;
  await sql()`
    insert into character_photos (character_id, storage_key, content_type, size_bytes, status, role)
    values (${characterId}, ${key}, 'image/png', 1000, 'accepted', 'train')`;
}

/** A queued generation and its waiting job, parked an hour ahead (never claimable during the test). */
export async function seedQueued(
  userId: string,
  characterId: string,
  opts: { createdAgoS: number; lastWakeAgoS: number | null },
): Promise<string> {
  const db = sql();
  const [g] = await db<{ id: string }[]>`
    insert into generations (user_id, character_id, base_model, face_method, prompt, seed, settings, status, stage,
                             created_at, last_wake_at)
    values (${userId}, ${characterId}, 'sdxl', 'instantid', 'e2e modal seed', 1, '{}'::jsonb, 'queued', 'queued',
            now() - make_interval(secs => ${opts.createdAgoS}),
            ${opts.lastWakeAgoS === null ? null : db`now() - make_interval(secs => ${opts.lastWakeAgoS})`})
    returning id`;
  await db`
    insert into jobs (type, status, payload, run_after, request_id)
    values ('generate', 'waiting', ${db.json({ generationId: g.id })}, now() + interval '1 hour', 'e2e-modal-seed')`;
  return g.id;
}

/** A finished generation (no job) created 2 minutes ago. */
export async function seedFinished(userId: string, characterId: string, status: "succeeded" | "failed" | "canceled"): Promise<string> {
  const [g] = await sql()<{ id: string }[]>`
    insert into generations (user_id, character_id, base_model, face_method, prompt, seed, settings, status, stage,
                             created_at, completed_at)
    values (${userId}, ${characterId}, 'sdxl', 'instantid', 'e2e modal seed', 1, '{}'::jsonb, ${status},
            ${status === "succeeded" ? "done" : "queued"}, now() - interval '2 minutes', now())
    returning id`;
  return g.id;
}

export async function lastWakeAt(generationId: string): Promise<Date | null> {
  const [g] = await sql()<{ last_wake_at: Date | null }[]>`select last_wake_at from generations where id = ${generationId}`;
  return g.last_wake_at;
}

/** Park the generation's waiting job an hour ahead so no worker claims it. */
export async function park(generationId: string): Promise<void> {
  await sql()`
    update jobs set run_after = now() + interval '1 hour'
     where status = 'waiting' and type = 'generate' and payload->>'generationId' = ${generationId}`;
}

/** Park, then cancel through the API. 409 is accepted: a running laptop worker may have claimed it first. */
export async function parkAndCancel(ctx: APIRequestContext, generationId: string): Promise<number> {
  await park(generationId);
  const res = await ctx.post(`/api/v1/generations/${generationId}/cancel`);
  if (![200, 409].includes(res.status())) throw new Error(`cancel returned ${res.status()}`);
  return res.status();
}
