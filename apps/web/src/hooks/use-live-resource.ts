"use client";
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { api } from "@/lib/api";

/**
 * Live polling of one resource (the same rules as useGeneration, which stays untouched): GET `url` every 2 s,
 * every 4 s once the resource is older than 30 s, pause while the tab is hidden, stop when `isActive` is false.
 * Returns [data, setData, refetch]; refetch() loads once more (e.g. a fresh presigned URL after one expired).
 */
export function useLiveResource<T extends { id: string; createdAt: string }>(initial: T, url: string, isActive: (v: T) => boolean) {
  const [data, setData] = useState(initial);
  const [shownId, setShownId] = useState(initial.id);
  if (shownId !== initial.id) {
    setShownId(initial.id);
    setData(initial);
  }
  const latest = useEffectEvent(() => data);
  const active = useEffectEvent((v: T) => isActive(v));
  const activeNow = isActive(data);

  useEffect(() => {
    if (!active(latest())) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let inFlight = false;
    const delay = () => (Date.now() - Date.parse(latest().createdAt) < 30_000 ? 2000 : 4000);

    const tick = async () => {
      if (stopped || inFlight) return;
      if (document.hidden) return; // resumes on visibilitychange
      inFlight = true;
      try {
        const next = await api<T>(url);
        if (stopped) return;
        setData(next);
        if (!active(next)) {
          stopped = true;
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
    // restart when the resource changes, or when it becomes active again
  }, [url, activeNow]);

  const refetch = useCallback(async () => {
    try {
      setData(await api<T>(url));
    } catch {
      // the caller's UI keeps showing the last good data
    }
  }, [url]);

  return [data, setData, refetch] as const;
}
