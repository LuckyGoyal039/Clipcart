import { and, lt, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Cursor } from "./http";

/**
 * Keyset condition for "newest first" lists ordered by (created_at desc, id desc).
 * created_at is truncated to milliseconds because the cursor carries a JS Date.
 */
export function olderThan(createdAt: PgColumn, id: PgColumn, cur: Cursor | null): SQL | undefined {
  if (!cur) return undefined;
  const ms = sql`date_trunc('milliseconds', ${createdAt})`;
  const t = sql`${new Date(cur.t).toISOString()}::timestamptz`;
  return or(sql`${ms} < ${t}`, and(sql`${ms} = ${t}`, lt(id, cur.id)));
}

export const newestFirst = (createdAt: PgColumn, id: PgColumn) => [
  sql`date_trunc('milliseconds', ${createdAt}) desc`,
  sql`${id} desc`,
];
