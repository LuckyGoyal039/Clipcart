import { and, eq, sql } from "drizzle-orm";
import { generations, jobs, VIDEO_JOB_TYPES_SQL, videos } from "@/db/schema";
import { SCRIPT_KEYFRAME_PACK } from "@/lib/script-schemas";
import { db } from "@/server/db";
import { ApiError, authed, json, uuidParam } from "@/server/http";
import { log } from "@/server/log";
import { deletePrefix, keys } from "@/server/storage";
import { getOwnedVideo, serializeVideos } from "@/server/videos";

/**
 * Cancel a video that has not started. Only possible while its job is still waiting (same as images). A story script's
 * scene keyframes that have not started are canceled with it (a running one finishes; the worker never reads it).
 * A running script cannot be cancelled (v1).
 */
export const POST = authed(async ({ user, params, requestId }) => {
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
    if (row && v.kind === "script") {
      const frames = sql`select id::text from generations
                          where user_id = ${user.id} and pack_id = ${v.id} and pack_name = ${SCRIPT_KEYFRAME_PACK} and status = 'queued'`;
      await tx.execute(sql`
        update jobs set status = 'failed', last_error = 'video canceled', finished_at = now(), updated_at = now()
         where status = 'waiting' and type = 'generate' and payload->>'generationId' in (${frames})`);
      await tx
        .update(generations)
        .set({ status: "canceled", errorCode: null, completedAt: new Date() })
        .where(
          and(
            eq(generations.userId, user.id),
            eq(generations.packId, v.id),
            eq(generations.packName, SCRIPT_KEYFRAME_PACK),
            eq(generations.status, "queued"),
            sql`not exists (select 1 from jobs j where j.payload->>'generationId' = ${generations.id}::text and j.status = 'running')`,
          ),
        );
    }
    return row ?? null;
  });
  if (!updated) throw notCancellable();
  // A video waiting for a retry may still have files from an earlier attempt: remove them (best effort; the orphan
  // sweeper is the backstop). Nothing is uploaded after this: the worker's guarded touch sees the canceled row.
  try {
    await deletePrefix(keys.videoPrefix(user.id, v.characterId, v.id));
  } catch (e) {
    log.error("video_files_delete_failed", { requestId, videoId: v.id, err: String(e) });
  }
  const [out] = await serializeVideos([updated]);
  return json(out);
});
