/**
 * Waking the cloud GPU worker (WORKER_MODE=modal). In local mode every function here is a no-op: the laptop
 * worker polls the jobs table on its own.
 *
 * - scheduleWake: after a generation is queued (POST), stamp last_wake_at and POST the Modal wake endpoint,
 *   after the response is sent.
 * - maybeRewake: on a status poll (GET) of a generation still queued after 60 s, atomically claim the
 *   right to re-wake (at most once per 60 s per generation, decided in SQL before the response), then POST
 *   the wake endpoint after the response.
 * - postWake: Bearer MODAL_WAKE_TOKEN, 8 s timeout, never throws, never logs the token.
 * - scheduleTrainWake (M4): after a LoRA training is queued, POST the same endpoint after the response. It does
 *   NOT touch generations (no last_wake_at). The endpoint never parses the body and starts the training worker
 *   itself when a training is waiting.
 */
import { after } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { env } from "./env";
import { log } from "./log";

export const WAKE_TIMEOUT_MS = 8000;
// The re-wake throttle is 60 s (written as interval '60 seconds' in the SQL below).
// JS precheck that saves a DB round trip on young generations; SQL makes the real (atomic) decision.
const REWAKE_PRECHECK_MS = 50_000;

export type WakeReason = "created" | "rewake";

export function workerMode(): "local" | "modal" {
  return env().WORKER_MODE;
}

/** POST the wake endpoint. Resolves in all cases (logs the outcome); the token never leaves this function. */
export async function postWake(generationId: string, requestId: string, reason: WakeReason): Promise<void> {
  await postWakeBody({ generationId, reason }, requestId, { generationId, reason });
}

async function postWakeBody(body: Record<string, string>, requestId: string, fields: Record<string, string>): Promise<void> {
  const e = env();
  const started = Date.now();
  if (!e.MODAL_WAKE_URL || !e.MODAL_WAKE_TOKEN) return;
  try {
    const res = await fetch(e.MODAL_WAKE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${e.MODAL_WAKE_TOKEN}`,
        "Content-Type": "application/json",
        "X-Request-Id": requestId,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
      cache: "no-store",
    });
    // The body is small and not needed; drain it so the socket is released.
    await res.text().catch(() => "");
    const out = { requestId, ...fields, status: res.status, durationMs: Date.now() - started };
    if (res.ok) log.info("worker_wake", out);
    else log.warn("worker_wake", out);
  } catch (err) {
    log.warn("worker_wake", {
      requestId,
      ...fields,
      error: err instanceof Error ? err.name : "unknown",
      durationMs: Date.now() - started,
    });
  }
}

/** M4: a LoRA training was queued. In modal mode, wake the worker after the response (no DB write). */
export function scheduleTrainWake(loraId: string, requestId: string): void {
  if (workerMode() !== "modal") return;
  after(() => postWakeBody({ loraId, reason: "train_created" }, requestId, { loraId, reason: "train_created" }));
}

/** POST path: in modal mode, stamp last_wake_at and wake the worker after the response. */
export function scheduleWake(generationId: string, requestId: string, reason: WakeReason = "created"): void {
  if (workerMode() !== "modal") return;
  after(async () => {
    try {
      await db.execute(sql`update generations set last_wake_at = now() where id = ${generationId}`);
    } catch (err) {
      log.warn("worker_wake_stamp_failed", { requestId, generationId, error: err instanceof Error ? err.name : "unknown" });
    }
    await postWake(generationId, requestId, reason);
  });
}

/**
 * GET path: re-wake a generation still queued after 60 s, at most once per 60 s. The UPDATE ... RETURNING
 * decides atomically (parallel polls cannot both win) and runs BEFORE the response; the HTTP call runs after.
 */
export async function maybeRewake(
  g: { id: string; status: string; createdAt: Date },
  requestId: string,
): Promise<void> {
  if (workerMode() !== "modal") return;
  if (g.status !== "queued") return;
  if (Date.now() - g.createdAt.getTime() < REWAKE_PRECHECK_MS) return;
  try {
    const rows = await db.execute<{ id: string }>(sql`
      update generations set last_wake_at = now()
       where id = ${g.id} and status = 'queued'
         and created_at < now() - interval '60 seconds'
         and (last_wake_at is null or last_wake_at < now() - interval '60 seconds')
      returning id`);
    if (rows.length > 0) after(() => postWake(g.id, requestId, "rewake"));
  } catch (err) {
    log.warn("worker_rewake_failed", { requestId, generationId: g.id, error: err instanceof Error ? err.name : "unknown" });
  }
}
