import { toRunBody } from "@/lib/leaderboard/public-run";
import { BENCH_CACHE_CONTROL, describeDbError, getPublishedRun } from "@/server/benchmarks";
import { ApiError, json, notFound, route, uuidParam } from "@/server/http";
import { log } from "@/server/log";

/** Public (no login): one published run's leaderboard. Unknown, unpublished or refused runs are 404. */
export const GET = route(async ({ params, requestId }) => {
  const id = uuidParam(params.runId, "Benchmark run"); // 404 before any database call
  let run;
  try {
    run = await getPublishedRun(id);
  } catch (e) {
    log.error("bench_run_failed", { requestId, reason: describeDbError(e) });
    throw new ApiError(503, "DEPENDENCY_DOWN", "Service unavailable", "Benchmark results are not reachable right now.");
  }
  if (!run) throw notFound("Benchmark run");
  return json(toRunBody(run), 200, { "Cache-Control": BENCH_CACHE_CONTROL });
});
