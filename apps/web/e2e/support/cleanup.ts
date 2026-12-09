/**
 * Test data cleanup. Test users are tagged by email (e2e-*@test.clipcart.local). Deleting a user
 * cascades to characters, photos, generations, images and videos; waiting jobs of those generations (and
 * the analyze and video jobs of their characters) are retired first so no worker picks them up, and stored
 * files under u/{userId}/ are removed.
 */
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deletePrefix } from "../../src/server/storage";

export const TEST_EMAIL_DOMAIN = "test.clipcart.local";
export const testEmail = (tag = "") => `e2e-${tag}${Date.now()}-${Math.floor(Math.random() * 1e6)}@${TEST_EMAIL_DOMAIN}`;

/**
 * Deletes the given test users, or every test user when `emails` is omitted. With `olderThanHours`, only
 * test users created at least that long ago (the CI safety sweep: it never touches a run still in progress).
 */
export async function deleteTestUsers(emails?: string[], opts: { olderThanHours?: number } = {}): Promise<number> {
  loadEnvFile();
  const sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
  const hours = opts.olderThanHours;
  if (hours !== undefined && !(Number.isFinite(hours) && hours > 0)) throw new Error("olderThanHours must be a positive number");
  try {
    const age = hours === undefined ? sql`` : sql`and created_at < ${new Date(Date.now() - hours * 3_600_000)}`;
    const users = emails
      ? await sql<{ id: string }[]>`select id from "user" where email in ${sql(emails)} and email like ${"e2e-%@" + TEST_EMAIL_DOMAIN} ${age}`
      : await sql<{ id: string }[]>`select id from "user" where email like ${"e2e-%@" + TEST_EMAIL_DOMAIN} ${age}`;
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
    await sql`
      update jobs set status = 'failed', last_error = 'test user deleted', finished_at = now()
      where type = 'generate_video' and status in ('waiting', 'running') and payload->>'characterId' in (
        select id::text from characters where user_id in ${sql(ids)})`;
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
