"use client";
import { keepPreviousData, useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { api, toastError, type ApiProblem } from "@/lib/api";
import { flattenPages, pagesKey, withCursor } from "@/lib/query";

export type CursorPage<T> = { data: T[]; nextCursor: string | null };

/**
 * A cursor-paged list through React Query's useInfiniteQuery: the first page of `path`, then one more page per
 * `loadMore()` (the API's nextCursor). `items` is every loaded page flattened, each id once.
 *
 * - `path` null, or `enabled` false = nothing loads yet (a picker that has not been opened).
 * - A new path keeps showing the old list while the new one loads.
 * - `refetchInterval` re-asks every loaded page (e.g. while a video in the list is still rendering).
 * - `removeItem(id)` drops one item from the cache at once (after a delete).
 */
export function useApiPages<T extends { id: string }>(
  path: string | null,
  {
    enabled = true,
    keepPrevious = true,
    refetchInterval,
  }: {
    enabled?: boolean;
    /** Keep showing the last path's list while a new path loads (default). Off where old data would mislead. */
    keepPrevious?: boolean;
    refetchInterval?: (items: T[]) => number | false;
  } = {},
) {
  const qc = useQueryClient();
  const q = useInfiniteQuery({
    queryKey: pagesKey(path),
    queryFn: ({ pageParam }) => api<CursorPage<T>>(withCursor(path!, pageParam)),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: path !== null && enabled,
    placeholderData: keepPrevious ? keepPreviousData : undefined,
    refetchInterval: refetchInterval ? (query) => refetchInterval(flattenPages(query.state.data?.pages)) : undefined,
  });

  const items = useMemo(() => flattenPages(q.data?.pages), [q.data]);
  const { refetch, fetchNextPage, hasNextPage, isFetchingNextPage } = q;

  const reload = useCallback(async () => {
    if (path) await refetch();
  }, [path, refetch]);

  /** The next page; a failure is a toast (the list stays and Load more can be pressed again). */
  const loadMore = useCallback(async () => {
    if (!hasNextPage || isFetchingNextPage) return;
    const r = await fetchNextPage();
    if (r.isFetchNextPageError) toastError(r.error);
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const removeItem = useCallback(
    (id: string) =>
      qc.setQueryData<InfiniteData<CursorPage<T>, string | null>>(pagesKey(path), (old) =>
        old && { ...old, pages: old.pages.map((p) => ({ ...p, data: p.data.filter((x) => x.id !== id) })) },
      ),
    [qc, path],
  );

  return {
    /** null until the first page is in (so "no items yet" and "nothing at all" differ). */
    items: q.data ? items : null,
    /** The list could not load (a failed Load more is only a toast, see loadMore). */
    error: q.isFetchNextPageError ? null : (q.error as ApiProblem | Error | null),
    /** The first load, a new path still showing the old list, or a Retry after an error. */
    loading: q.isLoading || (q.isFetching && !isFetchingNextPage && (q.isPlaceholderData || q.isError)),
    reload,
    loadMore,
    hasMore: Boolean(hasNextPage),
    loadingMore: isFetchingNextPage,
    removeItem,
  };
}
