/**
 * Pure rule for the "GPU worker" badge (no server imports, so the browser and tests can use it).
 *
 * Modal mode is always "on_demand" (a GPU starts when a job arrives). In local mode only fresh rows of a
 * LOCAL worker that runs `generate` jobs count: an analyzer-only process (job types without "generate"),
 * a bench run, a stopped worker or a row older than 120 s never makes the badge say online.
 */
export type WorkerState = "online" | "busy" | "starting" | "paused" | "offline" | "on_demand";
export type WorkerMode = "local" | "modal";

export type HeartbeatRow = { state: string; ageS: number; kind: string; jobTypes: string[] };

/** A worker that has not written for this long is gone (it beats every 30 s). */
export const FRESH_S = 120;

const BY_STATE: Record<string, WorkerState> = { idle: "online", busy: "busy", starting: "starting", paused: "paused" };

export function computeWorkerStatus(rows: HeartbeatRow[], mode: WorkerMode): WorkerState {
  if (mode === "modal") return "on_demand";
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
  busy: "GPU worker busy",
  starting: "Starting up",
  paused: "Paused",
  offline: "GPU worker offline",
  on_demand: "On demand",
};

export const WORKER_STATUS_TITLE: Record<WorkerState, string> = {
  online: "The GPU worker is running and waiting for jobs.",
  busy: "The GPU worker is making images. New ones wait their turn in the queue.",
  starting: "The GPU worker is starting (loading models). New images wait in the queue.",
  paused: "The GPU worker is paused (the GPU is in use). New images wait in the queue.",
  offline:
    "New images wait in the queue. If no worker starts within 30 minutes they fail, and failed images do not count against your daily limit.",
  on_demand: "A cloud GPU starts when you queue an image.",
};
