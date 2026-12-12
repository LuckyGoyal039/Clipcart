/**
 * Waking the Modal cloud worker (WORKER_MODE=modal, the default). In local mode every function here is a no-op.
 *
 * The wake endpoint counts the runnable jobs of EVERY pool (images on the GPU, photo checks on CPU, ...) and
 * spawns each pool with work, so one call wakes whatever is waiting; the body is never parsed by the worker.
 * - scheduleQueueWake: after ANY job is queued (generation POST, photo upload / re-check / delete), POST the
 *   wake endpoint after the response is sent.
 * - scheduleWake: the generation flavour (also stamps generations.last_wake_at).
 * - maybeRewake: on a status poll (GET) of a generation still queued after 60 s, atomically claim the
 *   right to re-wake (at most once per 60 s per generation, decided in SQL before the response).
 * - maybeRewakePhotos: on a photo-list poll while a photo check has waited 60 s, at most once per 60 s per
 *   character and server instance.
 * - postWake: Bearer MODAL_WAKE_TOKEN (+ Modal proxy auth headers when set), 8 s timeout, never throws, never
 *   logs the token. Without a wake URL it logs once and does nothing (the Modal sweep is the safety net).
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
const PHOTO_REWAKE_MS = 60_000;

export type WakeReason = "created" | "rewake";
export type WakeKind = "generation" | "photos" | "video" | "lora" | "face_compare";

export function workerMode(): "local" | "modal" {
  return env().WORKER_MODE;
}

let warnedNoUrl = false;

/** POST the wake endpoint. Resolves in all cases (logs the outcome); the token never leaves this function. */
export async function postWake(subjectId: string, requestId: string, reason: WakeReason, kind: WakeKind = "generation"): Promise<void> {
  const e = env();
  const started = Date.now();
  if (!e.MODAL_WAKE_URL || !e.MODAL_WAKE_TOKEN) {
    if (!warnedNoUrl) {
      warnedNoUrl = true;
      log.warn("worker_wake_not_configured", { hint: "set MODAL_WAKE_URL and MODAL_WAKE_TOKEN; jobs start on the Modal sweep only" });
    }
    return;
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${e.MODAL_WAKE_TOKEN}`,
    "Content-Type": "application/json",
    "X-Request-Id": requestId,
  };
  if (e.MODAL_PROXY_TOKEN_ID && e.MODAL_PROXY_TOKEN_SECRET) {
    headers["Modal-Key"] = e.MODAL_PROXY_TOKEN_ID;
    headers["Modal-Secret"] = e.MODAL_PROXY_TOKEN_SECRET;
  }
  try {
    const res = await fetch(e.MODAL_WAKE_URL, {
      method: "POST",
      headers,
      // The worker never parses the body; generations keep their original shape for the logs and the tests.
      body: JSON.stringify(kind === "generation" ? { generationId: subjectId, reason } : { kind, id: subjectId, reason }),
      signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
      cache: "no-store",
    });
    // The body is small and not needed; drain it so the socket is released.
    await res.text().catch(() => "");
    const fields = { requestId, kind, subjectId, reason, status: res.status, durationMs: Date.now() - started };
    if (res.ok) log.info("worker_wake", fields);
    // 401/403: a wrong token or proxy-auth pair. Nothing starts until it is fixed (only the sweep runs): an error.
    else if (res.status === 401 || res.status === 403) log.error("worker_wake_unauthorized", fields);
    else log.warn("worker_wake", fields);
  } catch (err) {
    log.warn("worker_wake", {
      requestId,
      kind,
      subjectId,
      reason,
      error: err instanceof Error ? err.name : "unknown",
      durationMs: Date.now() - started,
    });
  }
}

/** Any enqueue: wake the cloud worker after the response is sent (modal mode only). */
export function scheduleQueueWake(kind: WakeKind, subjectId: string, requestId: string, reason: WakeReason = "created"): void {
  if (workerMode() !== "modal") return;
  after(() => postWake(subjectId, requestId, reason, kind));
}

/**
 * Status poll of a queued video (or another subject without a last_wake_at column): one more wake once it has
 * waited 60 s, at most once per 60 s per subject and server instance. The call runs after the response.
 */
const subjectRewakes = new Map<string, number>();
export function maybeRewakeQueued(kind: WakeKind, s: { id: string; status: string; createdAt: Date }, requestId: string,
  now = Date.now()): void {
  if (workerMode() !== "modal" || s.status !== "queued" || now - s.createdAt.getTime() < PHOTO_REWAKE_MS) return;
  const key = `${kind}:${s.id}`;
  const last = subjectRewakes.get(key);
  if (last !== undefined && now - last < PHOTO_REWAKE_MS) return;
  subjectRewakes.set(key, now);
  if (subjectRewakes.size > 5000) subjectRewakes.clear();
  after(() => postWake(s.id, requestId, "rewake", kind));
}

/**
 * Photo-list poll: a photo check still waiting after 60 s gets one more wake (per character, at most once per
 * 60 s per server instance). The wake call itself runs after the response.
 */
const photoRewakes = new Map<string, number>();
export async function maybeRewakePhotos(characterId: string, requestId: string, now = Date.now()): Promise<void> {
  if (workerMode() !== "modal") return;
  const last = photoRewakes.get(characterId);
  if (last !== undefined && now - last < PHOTO_REWAKE_MS) return;
  try {
    const rows = await db.execute<{ id: string }>(sql`
      select id from jobs
       where type = 'analyze_photos' and status = 'waiting' and payload->>'characterId' = ${characterId}
         and run_after < now() - interval '60 seconds'
       limit 1`);
    if (rows.length === 0) return;
    photoRewakes.set(characterId, now);
    if (photoRewakes.size > 5000) photoRewakes.clear(); // bounded memory on a long-lived instance
    after(() => postWake(characterId, requestId, "rewake", "photos"));
  } catch (err) {
    log.warn("worker_rewake_failed", { requestId, characterId, error: err instanceof Error ? err.name : "unknown" });
  }
}

/** M4: a LoRA training was queued. In modal mode, wake the worker after the response (no DB write). */
export function scheduleTrainWake(loraId: string, requestId: string): void {
  if (workerMode() !== "modal") return;
  after(() => postWake(loraId, requestId, "created", "lora"));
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
    await postWake(generationId, requestId, reason, "generation");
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
    if (rows.length > 0) after(() => postWake(g.id, requestId, "rewake", "generation"));
  } catch (err) {
    log.warn("worker_rewake_failed", { requestId, generationId: g.id, error: err instanceof Error ? err.name : "unknown" });
  }
}
