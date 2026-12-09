import { test as teardown } from "@playwright/test";
import { deleteTestUsers } from "../../support/cleanup";
import fs from "node:fs";
import path from "node:path";
import { deleteH3Rows, rememberedUsers, USERS_FILE } from "./h3-seed";

teardown("delete tester-3 rows and users by exact id/email", async () => {
  const n = await deleteH3Rows();
  console.log(`deleted ${n} eval_runs rows`);
  const users = rememberedUsers();
  if (users.length) console.log(`deleted ${await deleteTestUsers(users)} users`);
  fs.rmSync(USERS_FILE, { force: true });
  fs.rmSync(path.join(__dirname, "test-results", "auth.json"), { force: true });
});
