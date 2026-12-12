import { and, eq, sql } from "drizzle-orm";
import { generations, jobs } from "@/db/schema";
import { db } from "@/server/db";
import { getOwnedGeneration, serializeGenerations } from "@/server/generations";
import { ApiError, authed, json, uuidParam } from "@/server/http";

/** Cancel a generation that has not started. Only possible while its job is still waiting. */
export const POST = authed(async ({ user, params }) => {
  const g = await getOwnedGeneration(user.id, uuidParam(params.generationId, "Generation"));
  const notCancellable = () =>
    new ApiError(409, "NOT_CANCELLABLE", "Cannot cancel", "Only queued generations can be cancelled; this one has started or finished.");
  if (g.status !== "queued") throw notCancellable();

  const updated = await db.transaction(async (tx) => {
    // SKIP LOCKED: if the worker is claiming this job right now, treat it as started.
    const claimed = await tx.execute<{ id: string }>(sql`
      select id from jobs
      where status = 'waiting' and type = 'generate' and payload->>'generationId' = ${g.id}
      for update skip locked`);
    if (claimed.length === 0) return null;
    await tx
      .update(jobs)
      .set({ status: "failed", lastError: "canceled by user", finishedAt: new Date() })
      .where(eq(jobs.id, claimed[0].id));
    const [row] = await tx
      .update(generations)
      .set({ status: "canceled", errorCode: null, completedAt: new Date() })
      .where(and(eq(generations.id, g.id), eq(generations.status, "queued")))
      .returning();
    return row ?? null;
  });
  if (!updated) throw notCancellable();
  const [out] = await serializeGenerations([updated]);
  return json(out);
}, { guests: true });
