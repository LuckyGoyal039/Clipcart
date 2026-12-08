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
  const fresh = rows
    .filter((r) => r.kind === "local" && r.jobTypes.includes("generate") && r.ageS < FRESH_S && r.state !== "stopped")
    .filter((r) => r.state in BY_STATE)
    .sort((a, b) => a.ageS - b.ageS);
  if (fresh.length === 0) return "offline";
  // Several fresh workers (rare): the most useful state wins, so one idle worker means "online".
  const rank: WorkerState[] = ["online", "busy", "starting", "paused"];
  return fresh.map((r) => BY_STATE[r.state]).sort((a, b) => rank.indexOf(a) - rank.indexOf(b))[0];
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
