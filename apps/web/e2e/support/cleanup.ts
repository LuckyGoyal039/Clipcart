/**
 * Test data cleanup. Test users are tagged by email (e2e-*@test.clipcart.local). Deleting a user
 * cascades to characters, photos, generations, images and videos; waiting jobs of those generations (and
 * the analyze and video jobs of their characters) are retired first so no worker picks them up, and stored
 * files under u/{userId}/ are removed.
 */
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deletePrefix } from "../../src/server/storage";
import { RUN_EMAIL_LIKE, RUN_ID } from "./run-id";

export const TEST_EMAIL_DOMAIN = "test.clipcart.local";
export const testEmail = (tag = "") => `e2e-${tag || "t-"}${RUN_ID}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`;

/**
 * Deletes test users and their data. Several runs share the DEV database, so it never reaches past its scope:
 * - `emails` given: exactly those users (and only e2e-*@test.clipcart.local ones);
 * - no `emails`: only THIS run's users (their emails carry RUN_ID, see run-id.ts);
 * - `olderThanHours` (with no `emails`): the sweep, any run's test users created at least that long ago
 *   (`e2e/cleanup.ts --older-than-hours N`). It never touches a run still in progress.
 * `runId` targets another run's users by id (`e2e/cleanup.ts --run <id>`).
 */
export async function deleteTestUsers(emails?: string[], opts: { olderThanHours?: number; runId?: string } = {}): Promise<number> {
  const hours = opts.olderThanHours;
  if (hours !== undefined && !(Number.isFinite(hours) && hours > 0)) throw new Error("olderThanHours must be a positive number");
  if (opts.runId !== undefined && !/^[a-z0-9]{1,20}$/.test(opts.runId)) throw new Error("runId must be 1-20 of [a-z0-9]");
  loadEnvFile();
  const sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
  try {
    const anyTestUser = "e2e-%@" + TEST_EMAIL_DOMAIN;
    const scope = emails
      ? sql`email in ${sql(emails)} and email like ${anyTestUser}`
      : hours !== undefined
        ? sql`email like ${anyTestUser} and created_at < ${new Date(Date.now() - hours * 3_600_000)}`
        : sql`email like ${opts.runId ? `e2e-%-${opts.runId}-%@${TEST_EMAIL_DOMAIN}` : RUN_EMAIL_LIKE}`;
    const users = await sql<{ id: string }[]>`select id from "user" where ${scope}`;
    if (users.length === 0) return 0;
    const ids = users.map((u) => u.id);
    await sql`
      update jobs set status = 'failed', last_error = 'test user deleted', finished_at = now()
      where status = 'waiting' and payload->>'generationId' in (
        select id::text from generations where user_id in ${sql(ids)})`;
    await sql`
      update jobs set status = 'failed', last_error = 'test user deleted', finished_at = now()
      where type = 'analyze_photos' and status in ('waiting', 'running') and payload->>'characterId' in (
        select id::text from characters where user_id in ${sql(ids)})`;
    // M4: their waiting LoRA trainings too (a training job names its user in the payload).
    await sql`
      update jobs set status = 'failed', last_error = 'test user deleted', finished_at = now()
      where status = 'waiting' and type = 'train_lora' and payload->>'userId' in ${sql(ids)}`;
    await sql`
      update jobs set status = 'failed', last_error = 'test user deleted', finished_at = now()
      where type in ('generate_video', 'generate_talking', 'generate_story') and status in ('waiting', 'running') and payload->>'characterId' in (
        select id::text from characters where user_id in ${sql(ids)})`;
    // Face match: a compare job names its user in the payload (its row goes with the user).
    await sql`
      update jobs set status = 'failed', last_error = 'test user deleted', finished_at = now()
      where type = 'face_compare' and status in ('waiting', 'running') and payload->>'userId' in ${sql(ids)}`;
    for (const id of ids) {
      try {
        await deletePrefix(`u/${id}/`);
      } catch (e) {
        console.warn("storage cleanup failed for", id, String(e));
      }
    }
    await sql`delete from "user" where id in ${sql(ids)}`;
    return ids.length;
  } finally {
    await sql.end();
  }
}
