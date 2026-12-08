"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { TERMINAL_STATUSES, type Generation } from "@/lib/api-types";

export const isActive = (g: Pick<Generation, "status">) => !TERMINAL_STATUSES.includes(g.status);

/**
 * Live status of one generation (design §6 / D4): poll GET every 2 s, every 4 s once it is
 * older than 30 s, pause while the tab is hidden, stop at a terminal status.
 */
export function useGeneration(initial: Generation, onFinish?: (g: Generation) => void) {
  const [gen, setGen] = useState(initial);
  // "Latest value" refs read by the polling loop, which must not restart on every render.
  const genRef = useRef(gen);
  // eslint-disable-next-line react-hooks/refs
  genRef.current = gen;
  const finishRef = useRef(onFinish);
  // eslint-disable-next-line react-hooks/refs
  finishRef.current = onFinish;

  useEffect(() => {
    // Only reset when a different generation is shown.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setGen(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial.id]);

  useEffect(() => {
    if (!isActive(genRef.current)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let inFlight = false;

    const delay = () => (Date.now() - Date.parse(genRef.current.createdAt) < 30_000 ? 2000 : 4000);

    const tick = async () => {
      if (stopped || inFlight) return;
      if (document.hidden) return; // resumes on visibilitychange
      inFlight = true;
      try {
        const next = await api<Generation>(`/api/v1/generations/${genRef.current.id}`);
        if (stopped) return;
        setGen(next);
        if (!isActive(next)) {
          stopped = true;
          finishRef.current?.(next);
          return;
        }
      } catch {
        // transient error: keep polling at the normal pace
      } finally {
        inFlight = false;
      }
      if (!stopped) timer = setTimeout(tick, delay());
    };

    const onVisible = () => {
      if (!document.hidden && !stopped) {
        clearTimeout(timer);
        void tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    timer = setTimeout(tick, delay());
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [gen.id]); // eslint-disable-line react-hooks/exhaustive-deps

  return [gen, setGen] as const;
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
