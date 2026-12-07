/** Deletes every e2e test user and their data: `pnpm --filter web e2e:cleanup`. */
import { deleteTestUsers } from "./support/cleanup";

deleteTestUsers().then((n) => console.log(`deleted ${n} test user(s)`));
