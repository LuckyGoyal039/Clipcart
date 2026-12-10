/**
 * M4 LoRA seeds for the modal-mode E2E (SQL only, never a real training). Photos get fake storage keys (the API
 * only signs URLs for them); every seeded or API-created training job is parked an hour ahead, so no worker can
 * claim it while a test runs; test users' waiting trainings are retired by deleteTestUsers().
 */
import { randomUUID } from "node:crypto";
import { sql } from "./modal-db";

/**
 * `train` accepted non-holdout photos, `holdout` accepted holdouts, `analyzing` photos still being checked,
 * `rejected` photos the check turned down.
 */
export async function seedLoraPhotos(
  userId: string,
  characterId: string,
  o: { train: number; holdout?: number; analyzing?: number; rejected?: number },
): Promise<string[]> {
  const rows: { status: string; role: string }[] = [
    ...Array.from({ length: o.train }, () => ({ status: "accepted", role: "train" })),
    ...Array.from({ length: o.holdout ?? 0 }, () => ({ status: "accepted", role: "holdout" })),
    ...Array.from({ length: o.analyzing ?? 0 }, () => ({ status: "analyzing", role: "unassigned" })),
    ...Array.from({ length: o.rejected ?? 0 }, () => ({ status: "rejected", role: "unassigned" })),
  ];
  const ids: string[] = [];
  for (const r of rows) {
    const id = randomUUID();
    await sql()`
      insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status, role)
      values (${id}, ${characterId}, ${`u/${userId}/c/${characterId}/photos/e2e-lora-${id}.webp`}, 'image/webp', 1000,
              ${r.status}, ${r.role})`;
    ids.push(id);
  }
  return ids;
}

/** Park every waiting training of this lora an hour ahead (no worker may claim it). */
export async function parkTraining(loraId: string): Promise<void> {
  await sql()`
    update jobs set run_after = now() + interval '1 hour'
     where status = 'waiting' and type = 'train_lora' and payload->>'loraId' = ${loraId}`;
}

/** A train_lora job created now for this user (counts toward the 2-per-day limit), parked an hour ahead. */
export async function seedTrainJob(userId: string, characterId: string, loraId = randomUUID()): Promise<string> {
  const [j] = await sql()<{ id: string }[]>`
    insert into jobs (type, status, payload, max_attempts, run_after, request_id)
    values ('train_lora', 'waiting', ${sql().json({ loraId, characterId, userId })}, 1, now() + interval '1 hour',
            'e2e-lora-seed')
    returning id`;
  return j.id;
}

/** A lora row (no job) in any state. */
export async function seedLora(
  characterId: string,
  photoIds: string[],
  o: { status: "queued" | "training" | "ready" | "failed"; step?: number | null; totalSteps?: number; userId?: string },
): Promise<string> {
  const id = randomUUID();
  const total = o.totalSteps ?? 400;
  const path = o.status === "ready" && o.userId ? `u/${o.userId}/c/${characterId}/${id}.safetensors` : null;
  await sql()`
    insert into loras (id, character_id, base_model, preset, status, trigger_word, config, photo_ids, step, total_steps,
                       volume_path, completed_at)
    values (${id}, ${characterId}, 'sdxl', 'quick', ${o.status}, 'ohwx',
            ${sql().json({ preset: "quick", steps: total, reserveUsd: "0.508011" })}, ${`{${photoIds.join(",")}}`}::uuid[],
            ${o.step ?? null}, ${total}, ${path}, ${o.status === "ready" ? sql()`now()` : null})`;
  return id;
}

export async function setLora(id: string, o: { status: string; step?: number | null; volumePath?: string | null }) {
  await sql()`
    update loras set status = ${o.status}, step = ${o.step ?? null}, volume_path = ${o.volumePath ?? null},
           completed_at = ${o.status === "ready" ? sql()`now()` : null}
     where id = ${id}`;
}

export async function trainJobsOf(loraId: string) {
  return sql()<{ id: string; status: string; max_attempts: number; payload: Record<string, string>; type: string }[]>`
    select id, status, max_attempts, payload, type from jobs where type = 'train_lora' and payload->>'loraId' = ${loraId}`;
}

export async function loraRow(id: string) {
  const [r] = await sql()<{ id: string; status: string }[]>`select id, status from loras where id = ${id}`;
  return r ?? null;
}

export async function generationLoraId(id: string): Promise<string | null | undefined> {
  const [g] = await sql()<{ lora_id: string | null }[]>`select lora_id from generations where id = ${id}`;
  return g ? g.lora_id : undefined;
}

export async function wakeStampsOfUser(userId: string): Promise<number> {
  const [r] = await sql()<{ n: number }[]>`
    select count(*)::int as n from generations where user_id = ${userId} and last_wake_at is not null`;
  return r.n;
}
