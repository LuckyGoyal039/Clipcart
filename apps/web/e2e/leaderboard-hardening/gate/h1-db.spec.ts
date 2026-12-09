/**
 * Database-level guarantees the gate relies on (FINAL-PLAN §5: the publish CHECK constraint
 * `NOT published OR (mode <> 'smoke' AND status = 'done' AND summary IS NOT NULL AND NOT git_dirty)`).
 * The setup tried to insert these rows; each must have been refused by Postgres (23514 = check_violation).
 */
import { expect, test } from "@playwright/test";
import { state } from "./h1-seed";

for (const k of ["pubsmoke", "pubdirty", "pubrunning", "pubnosummary"]) {
  test(`a published row that breaks the publish rule ('${k}') is refused by the CHECK constraint`, () => {
    expect(state().refusedInserts[k]).toBe("23514");
  });
}

test("a summary containing NaN cannot even be stored as jsonb", () => {
  const r = state().refusedInserts.nanjson;
  expect(r).not.toBe("inserted");
  expect(r).toBe("22P02"); // invalid_text_representation (invalid json)
});

test("the beyond-double-range run is stored as a real jsonb object (so its 404 is the gate's doing)", async () => {
  const { db } = await import("./h1-seed");
  const sql = db();
  try {
    const [r] = await sql<{ t: string; big: boolean }[]>`
      select jsonb_typeof(summary) as t, (summary->>'ceiling')::numeric > 1e308 as big from eval_runs where id = ${state().ids.infinity}::uuid`;
    expect(r).toEqual({ t: "object", big: true });
  } finally {
    await sql.end();
  }
});

test("every seeded row of ours carries our exact prefix (so cleanup by id never touches anybody else)", async () => {
  const { db, PREFIX } = await import("./h1-seed");
  const s = state();
  const sql = db();
  try {
    const rows = await sql<{ name: string }[]>`select name from eval_runs where id = any(${Object.values(s.ids)}::uuid[])`;
    expect(rows.length).toBe(Object.keys(s.ids).length);
    for (const r of rows) expect(r.name.startsWith(`${PREFIX}${s.ts}-`)).toBe(true);
  } finally {
    await sql.end();
  }
});
