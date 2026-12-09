import { listQuerySchema } from "@/lib/schemas";
import { toRunSummary } from "@/lib/leaderboard/public-run";
import { BENCH_CACHE_CONTROL, describeDbError, listPublishedRuns, parseListCursor } from "@/server/benchmarks";
import { ApiError, json, parseQuery, route } from "@/server/http";
import { log } from "@/server/log";

/** Public (no login): published test-bench runs, newest first. Only public data, CDN-cached. */
export const GET = route(async ({ req, requestId }) => {
  const q = parseQuery(req, listQuerySchema);
  const cursor = parseListCursor(q.cursor); // a bad cursor is a 422 before any database call
  let page;
  try {
    page = await listPublishedRuns(q.limit, cursor);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    log.error("bench_list_failed", { requestId, reason: describeDbError(e) });
    throw new ApiError(503, "DEPENDENCY_DOWN", "Service unavailable", "Benchmark results are not reachable right now.");
  }
  return json({ data: page.data.map(toRunSummary), nextCursor: page.nextCursor }, 200, { "Cache-Control": BENCH_CACHE_CONTROL });
});
