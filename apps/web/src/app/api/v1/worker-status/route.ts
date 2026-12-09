import type { WorkerStatus } from "@/lib/api-types";
import { authed, json } from "@/server/http";
import { getWorkerStatus } from "@/server/worker-status";

/** Whether a GPU worker is running (the badge in the app shell polls this every 60 s). */
export const GET = authed(async () => {
  const body: WorkerStatus = await getWorkerStatus();
  return json(body, 200, { "Cache-Control": "private, max-age=15" });
});
