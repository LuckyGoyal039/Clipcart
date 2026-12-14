/**
 * React Query setup for the browser: one QueryClient per tab (made in components/query-provider.tsx), the query keys,
 * and the small rules the hooks share. Pure functions only here, so they are unit-tested without a browser.
 *
 * Keys:
 *   ["api", path]    one GET of /api/v1/... (useApi). Every component asking for the same path shares one cache entry
 *                    and one request.
 *   ["pages", path]  a cursor-paged list (useApiPages): the pages Load more has fetched so far.
 *   ["live", path]   a polled resource that is still running (useLiveQuery: a generation, video, LoRA, face match).
 *                    Separate from "api" on purpose: it is seeded from the list the card came from and dropped as soon
 *                    as the card unmounts, so a card always starts from the freshest list data.
 */
import { QueryClient } from "@tanstack/react-query";

export const apiKey = (path: string | null) => ["api", path] as const;
export const pagesKey = (path: string | null) => ["pages", path] as const;
export const liveKey = (path: string | null) => ["live", path] as const;

/** Poll fast while a job is young, slower once it is older than 30 s (a GPU cold start takes minutes). */
export const POLL_FAST_MS = 2000;
export const POLL_SLOW_MS = 4000;
export const POLL_SLOW_AFTER_MS = 30_000;

export function pollDelay(startedAt: string | number, now = Date.now()): number {
  const t = typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
  return Number.isFinite(t) && now - t >= POLL_SLOW_AFTER_MS ? POLL_SLOW_MS : POLL_FAST_MS;
}

/**
 * Retry only when the server could not be reached (ApiProblem status 0), and only once. A server answer (4xx / 5xx)
 * is shown right away: retrying a 404 or a 401 cannot help, and the user has a Retry button.
 * (Checks the shape, not `instanceof ApiProblem`, so this file never loads the browser-only api client.)
 */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && (error as { code?: unknown } | null)?.code === "NETWORK_ERROR";
}

/** Flattens loaded pages into one list; an item that moved to a later page while paging shows once. */
export function flattenPages<T extends { id: string }>(pages: readonly { data: readonly T[] }[] | undefined): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const p of pages ?? []) {
    for (const item of p.data) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

/** `path` plus a cursor query parameter (path already has a query string, e.g. ?limit=24). */
export function withCursor(path: string, cursor: string | null): string {
  return cursor ? `${path}${path.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}` : path;
}

export function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Every mount asks again (staleTime 0), as before React Query: a list never shows stale data after a change
        // made on another page. The cached copy shows instantly meanwhile, so Back and tab switches feel instant.
        staleTime: 0,
        retry: shouldRetry,
        retryDelay: 1000,
        // Coming back to the tab refreshes what is on screen. Polling itself pauses while the tab is hidden
        // (refetchIntervalInBackground stays false), which keeps the database asleep (Neon compute hours).
        refetchOnWindowFocus: true,
      },
    },
  });
}
