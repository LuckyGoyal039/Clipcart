import { and, eq, sql } from "drizzle-orm";
import { jobs, VIDEO_JOB_TYPES_SQL, videos } from "@/db/schema";
import { db } from "@/server/db";
import { ApiError, authed, json, uuidParam } from "@/server/http";
import { getOwnedVideo, serializeVideos } from "@/server/videos";

/** Cancel a video that has not started. Only possible while its job is still waiting (same as images). */
export const POST = authed(async ({ user, params }) => {
  const v = await getOwnedVideo(user.id, uuidParam(params.videoId, "Video"));
  const notCancellable = () =>
    new ApiError(409, "NOT_CANCELLABLE", "Cannot cancel", "Only queued videos can be cancelled; this one has started or finished.");
  if (v.status !== "queued") throw notCancellable();

  const updated = await db.transaction(async (tx) => {
    // SKIP LOCKED: if the worker is claiming this job right now, treat it as started.
    const claimed = await tx.execute<{ id: string }>(sql`
      select id from jobs
      where status = 'waiting' and type in ${sql.raw(VIDEO_JOB_TYPES_SQL)} and payload->>'videoId' = ${v.id}
      for update skip locked`);
    if (claimed.length === 0) return null;
    await tx
      .update(jobs)
      .set({ status: "failed", lastError: "canceled by user", finishedAt: new Date() })
      .where(eq(jobs.id, claimed[0].id));
    const [row] = await tx
      .update(videos)
      .set({ status: "canceled", errorCode: null, completedAt: new Date() })
      .where(and(eq(videos.id, v.id), eq(videos.status, "queued")))
      .returning();
    return row ?? null;
  });
  if (!updated) throw notCancellable();
  const [out] = await serializeVideos([updated]);
  return json(out);
});
