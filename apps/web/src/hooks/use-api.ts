"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiProblem } from "@/lib/api";

/** Tiny GET hook: { data, error, loading, reload, setData }. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<ApiProblem | Error | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  // A new path means "loading again": adjust state during render (React's documented pattern for
  // resetting state when a prop changes), so the effect below never sets state synchronously.
  const [loadingFor, setLoadingFor] = useState(path);
  if (loadingFor !== path) {
    setLoadingFor(path);
    setLoading(Boolean(path));
  }
  const seqRef = useRef(0);

  /** Fetches `path`; state is set only when the request settles. A response that is no longer
   *  the latest request is dropped. */
  const load = useCallback((): Promise<void> => {
    const seq = ++seqRef.current; // bump first so a switch to `null` also drops an in-flight response
    if (!path) return Promise.resolve();
    return api<T>(path).then(
      (d) => {
        if (seq !== seqRef.current) return;
        setData(d);
        setError(null);
        setLoading(false);
      },
      (e: unknown) => {
        if (seq !== seqRef.current) return;
        setError(e as Error);
        setLoading(false);
      },
    );
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  const reload = useCallback(async () => {
    if (!path) return;
    setLoading(true);
    await load();
  }, [path, load]);

  return { data, error, loading, reload, setData };
}
