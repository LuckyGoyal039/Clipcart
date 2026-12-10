/**
 * Deletes e2e test users and their data. Several runs share the DEV database, so it never deletes "everyone":
 *   pnpm --filter web e2e:cleanup --older-than-hours 6   any run's test users at least 6 hours old (the CI sweep)
 *   pnpm --filter web e2e:cleanup --run <runId>          the users of one run (its id is in their emails)
 */
import { deleteTestUsers } from "./support/cleanup";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const hoursArg = arg("--older-than-hours");
const runId = arg("--run");

if ((hoursArg === undefined) === (runId === undefined)) {
  console.error("usage: e2e/cleanup.ts --older-than-hours <N> | --run <runId>  (exactly one)");
  process.exit(2);
}
const olderThanHours = hoursArg === undefined ? undefined : Number(hoursArg);

deleteTestUsers(undefined, { olderThanHours, runId }).then(
  (n) => console.log(`deleted ${n} test user(s)${runId ? ` of run ${runId}` : ` older than ${olderThanHours} h`}`),
  (e: unknown) => {
    // Name only: a driver error can quote the connection string.
    console.error("cleanup failed:", e instanceof Error ? e.name : "error");
    process.exit(1);
  },
);
