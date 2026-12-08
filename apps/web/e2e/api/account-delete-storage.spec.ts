/**
 * Account deletion when storage fails (server-side function, storage stubbed; real database, own e2e-del-* users):
 * - pass 1 fails -> 503 STORAGE_UNAVAILABLE and the database is untouched (the account and its rows stay);
 * - only the best-effort pass 2 fails -> the account is deleted and filesPending is true.
 */
import { expect, test } from "@playwright/test";
import { eraseUser, STORAGE_UNAVAILABLE_DETAIL } from "../../src/server/account-erasure";
import { ApiError } from "../../src/server/http";
import { deleteTestUsers } from "../support/cleanup";
import { newCharacter, signUpUser, withSql, type DelUser } from "../support/account-seed";

const users: DelUser[] = [];
test.afterAll(async () => {
  for (const u of users) await u.ctx.dispose().catch(() => {});
  await deleteTestUsers(users.map((u) => u.email)); // exact emails only
});

const count = (userId: string) =>
  withSql(async (sql) => {
    const [r] = await sql<{ u: number; c: number }[]>`
      select (select count(*)::int from "user" where id = ${userId}) as u,
             (select count(*)::int from characters where user_id = ${userId}) as c`;
    return r;
  });

test("storage down on the first pass: 503 STORAGE_UNAVAILABLE and nothing is deleted", async ({ playwright, baseURL }) => {
  const u = await signUpUser(playwright, baseURL!, "st503");
  users.push(u);
  await newCharacter(u, "Kept");
  let calls = 0;
  const down = {
    deletePrefix: async () => {
      calls++;
      throw new Error("ECONNREFUSED");
    },
    countPrefix: async () => 0,
  };
  let err: unknown;
  try {
    await eraseUser({ id: u.userId, email: u.email }, "req_test_storage_down", down, 1);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ApiError);
  const api = err as ApiError;
  expect([api.status, api.code, api.detail]).toEqual([503, "STORAGE_UNAVAILABLE", STORAGE_UNAVAILABLE_DETAIL]);
  expect(api.headers["Retry-After"]).toBe("60");
  expect(calls).toBe(3); // retried inside the request first
  expect(await count(u.userId)).toEqual({ u: 1, c: 1 });
  // the account still works
  expect((await u.ctx.get("/api/v1/me")).status()).toBe(200);
});

test("only the best-effort second pass fails: deleted, filesPending true", async ({ playwright, baseURL }) => {
  const u = await signUpUser(playwright, baseURL!, "stpend");
  users.push(u);
  await newCharacter(u, "Gone");
  let calls = 0;
  const flaky = {
    deletePrefix: async () => {
      calls++;
      if (calls > 1) throw new Error("ETIMEDOUT");
      return 0;
    },
    countPrefix: async () => {
      throw new Error("ETIMEDOUT");
    },
  };
  const res = await eraseUser({ id: u.userId, email: u.email }, "req_test_pass2", flaky, 1);
  expect(res.filesPending).toBe(true);
  expect(res.deleted.characters).toBe(1);
  expect(await count(u.userId)).toEqual({ u: 0, c: 0 });
});
