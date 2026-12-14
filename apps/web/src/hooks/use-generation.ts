"use client";
import { useEffect, useState } from "react";
import { useLiveQuery } from "@/hooks/use-live-query";
import { TERMINAL_STATUSES, type Generation } from "@/lib/api-types";

export const isActive = (g: Pick<Generation, "status">) => !TERMINAL_STATUSES.includes(g.status);

/**
 * Live status of one generation (design §6 / D4), through React Query (useLiveQuery): poll GET every 2 s, every 4 s
 * once it is older than 30 s, pause while the tab is hidden, stop at a terminal status (then `onFinish`).
 */
export function useGeneration(initial: Generation, onFinish?: (g: Generation) => void) {
  const { data, setData } = useLiveQuery(`/api/v1/generations/${initial.id}`, initial, isActive, {
    since: (g) => g.createdAt,
    onFinish,
  });
  return [data ?? initial, setData] as const;
}

/** Seconds since `from` (ticks every second while `running`). */
export function useElapsed(from: string, to: string | null, running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);
  const end = to ? Date.parse(to) : now;
  return Math.max(0, Math.round((end - Date.parse(from)) / 1000));
}

export const fmtDuration = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`);
