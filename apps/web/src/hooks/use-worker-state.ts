"use client";
import { useEffect, useState } from "react";
import type { WorkerStatus } from "@/lib/api-types";
import type { WorkerState } from "@/lib/worker-status";

const POLL_MS = 20_000;

/**
 * One shared poll of /api/v1/worker-status for every queued job on the page (a page of 10 cards still makes one
 * request every 20 s), and only while at least one of them is listening. Skips while the tab is hidden.
 */
let last: WorkerState | null = null;
const listeners = new Set<(s: WorkerState | null) => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let inFlight = false;

async function poll() {
  if (timer) clearTimeout(timer);
  timer = undefined;
  if (inFlight) return; // the running poll schedules the next one
  inFlight = true;
  if (!document.hidden) {
    try {
      const res = await fetch("/api/v1/worker-status", { cache: "no-store" });
      if (res.ok) {
        last = ((await res.json()) as WorkerStatus).state;
        for (const l of listeners) l(last);
      }
    } catch {
      /* keep the last known state */
    }
  }
  inFlight = false;
  if (listeners.size > 0) timer = setTimeout(poll, POLL_MS);
}

function subscribe(listener: (s: WorkerState | null) => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) void poll();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

/** The cloud GPU's state while `active` (a job is waiting), else null. */
export function useWorkerState(active: boolean): WorkerState | null {
  const [state, setState] = useState<WorkerState | null>(last);
  useEffect(() => (active ? subscribe(setState) : undefined), [active]);
  return active ? state : null;
}
