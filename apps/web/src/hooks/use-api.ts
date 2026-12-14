"use client";
import { keepPreviousData, useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useCallback, type SetStateAction } from "react";
import { api, type ApiProblem } from "@/lib/api";
import { apiKey } from "@/lib/query";

export type UseApiOptions<T> = {
  /** Poll while this returns a number of ms (React Query pauses it while the tab is hidden); false stops. */
  refetchInterval?: number | false | ((query: Query<T, Error, T, ReturnType<typeof apiKey>>) => number | false | undefined);
  /** Keep showing the last path's data while a new path loads (default). Off where old data would mislead. */
  keepPrevious?: boolean;
};

/**
 * One GET of `path` through React Query: { data, error, loading, reload, setData }. Components asking for the same
 * path share one cache entry and one request; a new path keeps showing the last data while it loads; null = no
 * request. `setData` edits the shared cache (every component showing this path sees the change).
 */
export function useApi<T>(path: string | null, options: UseApiOptions<T> = {}) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: apiKey(path),
    queryFn: () => api<T>(path!),
    enabled: path !== null,
    placeholderData: options.keepPrevious === false ? undefined : keepPreviousData,
    refetchInterval: options.refetchInterval,
  });

  const { refetch } = q;
  /** Loads again; resolves once the answer is in (errors land in `error`, never thrown). */
  const reload = useCallback(async () => {
    if (path) await refetch();
  }, [path, refetch]);

  const setData = useCallback(
    (next: SetStateAction<T | undefined>) =>
      qc.setQueryData<T>(apiKey(path), (old) =>
        typeof next === "function" ? (next as (p: T | undefined) => T | undefined)(old) : (next as T | undefined),
      ),
    [qc, path],
  );

  // "loading" as before: the first load, a new path still showing the old data, or a Retry after an error.
  const loading = q.isLoading || (q.isFetching && (q.isPlaceholderData || q.isError));
  return { data: q.data, error: q.error as ApiProblem | Error | null, loading, reload, setData };
}
