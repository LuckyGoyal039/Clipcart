import { test as teardown, expect } from "@playwright/test";
import { deleteOwn, db, hasState, PREFIX, state } from "./h1-seed";

teardown("delete tester-1 rows by exact id", async () => {
  if (!hasState()) return;
  const ids = Object.values(state().ids);
  await deleteOwn(ids);
  const sql = db();
  try {
    const [r] = await sql<{ n: number }[]>`select count(*)::int as n from eval_runs where id = any(${ids}::uuid[])`;
    expect(r.n).toBe(0);
    // Nothing of ours left behind under our own prefix either (report only; never deletes others).
    const [left] = await sql<{ n: number }[]>`select count(*)::int as n from eval_runs where name like ${PREFIX + state().ts + "-%"}`;
    expect(left.n).toBe(0);
  } finally {
    await sql.end();
  }
});
