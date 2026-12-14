"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { api } from "@/lib/api";
import { liveKey, pollDelay } from "@/lib/query";

export type LiveSetter<T> = (next: T | ((prev: T) => T)) => void;

/**
 * Live status of one resource that runs on the worker (a generation, video, LoRA or face match), through React Query.
 *
 * - Starts from `initial` (the copy from the list or the create call), so nothing is fetched on mount.
 * - Polls `path` every 2 s, every 4 s once `since` is older than 30 s, while `isActive(data)`; stops at the end.
 * - Paused while the tab is hidden; coming back to the tab asks once right away.
 * - `onFinish` runs once when it goes from active to done (any end state).
 * - The cache entry is dropped when the component unmounts (gcTime 0): a card shown again starts from the list's
 *   fresher copy instead of an old poll.
 * Returns { data, setData, refetch }: setData shows a local change at once (e.g. after Cancel); refetch asks once
 * (e.g. a fresh signed URL after one expired). `path` null = nothing to watch (data is null).
 */
export function useLiveQuery<T>(
  path: string | null,
  initial: T | null,
  isActive: (v: T) => boolean,
  { since, onFinish }: { since?: (v: T) => string | number; onFinish?: (v: T) => void } = {},
) {
  const qc = useQueryClient();
  const key = liveKey(path);
  // When polling started, for resources with no creation time of their own.
  const [mountedAt] = useState(() => Date.now());
  const q = useQuery({
    queryKey: key,
    queryFn: () => api<T>(path!),
    initialData: initial ?? undefined,
    // The initial copy counts as fresh: no request on mount, the first poll comes after the delay.
    staleTime: Infinity,
    gcTime: 0,
    retry: false, // the next poll is the retry
    enabled: (query) => path !== null && (query.state.data === undefined || isActive(query.state.data)),
    refetchInterval: (query) => {
      const v = query.state.data;
      if (v === undefined || !isActive(v)) return false;
      return pollDelay(since ? since(v) : mountedAt);
    },
    // A tab coming back asks right away (staleTime Infinity would otherwise skip it); only while still active.
    refetchOnWindowFocus: "always",
  });

  const data = path === null ? null : (q.data ?? initial);

  // onFinish: once per resource, on the active -> done step.
  const finished = useEffectEvent((v: T) => onFinish?.(v));
  const activeOf = useEffectEvent((v: T) => isActive(v));
  const last = useRef<{ path: string | null; active: boolean } | null>(null);
  useEffect(() => {
    if (data == null) return;
    const active = activeOf(data);
    const prev = last.current;
    last.current = { path, active };
    if (prev && prev.path === path && prev.active && !active) finished(data);
  }, [data, path]);

  const setData: LiveSetter<T> = useCallback(
    (next) =>
      qc.setQueryData<T>(liveKey(path), (old) => {
        const base = old ?? initial ?? undefined;
        if (typeof next !== "function") return next as T;
        return base === undefined ? base : (next as (p: T) => T)(base);
      }),
    [qc, path, initial],
  );

  const { refetch: rq } = q;
  const refetch = useCallback(async () => {
    if (path) await rq(); // errors keep the last good data on screen
  }, [path, rq]);

  return { data, setData, refetch };
}
