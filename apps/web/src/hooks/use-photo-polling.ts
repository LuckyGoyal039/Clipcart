"use client";
import { useCallback, useEffect, useRef, useState } from "react";

const FAST_MS = 2000;
const SLOW_MS = 4000;
const SLOW_AFTER_MS = 30_000;
/** An open tab must not keep the database awake forever (Neon compute hours). */
export const GIVE_UP_AFTER_MS = 10 * 60_000;

/**
 * Polls the photo list while any photo is waiting for or in the face check (mirrors
 * use-generation.ts): every 2 s, every 4 s after 30 s, paused while the tab is hidden, stopped
 * when nothing is pending. After 10 minutes it gives up (`stalled`) until `retry()`.
 * `onSettled` runs when the last pending photo is done, so the character readiness refreshes.
 */
export function usePhotoPolling(pending: number, reload: () => Promise<void>, onSettled?: () => void) {
  const [stalled, setStalled] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const reloadRef = useRef(reload);
  const settledRef = useRef(onSettled);
  const prevPending = useRef(pending);
  const active = pending > 0 && !stalled;

  useEffect(() => {
    reloadRef.current = reload;
    settledRef.current = onSettled;
  });

  useEffect(() => {
    if (prevPending.current > 0 && pending === 0) settledRef.current?.();
    prevPending.current = pending;
  }, [pending]);

  useEffect(() => {
    if (!active) return;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let inFlight = false;
    const delay = () => (Date.now() - started < SLOW_AFTER_MS ? FAST_MS : SLOW_MS);

    const tick = async () => {
      if (stopped || inFlight) return;
      if (document.hidden) return; // resumes on visibilitychange
      if (Date.now() - started > GIVE_UP_AFTER_MS) {
        stopped = true;
        setStalled(true);
        return;
      }
      inFlight = true;
      try {
        await reloadRef.current();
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
  }, [active, epoch]);

  const retry = useCallback(() => {
    setStalled(false);
    setEpoch((e) => e + 1);
    void reloadRef.current();
  }, []);

  return { polling: active, stalled: stalled && pending > 0, retry };
}
