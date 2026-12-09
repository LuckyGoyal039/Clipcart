/**
 * Deletes every e2e test user and their data: `pnpm --filter web e2e:cleanup`.
 * `-- --older-than-hours 6` deletes only users created at least 6 hours ago (the CI safety sweep).
 */
import { deleteTestUsers } from "./support/cleanup";

const i = process.argv.indexOf("--older-than-hours");
const olderThanHours = i === -1 ? undefined : Number(process.argv[i + 1]);

deleteTestUsers(undefined, { olderThanHours }).then(
  (n) => console.log(`deleted ${n} test user(s)${olderThanHours === undefined ? "" : ` older than ${olderThanHours} h`}`),
  (e: unknown) => {
    // Name only: a driver error can quote the connection string.
    console.error("cleanup failed:", e instanceof Error ? e.name : "error");
    process.exit(1);
  },
);
