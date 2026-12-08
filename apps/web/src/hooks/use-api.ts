"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiProblem } from "@/lib/api";

/** Tiny GET hook: { data, error, loading, reload, setData }. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<ApiProblem | Error | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const seqRef = useRef(0);

  const reload = useCallback(async () => {
    if (!path) return;
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const d = await api<T>(path);
      if (seq === seqRef.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (seq === seqRef.current) setError(e as Error);
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    // Fetching on mount / path change is the point of this hook; reload() sets `loading` first.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
  }, [reload]);

  return { data, error, loading, reload, setData };
}
