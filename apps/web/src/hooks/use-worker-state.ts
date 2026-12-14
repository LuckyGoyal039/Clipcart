"use client";
import { useQuery } from "@tanstack/react-query";
import type { WorkerStatus } from "@/lib/api-types";
import type { WorkerState } from "@/lib/worker-status";

const POLL_MS = 20_000;

async function fetchWorkerState(): Promise<WorkerState> {
  const res = await fetch("/api/v1/worker-status", { cache: "no-store" });
  if (!res.ok) throw new Error(`worker-status ${res.status}`);
  return ((await res.json()) as WorkerStatus).state;
}

/**
 * The cloud GPU's state while `active` (a job is waiting), else null. One shared React Query entry for every queued
 * job on the page (a page of 10 cards still makes one request every 20 s), only while at least one of them is
 * listening, paused while the tab is hidden. A failed or garbled answer keeps the last known state.
 */
export function useWorkerState(active: boolean): WorkerState | null {
  const q = useQuery({
    queryKey: ["worker-status"],
    queryFn: fetchWorkerState,
    enabled: active,
    staleTime: POLL_MS,
    refetchInterval: POLL_MS,
    retry: false,
  });
  return active ? (q.data ?? null) : null;
}
