/**
 * Pure rule for the "GPU worker" badge (no server imports, so the browser and tests can use it).
 *
 * Modal mode (the default; the cloud GPU on Modal): the capacity gate decides first (the owner paused the
 * service, the budget is used up, the cloud GPU cannot start), then the freshest heartbeat of a Modal GPU
 * container (kind "modal", job types with "generate"): starting -> "starting", busy -> "busy", idle -> "warm".
 * With none, "on_demand": a cloud GPU starts when an image is queued (about 1-2 minutes).
 * Local mode (being retired): only fresh rows of a LOCAL worker that runs `generate` jobs count.
 */
export type WorkerState =
  | "online"
  | "busy"
  | "starting"
  | "paused"
  | "offline"
  | "on_demand"
  | "warm"
  | "paused_budget"
  | "paused_owner"
  | "unavailable";
export type WorkerMode = "local" | "modal";
/** The cloud capacity gate (server/capacity.ts): ok, or why nothing can start now. */
export type CapacityState = "ok" | "paused_budget" | "paused_owner" | "unavailable";

export type HeartbeatRow = { state: string; ageS: number; kind: string; jobTypes: string[] };

/** A worker that has not written for this long is gone (it beats every 30 s). */
export const FRESH_S = 120;

const BY_STATE: Record<string, WorkerState> = { idle: "online", busy: "busy", starting: "starting", paused: "paused" };

const CLOUD_BY_STATE: Record<string, WorkerState> = { idle: "warm", busy: "busy", starting: "starting" };

export function computeWorkerStatus(rows: HeartbeatRow[], mode: WorkerMode, capacity: CapacityState = "ok"): WorkerState {
  if (mode === "modal") {
    if (capacity !== "ok") return capacity;
    let fresh: HeartbeatRow | undefined;
    for (const r of rows) {
      if (r.kind !== "modal" || !r.jobTypes.includes("generate") || !(r.ageS < FRESH_S) || !(r.state in CLOUD_BY_STATE)) continue;
      if (!fresh || r.ageS < fresh.ageS) fresh = r;
    }
    return fresh ? CLOUD_BY_STATE[fresh.state] : "on_demand";
  }
  // Only fresh, running local GPU workers count; then the FRESHEST row decides. (After a crash the dead process's
  // last "idle" row is still fresh for up to 120 s, but the restarted process's newer "starting" row wins.)
  let best: HeartbeatRow | undefined;
  for (const r of rows) {
    if (r.kind !== "local" || !r.jobTypes.includes("generate") || !(r.ageS < FRESH_S) || !(r.state in BY_STATE)) continue;
    if (!best || r.ageS < best.ageS) best = r;
  }
  return best ? BY_STATE[best.state] : "offline";
}

export const WORKER_STATUS_LABEL: Record<WorkerState, string> = {
  online: "GPU worker online",
  busy: "Cloud GPU busy",
  starting: "Cloud GPU starting",
  paused: "Paused",
  offline: "GPU worker offline",
  on_demand: "Cloud GPU on demand",
  warm: "Cloud GPU ready",
  paused_budget: "Paused: budget used up",
  paused_owner: "Paused by the owner",
  unavailable: "Cloud GPU unavailable",
};

export const WORKER_STATUS_TITLE: Record<WorkerState, string> = {
  online: "The GPU worker is running and waiting for jobs.",
  busy: "The cloud GPU is making images. New ones wait their turn in the queue.",
  starting: "A cloud GPU is starting (loading models, about 1-2 minutes). New images wait in the queue.",
  paused: "The GPU worker is paused (the GPU is in use). New images wait in the queue.",
  offline:
    "New images wait in the queue. If no worker starts within 30 minutes they fail, and failed images do not count against your daily limit.",
  on_demand: "A cloud GPU starts when you queue an image. The first image takes about 1-2 minutes to start.",
  warm: "A cloud GPU is running and ready. New images start in seconds.",
  paused_budget: "The cloud GPU budget is used up. Nothing new starts until it resets.",
  paused_owner: "The site owner paused image making for now.",
  unavailable: "The cloud GPU cannot start right now. Try again in about 15 minutes.",
};

/**
 * The one line a queued job shows about the cloud GPU (generation card, video progress). Only the states where
 * the wait is the GPU's, not the queue's: waking up, asleep, or nothing can start. Everything else shows nothing.
 */
export const WORKER_JOB_NOTE: Partial<Record<WorkerState, string>> = {
  starting: "Waking the GPU, about 1-2 min. Your job starts right after.",
  on_demand: "Waking the GPU, about 1-2 min. The first job after a quiet spell waits for it.",
  paused_budget: WORKER_STATUS_TITLE.paused_budget,
  paused_owner: WORKER_STATUS_TITLE.paused_owner,
  unavailable: WORKER_STATUS_TITLE.unavailable,
};

/** A note that says nothing can start now (shown as a warning, not as a hint). */
export const WORKER_JOB_PROBLEM: ReadonlySet<WorkerState> = new Set(["paused_budget", "paused_owner", "unavailable"]);
