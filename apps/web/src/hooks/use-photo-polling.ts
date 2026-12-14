"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import type { Photo } from "@/lib/api-types";
import { apiKey, pollDelay } from "@/lib/query";
import { isChecking } from "@/lib/ui-config/photo-status";

/** An open tab must not keep the database awake forever (Neon compute hours). */
export const GIVE_UP_AFTER_MS = 10 * 60_000;

/** When the current round of checks started, per cached photo list (set and read only by the poll timer). */
const roundStart = new WeakMap<object, number>();

/**
 * A character's photo list (React Query, shared with every other view of the same list), polled while any photo is
 * waiting for or in the face check: every 2 s, every 4 s after 30 s, paused while the tab is hidden, stopped when
 * nothing is pending. After 10 minutes it gives up (`stalled`) until `retry()`.
 * `onSettled` runs when the last pending photo is done, so the character readiness refreshes.
 */
export function usePhotoList(characterId: string, onSettled?: () => void) {
  const [stalled, setStalled] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const qc = useQueryClient();
  const path = `/api/v1/characters/${characterId}/photos`;

  const list = useApi<{ data: Photo[] }>(path, {
    refetchInterval: (query) => {
      const pending = (query.state.data?.data ?? []).some(isChecking);
      if (!pending || stalled) {
        roundStart.delete(query);
        return false;
      }
      if (!roundStart.has(query)) roundStart.set(query, Date.now());
      return pollDelay(roundStart.get(query)!);
    },
  });
  const checking = (list.data?.data ?? []).filter(isChecking).length;
  const active = checking > 0 && !stalled;

  // A round of checks gives up after 10 minutes.
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(() => setStalled(true), GIVE_UP_AFTER_MS);
    return () => clearTimeout(t);
  }, [active, epoch]);

  const settled = useRef(onSettled);
  const prevChecking = useRef(checking);
  useEffect(() => {
    settled.current = onSettled;
  });
  useEffect(() => {
    if (prevChecking.current > 0 && checking === 0) settled.current?.();
    prevChecking.current = checking;
  }, [checking]);

  const { reload } = list;
  const retry = useCallback(() => {
    // Retry starts a new round: fast polling again, and a new 10 minute limit.
    const q = qc.getQueryCache().find({ queryKey: apiKey(path), exact: true });
    if (q) roundStart.delete(q);
    setStalled(false);
    setEpoch((e) => e + 1);
    void reload();
  }, [qc, path, reload]);

  return { ...list, checking, polling: active, stalled: stalled && checking > 0, retry };
}
